/* Studio mode: build a recording section by section.
   - Each take is reviewed: Accept appends it to the end of the timeline, Reject discards it.
   - Timeline clips can be moved (free placement, overlaps mix), trimmed by their edges,
     split at the playhead and deleted, with undo/redo.
   - Retry a clip: record a new attempt, hear original then new back to back, keep either.
     "Try again" re-records the new attempt as often as you like.
   - The project is saved in the browser (IndexedDB) and exported as one mixed WAV. */
(() => {
  const { $, util: U, audio: A, player: P, dsp: D, draw: W } = VR;

  const view = $('studioView');
  // take review
  const takeCard = $('takeCard'), takeTitle = $('takeTitle'), takeNote = $('takeNote'), takeWave = $('takeWave');
  const takePlay = $('takePlay'), takeAccept = $('takeAccept'), takeReject = $('takeReject'), takeActions = $('takeActions');
  // retry / compare
  const cmpCard = $('cmpCard'), cmpTitle = $('cmpTitle'), cmpNote = $('cmpNote');
  const cmpOrigRow = $('cmpOrigRow'), cmpNewRow = $('cmpNewRow'), cmpOrigWave = $('cmpOrigWave'), cmpNewWave = $('cmpNewWave');
  const cmpOrigLen = $('cmpOrigLen'), cmpNewLen = $('cmpNewLen'), cmpNewEmpty = $('cmpNewEmpty');
  const cmpPlayOrig = $('cmpPlayOrig'), cmpPlayNew = $('cmpPlayNew'), cmpPlayBoth = $('cmpPlayBoth');
  const cmpAgain = $('cmpAgain'), cmpKeepOrig = $('cmpKeepOrig'), cmpKeepNew = $('cmpKeepNew');
  // timeline
  const tlScroll = $('tlScroll'), tlInner = $('tlInner'), tlRuler = $('tlRuler'), tlLane = $('tlLane');
  const tlPlayhead = $('tlPlayhead'), tlEmpty = $('tlEmpty'), tlNote = $('tlNote'), tlTime = $('tlTime');
  const tlPlay = $('tlPlay'), tlPlayIcon = $('tlPlayIcon'), tlToStart = $('tlToStart');
  const tlSplit = $('tlSplit'), tlRetry = $('tlRetry'), tlDelete = $('tlDelete'), tlUndo = $('tlUndo'), tlRedo = $('tlRedo');
  const tlZoomIn = $('tlZoomIn'), tlZoomOut = $('tlZoomOut'), tlFit = $('tlFit'), tlNew = $('tlNew');

  const MIN_CLIP = 0.05;      // shortest clip, in seconds
  const SNAP_PX = 8;          // snapping distance while dragging
  const ICON_PLAY = '<path d="M4 2v12l10-6z"/>', ICON_PAUSE = '<path d="M3 2h4v12H3zM9 2h4v12H9z"/>';

  // state: 'idle' | 'review' (a new take waits for accept/reject) | 'retry' (retrying a clip)
  const S = {
    clips: [],           // { id, sourceId, start, offset, duration, name }  (seconds)
    nextId: 1,
    takeNo: 0,           // Studio's own numbering for clip names
    sel: null,
    playhead: 0,
    pps: 80,             // pixels per second
    undo: [], redo: [],
    state: 'idle',
    pending: null,       // review take: { samples, sampleRate, trimmedSec, table }
    retry: null,         // { clipId, attempt: take-like | null, attempts }
    tlPlaying: false, playFrom: 0,
    loaded: false,
  };
  const sources = new Map();  // id -> { id, sampleRate, data, buffer, table }
  const persisted = new Set();

  // ---------- sources & clips ----------
  const newSourceId = () => 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  function addSource(samples, sampleRate) {
    const src = { id: newSourceId(), sampleRate, data: samples, buffer: null, table: null };
    sources.set(src.id, src);
    return src;
  }
  const bufferOf = src => src.buffer || (src.buffer = A.bufferFrom(src.data, src.sampleRate));
  const tableOf = src => src.table || (src.table = D.peakTable(src.data, src.sampleRate));
  const srcLen = src => src.data.length / src.sampleRate;
  const clipEnd = c => c.start + c.duration;
  const timelineEnd = () => S.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
  const clipById = id => S.clips.find(c => c.id === id);
  const selected = () => (S.sel && clipById(S.sel)) || null;
  const takeLike = r => ({ ...r, table: D.peakTable(r.samples, r.sampleRate), buffer: null });
  const takeBuffer = t => t.buffer || (t.buffer = A.bufferFrom(t.samples, t.sampleRate));
  const takeLen = t => t.samples.length / t.sampleRate;

  // ---------- undo / redo ----------
  const snapshot = () => S.clips.map(c => ({ ...c }));
  function pushUndo(snap = snapshot()) { S.undo.push(snap); if (S.undo.length > 200) S.undo.shift(); S.redo = []; }
  function undo() {
    if (!S.undo.length) return;
    stopTimeline();
    S.redo.push(snapshot()); S.clips = S.undo.pop();
    if (S.sel && !clipById(S.sel)) S.sel = null;
    changed(); VR.setStatus('Undone.');
  }
  function redo() {
    if (!S.redo.length) return;
    stopTimeline();
    S.undo.push(snapshot()); S.clips = S.redo.pop();
    if (S.sel && !clipById(S.sel)) S.sel = null;
    changed(); VR.setStatus('Redone.');
  }
  function changed() { render(); updateButtons(); scheduleSave(); }

  // ---------- persistence (IndexedDB) ----------
  let db = null, saveTimer = null, saveFailed = false;
  function openDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
      const r = indexedDB.open('voice-recorder-studio', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('sources'); r.result.createObjectStore('meta'); };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  function run(stores, mode, fn) {
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      const out = fn(t);
      t.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  async function load() {
    // If storage is slow to answer, don't hold the studio hostage: carry on unsaved and
    // merge the saved project in if it turns up later.
    const slow = setTimeout(() => {
      if (S.loaded) return;
      S.loaded = true;
      setNote('NOT SAVED YET: WAITING FOR BROWSER STORAGE');
      if (!view.hidden) VR.setStatus(VR.studio.intro());
    }, 3000);
    try {
      const opened = await openDb();
      opened.onversionchange = () => opened.close();
      db = opened;
      const meta = await run(['meta'], 'readonly', t => t.objectStore('meta').get('project'));
      let saved = [];
      if (meta && Array.isArray(meta.clips)) {
        const ids = [...new Set(meta.clips.map(c => c.sourceId))];
        for (const id of ids) {
          const rec = await run(['sources'], 'readonly', t => t.objectStore('sources').get(id));
          if (rec && rec.data) { sources.set(id, { id, sampleRate: rec.sampleRate, data: rec.data, buffer: null, table: null }); persisted.add(id); }
        }
        saved = meta.clips.filter(c => sources.has(c.sourceId));
        if (meta.pps) S.pps = meta.pps;
        S.takeNo = Math.max(S.takeNo, meta.takeNo || 0, ...saved.map(c => parseInt((c.name.match(/\d+/) || [0])[0], 10) || 0));
      }
      // Clips made before the saved project arrived go after it.
      const early = S.clips;
      const savedEnd = saved.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
      let nextId = Math.max(meta && meta.nextId || 0, ...saved.map(c => c.id + 1), 1);
      const remap = new Map();
      for (const c of early) { remap.set(c.id, nextId); c.id = nextId++; c.start += savedEnd; }
      S.clips = saved.concat(early);
      S.nextId = nextId;
      if (S.sel != null) S.sel = remap.get(S.sel) || null;
      if (S.retry) S.retry.clipId = remap.get(S.retry.clipId) || S.retry.clipId;
      if (early.length) { S.undo = []; S.redo = []; scheduleSave(); }
      setNote('');
    } catch (e) {
      db = null;
      setNote('NOT SAVED: BROWSER STORAGE UNAVAILABLE');
    }
    clearTimeout(slow);
    S.loaded = true;
    if (!view.hidden) { render(); updateButtons(); if (S.state === 'idle' && !VR.recorder.recording) VR.setStatus(VR.studio.intro()); }
  }
  function scheduleSave() {
    if (!db) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 400);
  }
  async function save() {
    if (!db) return;
    const used = new Set(S.clips.map(c => c.sourceId));
    try {
      await run(['meta', 'sources'], 'readwrite', t => {
        t.objectStore('meta').put({ clips: snapshot(), nextId: S.nextId, takeNo: S.takeNo, pps: S.pps }, 'project');
        const so = t.objectStore('sources');
        for (const id of used) {
          if (persisted.has(id)) continue;
          const s = sources.get(id);
          so.put({ sampleRate: s.sampleRate, data: s.data }, id);
        }
        // Drop audio no clip uses any more (it stays in memory for undo this visit).
        for (const id of [...persisted]) if (!used.has(id)) so.delete(id);
      });
      for (const id of used) persisted.add(id);
      for (const id of [...persisted]) if (!used.has(id)) persisted.delete(id);
      if (saveFailed) { saveFailed = false; setNote(''); }
    } catch (e) {
      saveFailed = true;
      setNote('NOT SAVED: ' + (e && e.name === 'QuotaExceededError' ? 'STORAGE FULL' : 'STORAGE ERROR'));
    }
  }
  function setNote(t) { tlNote.textContent = t; tlNote.classList.toggle('clip', !!t); }

  // ---------- timeline rendering ----------
  const timeToX = t => t * S.pps;
  const xToTime = clientX => Math.max(0, (clientX - tlInner.getBoundingClientRect().left) / S.pps);

  function render() {
    const end = timelineEnd();
    const viewW = tlScroll.clientWidth || 600;
    const width = Math.max(viewW, timeToX(Math.max(end, S.playhead)) + 48);   // a little room past the end
    tlInner.style.width = width + 'px';
    renderRuler(width);
    tlLane.querySelectorAll('.clip').forEach(el => el.remove());
    for (const c of S.clips) tlLane.appendChild(buildClip(c));
    tlEmpty.hidden = S.clips.length > 0;
    placePlayhead();
  }

  function renderRuler(width) {
    tlRuler.innerHTML = '';
    const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const step = steps.find(s => s * S.pps >= 64) || 600;
    for (let t = 0; timeToX(t) < width; t += step) {
      const tick = document.createElement('div');
      tick.className = 'tl-tick';
      tick.style.left = timeToX(t) + 'px';
      const m = Math.floor(t / 60), s = t - m * 60;
      tick.textContent = step < 1 ? `${m}:${s.toFixed(step < 0.5 ? 2 : 1).padStart(step < 0.5 ? 5 : 4, '0')}` : `${m}:${String(Math.round(s)).padStart(2, '0')}`;
      tlRuler.appendChild(tick);
    }
  }

  function buildClip(c) {
    const el = document.createElement('div');
    el.className = 'clip' + (c.id === S.sel ? ' sel' : '');
    el.dataset.id = c.id;
    el.innerHTML = '<canvas></canvas><span class="clip-name"></span><div class="clip-h l" title="Drag to trim the start"></div><div class="clip-h r" title="Drag to trim the end"></div>';
    placeClip(el, c);
    return el;
  }
  function placeClip(el, c) {
    el.style.left = timeToX(c.start) + 'px';
    el.style.width = Math.max(4, timeToX(c.duration)) + 'px';
    el.querySelector('.clip-name').textContent = `${c.name} · ${U.fmtTime(c.duration)}`;
    const canvas = el.querySelector('canvas');
    const src = sources.get(c.sourceId);
    requestAnimationFrame(() => {
      if (!canvas.isConnected) return;
      const n = W.buckets(canvas);
      W.bars(canvas, D.tablePeaks(tableOf(src), c.offset, c.offset + c.duration, n), { played: 1, midline: false, colorA: 'rgba(240,86,122,0.9)' });
    });
  }
  const clipEl = id => tlLane.querySelector(`.clip[data-id="${id}"]`);

  function placePlayhead() {
    tlPlayhead.style.left = timeToX(S.playhead) + 'px';
    tlTime.textContent = `${U.fmtTime(S.playhead)} / ${U.fmtTime(timelineEnd())}`;
  }

  function select(id) {
    S.sel = id;
    tlLane.querySelectorAll('.clip').forEach(el => el.classList.toggle('sel', el.dataset.id === String(id)));
    updateButtons();
  }

  function updateButtons() {
    const busy = VR.recorder.recording;
    const has = S.clips.length > 0, sel = !!selected();
    tlPlay.disabled = !has || busy;
    tlToStart.disabled = !has || busy;
    tlSplit.disabled = !has || busy;
    tlRetry.disabled = !sel || busy || S.state !== 'idle';
    tlDelete.disabled = !sel || busy;
    tlUndo.disabled = !S.undo.length || busy;
    tlRedo.disabled = !S.redo.length || busy;
    exportCtl.setDisabled(!has || busy);
    tlNew.disabled = (!has && !S.undo.length) || busy;
    tlPlayIcon.innerHTML = S.tlPlaying && P.playing ? ICON_PAUSE : ICON_PLAY;
    // review card
    takePlay.disabled = !S.pending || busy;
    // compare card
    const att = S.retry && S.retry.attempt;
    cmpPlayNew.disabled = cmpPlayBoth.disabled = cmpKeepNew.disabled = !att || busy;
    cmpPlayOrig.disabled = cmpAgain.disabled = cmpKeepOrig.disabled = busy;
  }

  // ---------- timeline playback ----------
  function playTimeline() {
    if (!S.clips.length) return;
    let from = S.playhead;
    if (from >= timelineEnd() - 0.01) from = 0;
    const segs = [];
    for (const c of S.clips) {
      const e = clipEnd(c);
      if (e <= from) continue;
      const st = Math.max(from, c.start);
      segs.push({ buffer: bufferOf(sources.get(c.sourceId)), when: st - from, offset: c.offset + (st - c.start), duration: e - st, tag: c.id });
    }
    S.playFrom = from;
    S.playhead = from;
    S.tlPlaying = true;
    P.play(segs, () => { S.tlPlaying = false; S.playhead = timelineEnd(); placePlayhead(); updateButtons(); });
    updateButtons();
  }
  function stopTimeline() {
    if (S.tlPlaying) { P.stop(); S.tlPlaying = false; updateButtons(); }
  }
  function toggleTimeline() {
    if (S.tlPlaying && P.playing) { S.playhead = S.playFrom + P.elapsed(); stopTimeline(); placePlayhead(); }
    else playTimeline();
  }
  function seek(t) {
    const wasPlaying = S.tlPlaying && P.playing;
    stopTimeline();
    S.playhead = Math.max(0, t);
    placePlayhead();
    if (wasPlaying) playTimeline();
  }
  function stopAllPlayback() { P.stop(); S.tlPlaying = false; updateButtons(); }

  // ---------- pointer editing ----------
  let drag = null;
  function snapTime(t, excludeId) {
    const cands = [0, S.playhead];
    for (const c of S.clips) if (c.id !== excludeId) cands.push(c.start, clipEnd(c));
    let best = t, bestPx = SNAP_PX + 1;
    for (const x of cands) { const px = Math.abs(timeToX(x - t)); if (px < bestPx) { best = x; bestPx = px; } }
    return bestPx <= SNAP_PX ? best : t;
  }

  tlLane.addEventListener('pointerdown', e => {
    if (e.button !== 0 || VR.recorder.recording) return;
    const el = e.target.closest('.clip');
    tlLane.setPointerCapture(e.pointerId);
    if (!el) {
      select(null);
      seek(xToTime(e.clientX));
      drag = { kind: 'seek' };
      return;
    }
    const c = clipById(Number(el.dataset.id));
    if (!c) return;
    select(c.id);
    const kind = e.target.classList.contains('l') ? 'l' : e.target.classList.contains('r') ? 'r' : 'move';
    drag = { kind, c, x0: e.clientX, orig: { ...c }, before: snapshot(), moved: false };
    if (kind === 'move') el.classList.add('dragging');
  });
  tlRuler.addEventListener('pointerdown', e => {
    if (e.button !== 0 || VR.recorder.recording) return;
    tlRuler.setPointerCapture(e.pointerId);
    seek(xToTime(e.clientX));
    drag = { kind: 'seek' };
  });
  function onMove(e) {
    if (!drag) return;
    if (drag.kind === 'seek') { seek(xToTime(e.clientX)); return; }
    const dxPx = e.clientX - drag.x0;
    if (!drag.moved && Math.abs(dxPx) < 3) return;
    if (!drag.moved) stopTimeline();
    drag.moved = true;
    const dt = dxPx / S.pps, o = drag.orig, c = drag.c, snap = !e.altKey;
    const src = sources.get(c.sourceId);
    if (drag.kind === 'move') {
      let ns = Math.max(0, o.start + dt);
      if (snap) {
        const s1 = snapTime(ns, c.id);
        if (s1 !== ns) ns = s1;
        else { const e1 = snapTime(ns + o.duration, c.id); if (e1 !== ns + o.duration) ns = Math.max(0, e1 - o.duration); }
      }
      c.start = ns;
    } else if (drag.kind === 'l') {
      let ns = o.start + dt;
      if (snap) ns = snapTime(ns, c.id);
      let d = ns - o.start;
      d = U.clamp(d, Math.max(-o.offset, -o.start), o.duration - MIN_CLIP);
      c.start = o.start + d; c.offset = o.offset + d; c.duration = o.duration - d;
    } else {
      let ne = o.start + o.duration + dt;
      if (snap) ne = snapTime(ne, c.id);
      c.duration = U.clamp(ne - o.start, MIN_CLIP, srcLen(src) - o.offset);
    }
    const el = clipEl(c.id);
    if (el) placeClip(el, c);
  }
  function onUp() {
    if (!drag) return;
    const d = drag; drag = null;
    tlLane.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
    if (d.kind !== 'seek' && d.moved) {
      pushUndo(d.before);
      changed();
      VR.setStatus(d.kind === 'move' ? `Moved “${d.c.name}” to ${U.fmtTime(d.c.start)}.` : `Trimmed “${d.c.name}” to ${U.fmtTime(d.c.duration)}.`);
    }
  }
  [tlLane, tlRuler].forEach(el => {
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  });

  // ---------- editing commands ----------
  function splitAtPlayhead() {
    const t = S.playhead;
    const inside = c => t > c.start + MIN_CLIP && t < clipEnd(c) - MIN_CLIP;
    let c = selected();
    if (!c || !inside(c)) c = [...S.clips].reverse().find(inside);
    if (!c) { VR.setStatus('Move the playhead inside a clip to split it there.'); return; }
    stopTimeline();
    pushUndo();
    const left = t - c.start;
    const b = { ...c, id: S.nextId++, start: t, offset: c.offset + left, duration: c.duration - left };
    c.duration = left;
    S.clips.push(b);
    S.sel = b.id;
    changed();
    VR.setStatus(`Split “${c.name}” at ${U.fmtTime(t)}.`);
  }
  function deleteSelected() {
    const c = selected();
    if (!c) return;
    stopTimeline();
    pushUndo();
    S.clips = S.clips.filter(x => x !== c);
    S.sel = null;
    changed();
    VR.setStatus(`Deleted “${c.name}”. Ctrl+Z brings it back.`);
  }
  function zoom(factor, anchorTime = S.playhead) {
    const viewX = timeToX(anchorTime) - tlScroll.scrollLeft;
    S.pps = U.clamp(S.pps * factor, 8, 800);
    render();
    tlScroll.scrollLeft = Math.max(0, timeToX(anchorTime) - viewX);
    scheduleSave();
  }
  function zoomToFit() {
    const end = Math.max(timelineEnd(), 1);
    S.pps = U.clamp((tlScroll.clientWidth - 50) / end, 8, 800);
    render();
    tlScroll.scrollLeft = 0;
    scheduleSave();
  }
  function newProject() {
    if (!S.clips.length && !S.undo.length) return;
    if (!confirm('Start a new project? This clears the timeline and can’t be undone.')) return;
    stopAllPlayback();
    S.clips = []; S.undo = []; S.redo = []; S.sel = null; S.playhead = 0; S.takeNo = 0;
    if (S.state === 'retry') closeRetry();
    changed();
    VR.setStatus('New project. Record a section, then accept it to start the timeline.');
  }
  // Mix every clip into one track (overlaps add together) for export.
  function mixdown() {
    if (!S.clips.length) return null;
    stopTimeline();
    const sr = A.ensure().sampleRate;
    const out = new Float32Array(Math.ceil(timelineEnd() * sr));
    const cache = new Map();
    for (const c of S.clips) {
      const src = sources.get(c.sourceId);
      let data = cache.get(src.id);
      if (!data) { data = D.resample(src.data, src.sampleRate, sr); cache.set(src.id, data); }
      const o0 = Math.round(c.offset * sr), n = Math.round(c.duration * sr), s0 = Math.round(c.start * sr);
      for (let i = 0; i < n && s0 + i < out.length; i++) out[s0 + i] += data[o0 + i] || 0;
    }
    return { samples: out, sampleRate: sr, base: 'studio-mix', what: `the timeline (${U.fmtTime(out.length / sr)})` };
  }
  const exportCtl = VR.exportControl($('studioExport'), mixdown);

  // ---------- review (accept / reject) ----------
  function showTakeCard(mode) {
    takeCard.hidden = false;
    takeActions.hidden = mode !== 'review';
    if (mode === 'live') { takeTitle.textContent = 'Recording'; takeNote.textContent = 'LIVE'; }
  }
  function playPending() {
    if (!S.pending) return;
    S.tlPlaying = false;
    P.play([{ buffer: takeBuffer(S.pending), when: 0, offset: 0, duration: takeLen(S.pending), tag: 'pending' }], updateButtons);
    updateButtons();
  }
  // Add audio as a new clip at the end of the timeline.
  function appendClip(samples, sampleRate, extras = {}) {
    pushUndo();
    const src = addSource(samples, sampleRate);
    if (extras.table) src.table = extras.table;
    if (extras.buffer) src.buffer = extras.buffer;
    const c = { id: S.nextId++, sourceId: src.id, start: timelineEnd(), offset: 0, duration: srcLen(src), name: `Take ${++S.takeNo}` };
    S.clips.push(c);
    return c;
  }
  function accept() {
    const p = S.pending;
    if (!p) return;
    stopAllPlayback();
    const c = appendClip(p.samples, p.sampleRate, p);
    S.sel = c.id;
    S.playhead = clipEnd(c);
    S.pending = null; S.state = 'idle';
    takeCard.hidden = true;
    changed();
    revealTime(clipEnd(c));
    VR.setStatus(`Added “${c.name}” at ${U.fmtTime(c.start)}. Record the next section when you’re ready.`);
  }
  function reject(msg = 'Take discarded. Record it again when you’re ready.') {
    if (!S.pending) return;
    stopAllPlayback();
    S.pending = null; S.state = 'idle';
    takeCard.hidden = true;
    updateButtons();
    VR.setStatus(msg);
  }

  // ---------- retry & compare ----------
  function startRetry() {
    const c = selected();
    if (!c || S.state !== 'idle') return;
    stopAllPlayback();
    S.state = 'retry';
    S.retry = { clipId: c.id, attempt: null, attempts: 0 };
    VR.ui.setIdleLabel('RETRY');
    renderCompare();
    cmpCard.hidden = false;
    cmpCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    updateButtons();
    VR.setStatus(`Retrying “${c.name}”. Press R or the record button to record a new attempt. Esc cancels.`);
  }
  function renderCompare() {
    const r = S.retry, c = r && clipById(r.clipId);
    if (!c) return;
    cmpTitle.textContent = `Retry · ${c.name}`;
    cmpNote.textContent = r.attempts ? `ATTEMPT ${r.attempts}` : '';
    cmpOrigLen.textContent = U.fmtTime(c.duration);
    cmpNewLen.textContent = r.attempt ? U.fmtTime(takeLen(r.attempt)) : '—';
    cmpNewEmpty.hidden = !!r.attempt || VR.recorder.recording;
    cmpNewEmpty.textContent = r.attempts ? 'Recording…' : 'Press R to record your new attempt';
  }
  function playCompare(which = 'both') {
    const r = S.retry, c = r && clipById(r.clipId);
    if (!c) return;
    S.tlPlaying = false;
    const segs = [];
    const orig = { buffer: bufferOf(sources.get(c.sourceId)), when: 0, offset: c.offset, duration: c.duration, tag: 'orig' };
    if (which !== 'new') segs.push(orig);
    if (which !== 'orig' && r.attempt) {
      segs.push({ buffer: takeBuffer(r.attempt), when: which === 'both' ? c.duration + 0.5 : 0, offset: 0, duration: takeLen(r.attempt), tag: 'new' });
    }
    P.play(segs, updateButtons);
    updateButtons();
  }
  function keepOriginal() {
    if (S.state !== 'retry') return;
    const had = S.retry.attempt;
    closeRetry();
    VR.setStatus(had ? 'Kept the original. The new attempt was deleted.' : 'Retry cancelled.');
  }
  function keepNew() {
    const r = S.retry, c = r && clipById(r.clipId);
    if (!r || !r.attempt) return;
    if (!c) { closeRetry(); VR.setStatus('That clip is no longer on the timeline.', true); return; }
    stopAllPlayback();
    pushUndo();
    const src = addSource(r.attempt.samples, r.attempt.sampleRate);
    src.table = r.attempt.table; src.buffer = r.attempt.buffer;
    const newDur = srcLen(src), delta = newDur - c.duration, oldEnd = clipEnd(c);
    // Later sections move with the length change so they don't overlap or leave a gap.
    let moved = 0;
    if (Math.abs(delta) > 0.001) {
      for (const o of S.clips) if (o !== c && o.start >= oldEnd - 0.001) { o.start = Math.max(0, o.start + delta); moved++; }
    }
    c.sourceId = src.id; c.offset = 0; c.duration = newDur;
    closeRetry();
    changed();
    const shift = moved ? ` ${moved} later clip${moved > 1 ? 's' : ''} moved ${delta > 0 ? 'later' : 'earlier'} by ${Math.abs(delta).toFixed(1)}s.` : '';
    VR.setStatus(`Kept the new attempt for “${c.name}”.${shift}`);
  }
  function closeRetry() {
    stopAllPlayback();
    S.retry = null; S.state = 'idle';
    cmpCard.hidden = true;
    VR.ui.setIdleLabel('RECORD');
    updateButtons();
  }

  function revealTime(t) {
    const x = timeToX(t);
    if (x < tlScroll.scrollLeft || x > tlScroll.scrollLeft + tlScroll.clientWidth - 40) {
      tlScroll.scrollLeft = Math.max(0, x - tlScroll.clientWidth * 0.6);
    }
  }

  // ---------- buttons ----------
  tlPlay.addEventListener('click', toggleTimeline);
  tlToStart.addEventListener('click', () => seek(0));
  tlSplit.addEventListener('click', splitAtPlayhead);
  tlRetry.addEventListener('click', startRetry);
  tlDelete.addEventListener('click', deleteSelected);
  tlUndo.addEventListener('click', undo);
  tlRedo.addEventListener('click', redo);
  tlZoomIn.addEventListener('click', () => zoom(1.5));
  tlZoomOut.addEventListener('click', () => zoom(1 / 1.5));
  tlFit.addEventListener('click', zoomToFit);
  tlNew.addEventListener('click', newProject);
  takePlay.addEventListener('click', () => (P.playing ? stopAllPlayback() : playPending()));
  takeAccept.addEventListener('click', accept);
  takeReject.addEventListener('click', () => reject());
  cmpPlayOrig.addEventListener('click', () => playCompare('orig'));
  cmpPlayNew.addEventListener('click', () => playCompare('new'));
  cmpPlayBoth.addEventListener('click', () => playCompare('both'));
  cmpAgain.addEventListener('click', () => VR.app.toggleRecord());
  cmpKeepOrig.addEventListener('click', keepOriginal);
  cmpKeepNew.addEventListener('click', keepNew);
  tlScroll.addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoom(e.deltaY < 0 ? 1.2 : 1 / 1.2, xToTime(e.clientX));
  }, { passive: false });

  // ---------- mode interface ----------
  VR.studio = {
    view,
    intro() {
      if (!S.loaded) return 'Compose: loading your project…';
      if (S.state === 'review') return 'Compose: accept or reject the take you just recorded.';
      if (S.state === 'retry') return 'Compose: finish the retry, or press Esc to cancel it.';
      return S.clips.length
        ? `Compose: ${S.clips.length} clip${S.clips.length > 1 ? 's' : ''}, ${U.fmtTime(timelineEnd())} long. Record the next section, or select a clip to edit it.`
        : 'Compose: record a section, then accept it to start the timeline.';
    },
    enter() {
      view.hidden = false;
      VR.ui.setIdleLabel(S.state === 'retry' ? 'RETRY' : 'RECORD');
      render(); updateButtons();
    },
    leave() { stopAllPlayback(); view.hidden = true; },
    beforeRecord() { stopAllPlayback(); return true; },
    onRecordStart() {
      if (S.state === 'review') {
        // Recording again while a take waits for review replaces that take.
        S.pending = null; S.state = 'idle';
      }
      if (S.state === 'retry') {
        S.retry.attempt = null; S.retry.attempts++;
        renderCompare();
        VR.setStatus(`Recording attempt ${S.retry.attempts}… press R or Space to stop.`);
      } else {
        showTakeCard('live');
        VR.setStatus('Recording… press R or Space to stop.');
      }
      updateButtons();
    },
    onTake(r) {
      if (S.state === 'retry') {
        S.retry.attempt = r ? takeLike(r) : null;
        renderCompare();
        updateButtons();
        if (r) {
          VR.setStatus(`Attempt ${S.retry.attempts} recorded.${VR.trimNote(r)} Playing the original, then the new attempt. Keep one, or press R to try again.`);
          playCompare('both');
        }
        return;
      }
      if (!r) { takeCard.hidden = true; updateButtons(); return; }
      S.pending = takeLike(r);
      S.state = 'review';
      takeTitle.textContent = 'New take';
      takeNote.textContent = U.fmtTime(takeLen(S.pending));
      showTakeCard('review');
      updateButtons();
      VR.setStatus(`Take recorded.${VR.trimNote(r)} Accept it to add it to the timeline, or reject it.`);
      playPending();
    },
    togglePlay() {
      if (S.state === 'review') return P.playing ? stopAllPlayback() : playPending();
      if (S.state === 'retry') return P.playing ? stopAllPlayback() : playCompare('both');
      toggleTimeline();
    },
    isPlaying: () => P.playing,
    clockTime: () => (S.tlPlaying || !P.playing ? S.playhead : P.elapsed()),
    frame() {
      const R = VR.recorder;
      if (S.tlPlaying && P.playing) {
        S.playhead = S.playFrom + P.elapsed();
        placePlayhead();
        revealTime(S.playhead);
      }
      // live waveform while recording
      if (R.recording) {
        const canvas = S.state === 'retry' ? cmpNewWave : takeWave;
        const n = W.buckets(canvas);
        const recent = R.livePeaks.slice(-n);
        W.bars(canvas, recent.length < n ? new Array(n - recent.length).fill([0, 0]).concat(recent) : recent, { played: 1 });
        return;
      }
      const tag = P.currentTag();
      if (S.state === 'review' && S.pending) {
        const len = takeLen(S.pending);
        const frac = tag === 'pending' ? Math.min(1, P.elapsed() / len) : 0;
        W.bars(takeWave, D.tablePeaks(S.pending.table, 0, len, W.buckets(takeWave)), { played: frac, playhead: tag === 'pending' ? frac : null });
      }
      if (S.state === 'retry' && S.retry) {
        const c = clipById(S.retry.clipId);
        if (!c) return;
        const seg = P.playing && P.segs.find(s => s.tag === tag);
        const fracOf = t => (seg && tag === t ? Math.min(1, (P.elapsed() - seg.when) / seg.duration) : 0);
        const fo = fracOf('orig'), fn = fracOf('new');
        W.bars(cmpOrigWave, D.tablePeaks(tableOf(sources.get(c.sourceId)), c.offset, c.offset + c.duration, W.buckets(cmpOrigWave)),
          { played: fo, playhead: tag === 'orig' ? fo : null });
        if (S.retry.attempt) {
          const a = S.retry.attempt;
          W.bars(cmpNewWave, D.tablePeaks(a.table, 0, takeLen(a), W.buckets(cmpNewWave)), { played: fn, playhead: tag === 'new' ? fn : null });
        } else W.bars(cmpNewWave, null, { midline: false });
        cmpOrigRow.classList.toggle('active', tag === 'orig');
        cmpNewRow.classList.toggle('active', tag === 'new');
      }
    },
    onKey(e) {
      const k = e.key, ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && (k === 'z' || k === 'Z')) { e.shiftKey ? redo() : undo(); return true; }
      if (ctrl && (k === 'y' || k === 'Y')) { redo(); return true; }
      if (ctrl || e.altKey || VR.recorder.recording) return false;
      if (S.state === 'review') {
        if (k === 'Enter') { accept(); return true; }
        if (k === 'Escape') { reject(); return true; }
      }
      if (S.state === 'retry') {
        if (k === 'n' || k === 'N') { keepNew(); return true; }
        if (k === 'o' || k === 'O' || k === 'Escape') { keepOriginal(); return true; }
      }
      if (k === 's' || k === 'S') { splitAtPlayhead(); return true; }
      if (k === 't' || k === 'T') { startRetry(); return true; }
      if (k === 'Delete' || k === 'Backspace') { deleteSelected(); return true; }
      if (k === 'Home') { seek(0); return true; }
      if (k === 'Escape') { select(null); return true; }
      if (k === '+' || k === '=') { zoom(1.5); return true; }
      if (k === '-' || k === '_') { zoom(1 / 1.5); return true; }
      return false;
    },
    onResize() { if (!view.hidden) render(); },
    sync() { updateButtons(); },
    // Used by Record mode's "To Compose" button. Works even while Compose is hidden.
    appendTake(samples, sampleRate) {
      const c = appendClip(samples, sampleRate);
      changed();
      return c;
    },
    state: () => S,   // for debugging from the console
  };

  VR.ui.listeners.push(() => VR.studio.sync());
  load();
})();
