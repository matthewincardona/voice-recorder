/* Shared pieces used by both modes: storage, the audio context and output bus, a
   buffer player, the microphone and its picker, the recorder, DSP helpers, waveform
   drawing, the level meter and the shared status/record-button UI.
   Plain script (not a module) so the page also works when opened straight from disk. */
(() => {
  const VR = window.VR = {};
  const $ = VR.$ = id => document.getElementById(id);

  // ---------- helpers ----------
  const U = VR.util = {
    toDb: v => v > 0 ? 20 * Math.log10(v) : -Infinity,
    fmtDb: db => isFinite(db) ? db.toFixed(1) : '−∞',
    fmtTime(s) {
      s = Math.max(0, s || 0);
      const m = Math.floor(s / 60), sec = s - m * 60;
      return `${m}:${sec.toFixed(1).padStart(4, '0')}`;
    },
    fmtBytes: b => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`,
    clamp: (v, lo, hi) => Math.min(hi, Math.max(lo, v)),
  };

  // Storage can be unavailable (privacy settings, sandboxed pages); values then last for this visit only.
  const store = VR.store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* not saved */ } },
  };

  const statusEl = $('status');
  VR.setStatus = (msg, err = false) => { statusEl.textContent = msg; statusEl.classList.toggle('err', err); };

  VR.download = (blob, name) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };

  // ---------- audio context + output bus ----------
  // Everything that plays goes through `out`, which feeds an analyser so the level
  // meter can show playback as well as the mic.
  const A = VR.audio = { ac: null, out: null, outAnalyser: null };
  A.ensure = () => {
    if (!A.ac) {
      A.ac = new (window.AudioContext || window.webkitAudioContext)();
      A.outAnalyser = A.ac.createAnalyser();
      A.outAnalyser.fftSize = 2048;
      A.out = A.ac.createGain();
      A.out.connect(A.outAnalyser);
      A.outAnalyser.connect(A.ac.destination);
    }
    if (A.ac.state === 'suspended') A.ac.resume();
    return A.ac;
  };
  A.bufferFrom = (samples, sampleRate) => {
    const b = A.ensure().createBuffer(1, Math.max(1, samples.length), sampleRate);
    if (samples.length) b.copyToChannel(samples, 0);
    return b;
  };

  // ---------- buffer player ----------
  // Plays a list of segments: { buffer, when (s from start), offset, duration, tag }.
  // One thing plays at a time; starting a new list stops the previous one.
  const P = VR.player = { playing: false, t0: 0, segs: [], nodes: [], end: 0, token: 0, onEnd: null };
  P.play = (segs, onEnd) => {
    P.stop();
    const ac = A.ensure();
    P.t0 = ac.currentTime + 0.03;
    P.segs = segs.filter(s => s.duration > 0);
    P.end = P.segs.reduce((m, s) => Math.max(m, s.when + s.duration), 0);
    P.onEnd = onEnd || null;
    for (const s of P.segs) {
      const n = ac.createBufferSource();
      n.buffer = s.buffer;
      n.connect(A.out);
      n.start(P.t0 + s.when, s.offset, s.duration);
      P.nodes.push(n);
    }
    P.playing = true;
    const tok = P.token;
    setTimeout(() => {
      if (tok !== P.token || !P.playing) return;
      const cb = P.onEnd;
      P.stop();
      if (cb) cb();
    }, (P.end + 0.08) * 1000);
  };
  P.stop = () => {
    P.token++;
    for (const n of P.nodes) { try { n.stop(); } catch (e) { /* already stopped */ } n.disconnect(); }
    P.nodes = [];
    P.playing = false;
  };
  P.elapsed = () => P.playing && A.ac ? Math.max(0, A.ac.currentTime - P.t0) : 0;
  P.currentTag = () => {
    if (!P.playing) return null;
    const e = P.elapsed();
    const s = P.segs.find(s => e >= s.when && e < s.when + s.duration);
    return s ? s.tag : null;
  };

  // ---------- DSP ----------
  const D = VR.dsp = {};

  // Leading-silence trim. Scan 10 ms windows for the first peak above the threshold, then
  // back up 80 ms so soft starts like "h" or "s" aren't clipped. Threshold: 26 dB below the
  // take's loudest peak, but never below -50 dBFS, so quiet takes still trim and hiss doesn't count.
  D.findAudioStart = (samples, sampleRate) => {
    let peak = 0;
    for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > peak) peak = a; }
    const threshold = Math.max(0.00316, peak * 0.05);
    if (peak < threshold) return 0;
    const win = Math.max(1, Math.round(sampleRate * 0.01));
    const preRoll = Math.round(sampleRate * 0.08);
    for (let w = 0; w < samples.length; w += win) {
      const end = Math.min(samples.length, w + win);
      for (let i = w; i < end; i++) {
        if (Math.abs(samples[i]) >= threshold) return Math.max(0, w - preRoll);
      }
    }
    return 0;
  };

  // 16-bit PCM mono WAV.
  // Mono WAV. bits: 16 or 24 (integer PCM) or 32 (IEEE float, which needs a fact chunk).
  D.encodeWav = (samples, sampleRate, bits = 16) => {
    const float = bits === 32, bps = bits / 8, n = samples.length, dataSize = n * bps;
    const fmtSize = float ? 18 : 16, head = 12 + 8 + fmtSize + (float ? 12 : 0) + 8;
    const buf = new ArrayBuffer(head + dataSize);
    const v = new DataView(buf);
    const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, head - 8 + dataSize, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, fmtSize, true);
    v.setUint16(20, float ? 3 : 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * bps, true);
    v.setUint16(32, bps, true); v.setUint16(34, bits, true);
    let o = 20 + fmtSize;
    if (float) { v.setUint16(36, 0, true); str(o, 'fact'); v.setUint32(o + 4, 4, true); v.setUint32(o + 8, n, true); o += 12; }
    str(o, 'data'); v.setUint32(o + 4, dataSize, true); o += 8;
    if (float) {
      for (let i = 0; i < n; i++, o += 4) v.setFloat32(o, samples[i], true);
    } else if (bits === 24) {
      for (let i = 0; i < n; i++, o += 3) {
        const x = Math.max(-1, Math.min(1, samples[i]));
        const q = Math.round(x < 0 ? x * 0x800000 : x * 0x7fffff);
        v.setUint8(o, q & 0xff); v.setUint8(o + 1, (q >> 8) & 0xff); v.setUint8(o + 2, (q >> 16) & 0xff);
      }
    } else {
      for (let i = 0; i < n; i++, o += 2) {
        const x = Math.max(-1, Math.min(1, samples[i]));
        v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true);
      }
    }
    return new Blob([buf], { type: 'audio/wav' });
  };

  D.computePeaks = (samples, buckets) => {
    const out = new Array(buckets);
    const step = samples.length / buckets;
    for (let b = 0; b < buckets; b++) {
      let mn = 1, mx = -1;
      const s = Math.floor(b * step), e = Math.max(s + 1, Math.floor((b + 1) * step));
      for (let i = s; i < e && i < samples.length; i++) { const v = samples[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      out[b] = mn > mx ? [0, 0] : [mn, mx];
    }
    return out;
  };

  // A fixed-resolution min/max table (~400 per second) so any time range can be drawn fast.
  D.peakTable = (samples, sampleRate, perSec = 400) => {
    const step = Math.max(1, Math.round(sampleRate / perSec));
    const n = Math.ceil(samples.length / step);
    const mn = new Float32Array(n), mx = new Float32Array(n);
    for (let b = 0; b < n; b++) {
      let lo = 1, hi = -1;
      const end = Math.min(samples.length, (b + 1) * step);
      for (let i = b * step; i < end; i++) { const v = samples[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
      mn[b] = lo > hi ? 0 : lo; mx[b] = lo > hi ? 0 : hi;
    }
    return { step, sampleRate, mn, mx };
  };
  D.tablePeaks = (t, startSec, endSec, buckets) => {
    const a = startSec * t.sampleRate / t.step, b = endSec * t.sampleRate / t.step;
    const out = new Array(buckets);
    for (let i = 0; i < buckets; i++) {
      const s = Math.floor(a + (b - a) * i / buckets);
      const e = Math.max(s + 1, Math.floor(a + (b - a) * (i + 1) / buckets));
      let lo = 1, hi = -1;
      for (let j = Math.max(0, s); j < e && j < t.mn.length; j++) { if (t.mn[j] < lo) lo = t.mn[j]; if (t.mx[j] > hi) hi = t.mx[j]; }
      out[i] = lo > hi ? [0, 0] : [lo, hi];
    }
    return out;
  };

  // Linear resample (only used when a saved project was recorded at another sample rate).
  D.resample = (samples, from, to) => {
    if (from === to) return samples;
    const n = Math.round(samples.length * to / from), out = new Float32Array(n), r = from / to;
    for (let i = 0; i < n; i++) {
      const x = i * r, i0 = Math.floor(x), f = x - i0;
      out[i] = (samples[i0] || 0) * (1 - f) + (samples[i0 + 1] || 0) * f;
    }
    return out;
  };

  // ---------- MP3 encoding ----------
  // Browsers can't make MP3s on their own, so this uses lamejs (LGPL, js/vendor/lame.min.js).
  // It's loaded the first time someone exports an MP3, with a plain script tag so it also
  // works when the page is opened from disk.
  let lameLoading = null;
  function loadLame() {
    if (window.lamejs && window.lamejs.Mp3Encoder) return Promise.resolve();
    if (!lameLoading) {
      lameLoading = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'js/vendor/lame.min.js';
        s.onload = () => (window.lamejs && window.lamejs.Mp3Encoder ? resolve() : reject(new Error('the MP3 encoder did not start')));
        s.onerror = () => { lameLoading = null; reject(new Error('could not load js/vendor/lame.min.js')); };
        document.head.appendChild(s);
      });
    }
    return lameLoading;
  }
  // Mono constant-bitrate MP3. Encodes in slices and yields between them so the page stays responsive.
  D.encodeMp3 = async (samples, sampleRate, kbps = 192) => {
    await loadLame();
    const supported = [48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];
    if (!supported.includes(sampleRate)) { samples = D.resample(samples, sampleRate, 48000); sampleRate = 48000; }
    if (sampleRate <= 24000) kbps = Math.min(kbps, 160);   // the low-rate MP3 flavour tops out at 160 kbps
    const enc = new window.lamejs.Mp3Encoder(1, sampleRate, kbps);
    const parts = [], CH = 1152 * 64, pcm = new Int16Array(CH);
    for (let i = 0, k = 0; i < samples.length; i += CH, k++) {
      const n = Math.min(CH, samples.length - i);
      for (let j = 0; j < n; j++) {
        const s = Math.max(-1, Math.min(1, samples[i + j]));
        pcm[j] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      const out = enc.encodeBuffer(n === CH ? pcm : pcm.subarray(0, n));
      if (out.length) parts.push(out);
      if (k % 8 === 7) await new Promise(r => setTimeout(r));
    }
    const tail = enc.flush();
    if (tail.length) parts.push(tail);
    return new Blob(parts, { type: 'audio/mpeg' });
  };

  // ---------- export button (shared by both modes) ----------
  // A split button: the main part exports in the current format, the caret opens a menu
  // to switch format and pick its quality (WAV bit depth, MP3 bitrate). Each quality
  // option has a short "good for" note. Choices are shared by both modes and remembered.
  const WAV_KBPS = 768;   // 16-bit mono at 48 kHz, what the MP3 size hints compare against
  const smaller = kbps => { const r = WAV_KBPS / kbps; return r < 3 ? r.toFixed(1) : String(Math.round(r)); };
  const FORMATS = {
    wav: {
      label: 'WAV', storeKey: 'vr.wavBits', fallback: 24, group: 'WAV BIT DEPTH',
      options: [
        { value: 16, short: '16-bit', name: '16-bit',
          note: 'CD quality. Plays everywhere: sharing, listening, most editing.' },
        { value: 24, short: '24-bit', name: '24-bit',
          note: 'Studio standard. More headroom for mixing and mastering in a DAW. 1.5× the size of 16-bit.' },
        { value: 32, short: '32 float', name: '32-bit float',
          note: 'Keeps the recording exactly as captured, and never clips. For heavy processing; some players can\u2019t open it. 2× the size of 16-bit.' },
      ],
      hint: o => `${o.name}, lossless`,
    },
    mp3: {
      label: 'MP3', storeKey: 'vr.mp3Kbps', fallback: 192, group: 'MP3 BITRATE',
      unit: 'kbps',
      options: [
        { value: 96, note: 'Voice notes and drafts. Speech stays clear and files stay tiny for messaging.' },
        { value: 128, note: 'Podcasts, voice-over, audiobooks. The usual choice for spoken word.' },
        { value: 192, note: 'Good all-rounder. Speech with background music or singing.' },
        { value: 256, note: 'Music and vocals. Hard to tell apart from WAV for most listeners.' },
        { value: 320, note: 'Highest MP3 quality. Final copies when WAV is too big to send.' },
      ].map(o => ({ ...o, short: String(o.value), name: `${o.value} kbps` })),
      hint: o => `${o.name}, about ${smaller(o.value)}× smaller`,
    },
  };
  const EX = VR.exporter = {
    format: store.get('vr.exportFormat') === 'mp3' ? 'mp3' : 'wav',
    quality: {},
    controls: [],
    option(f = EX.format) { return FORMATS[f].options.find(o => o.value === EX.quality[f]); },
    setFormat(f) {
      if (!FORMATS[f]) return;
      EX.format = f;
      store.set('vr.exportFormat', f);
      EX.controls.forEach(c => c.render());
    },
    setQuality(f, value) {
      if (!FORMATS[f] || !FORMATS[f].options.some(o => o.value === value)) return;
      EX.quality[f] = value;
      store.set(FORMATS[f].storeKey, String(value));
      EX.setFormat(f);   // picking a quality means you want that format
    },
    // kept for older callers and tests
    setKbps(k) { EX.setQuality('mp3', k); },
    get kbps() { return EX.quality.mp3; },
    get bits() { return EX.quality.wav; },
    async encode(samples, sampleRate) {
      return EX.format === 'mp3' ? D.encodeMp3(samples, sampleRate, EX.quality.mp3) : D.encodeWav(samples, sampleRate, EX.quality.wav);
    },
  };
  for (const [f, info] of Object.entries(FORMATS)) {
    const saved = parseInt(store.get(info.storeKey) || '', 10);
    EX.quality[f] = info.options.some(o => o.value === saved) ? saved : info.fallback;
  }
  const ICON_DOWNLOAD = '<svg viewBox="0 0 16 16"><path d="M7 1h2v7l2.5-2.5 1.4 1.4L8 11.8 3.1 6.9l1.4-1.4L7 8zM2 13h12v2H2z"/></svg>';
  const ICON_CARET = '<svg viewBox="0 0 16 16"><path d="M3.5 6h9L8 11z"/></svg>';

  // getAudio() returns { samples, sampleRate, base: 'file-name-without-extension', what: 'the take' }
  // (or a promise of it), or null if there is nothing to export.
  VR.exportControl = (root, getAudio) => {
    root.classList.add('export');
    root.innerHTML =
      `<button type="button" class="t-btn primary export-main">${ICON_DOWNLOAD}<span class="export-label"></span></button>` +
      `<button type="button" class="t-btn primary export-caret" aria-haspopup="menu" aria-expanded="false" aria-label="Choose export format" title="Choose export format">${ICON_CARET}</button>` +
      `<div class="export-menu" role="menu" hidden></div>`;
    const main = root.querySelector('.export-main'), caret = root.querySelector('.export-caret');
    const label = root.querySelector('.export-label'), menu = root.querySelector('.export-menu');
    let disabled = true, busy = false;

    for (const [f, info] of Object.entries(FORMATS)) {
      const item = document.createElement('button');
      item.type = 'button'; item.setAttribute('role', 'menuitemradio'); item.dataset.format = f;
      item.innerHTML = `<span class="fmt-check">✓</span><span class="fmt-name">${info.label}</span><span class="fmt-hint"></span>`;
      // Switching format keeps the menu open so that format's quality row shows up;
      // clicking the format that's already selected just closes it.
      item.addEventListener('click', () => { if (EX.format === f) close(true); else EX.setFormat(f); });
      menu.appendChild(item);
    }
    // One row of quality choices per format (only the selected format's row is shown), with
    // a "good for" note underneath for the option you're pointing at (or the selected one).
    const groups = [];
    for (const [f, info] of Object.entries(FORMATS)) {
      const g = document.createElement('div');
      g.className = 'fmt-opts'; g.dataset.group = f;
      g.setAttribute('role', 'group'); g.setAttribute('aria-label', info.group.toLowerCase());
      g.innerHTML = `<span class="fmt-opts-label">${info.group}${info.unit ? ` <em>${info.unit}</em>` : ''}</span><div class="fmt-opts-row"></div><p class="fmt-opts-note"></p>`;
      const row = g.querySelector('.fmt-opts-row'), note = g.querySelector('.fmt-opts-note');
      const show = o => { note.innerHTML = `<b>${o.name}:</b> ${o.note}`; };
      const reset = () => show(EX.option(f));
      for (const o of info.options) {
        const b = document.createElement('button');
        b.type = 'button'; b.setAttribute('role', 'menuitemradio'); b.dataset.opt = o.value;
        b.textContent = o.short;
        b.setAttribute('aria-label', `${info.label} ${o.name}`);
        b.addEventListener('click', () => { EX.setQuality(f, o.value); close(true); });
        b.addEventListener('pointerenter', () => show(o));
        b.addEventListener('focus', () => show(o));
        b.addEventListener('pointerleave', () => (g.contains(document.activeElement) && document.activeElement !== b ? null : reset()));
        b.addEventListener('blur', reset);
        row.appendChild(b);
      }
      groups.push({ f, g, reset });
      menu.appendChild(g);
    }

    const isOpen = () => !menu.hidden;
    function open() {
      menu.hidden = false;
      caret.setAttribute('aria-expanded', 'true');
      groups.forEach(x => x.reset());
      (menu.querySelector('[data-format][aria-checked="true"]') || menu.firstElementChild).focus();
    }
    function close(refocus) {
      if (menu.hidden) return;
      menu.hidden = true;
      caret.setAttribute('aria-expanded', 'false');
      if (refocus) caret.focus();
    }

    const ctl = {
      root, isOpen, close,
      render() {
        const info = FORMATS[EX.format], opt = EX.option();
        label.textContent = busy ? 'ENCODING…' : `EXPORT ${info.label}`;
        main.title = `Download as ${info.label}, ${opt.name}. ${opt.note}`;
        main.disabled = disabled || busy;
        caret.disabled = busy;
        menu.querySelectorAll('[data-format]').forEach(b => {
          const f = b.dataset.format;
          b.setAttribute('aria-checked', String(f === EX.format));
          b.querySelector('.fmt-hint').textContent = FORMATS[f].hint(EX.option(f));
        });
        for (const { f, g, reset } of groups) {
          g.querySelectorAll('[data-opt]').forEach(b => b.setAttribute('aria-checked', String(Number(b.dataset.opt) === EX.quality[f])));
          g.hidden = EX.format !== f;
          reset();
        }
      },
      setDisabled(d) { disabled = !!d; ctl.render(); },
    };

    main.addEventListener('click', async () => {
      if (disabled || busy) return;
      const a = await getAudio();
      if (!a) return;
      const fmt = EX.format, opt = EX.option(), file = `${a.base}.${fmt}`;
      busy = true; ctl.render();
      if (fmt === 'mp3') VR.setStatus(`Encoding ${a.what} as MP3 at ${opt.name}…`);
      try {
        const blob = await EX.encode(a.samples, a.sampleRate);
        VR.download(blob, file);
        VR.setStatus(`Exported ${a.what} as ${file} (${U.fmtBytes(blob.size)}, ${opt.name}).`);
      } catch (err) {
        VR.setStatus(`Could not export ${fmt.toUpperCase()}: ${err && err.message || err}`, true);
      } finally {
        busy = false; ctl.render();
      }
    });
    caret.addEventListener('click', () => (isOpen() ? close(true) : open()));
    document.addEventListener('pointerdown', e => { if (isOpen() && !root.contains(e.target)) close(false); });

    EX.controls.push(ctl);
    ctl.render();
    return ctl;
  };

  // While a format menu is open it owns the keyboard: Up/Down move between rows (and
  // Left/Right within a quality row), Esc closes, and the app's shortcuts (R, Space,
  // Delete…) are held back. Capture phase runs before app.js.
  document.addEventListener('keydown', e => {
    const ctl = EX.controls.find(c => c.isOpen());
    if (!ctl) return;
    e.stopImmediatePropagation();
    const formats = [...ctl.root.querySelectorAll('[data-format]')];
    const groupItems = [...ctl.root.querySelectorAll('.fmt-opts:not([hidden])')].map(g => [...g.querySelectorAll('[data-opt]')]);
    const rows = [...formats, ...groupItems.map(items => items.find(b => b.getAttribute('aria-checked') === 'true') || items[0])];
    const a = document.activeElement, inGroup = groupItems.find(items => items.includes(a));
    const row = inGroup ? formats.length + groupItems.indexOf(inGroup) : rows.indexOf(a);
    const step = (list, i, d) => list[(i + d + list.length) % list.length].focus();
    if (e.key === 'Escape') { e.preventDefault(); ctl.close(true); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); step(rows, row, 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); step(rows, row, -1); }
    else if (inGroup && e.key === 'ArrowRight') { e.preventDefault(); step(inGroup, inGroup.indexOf(a), 1); }
    else if (inGroup && e.key === 'ArrowLeft') { e.preventDefault(); step(inGroup, inGroup.indexOf(a), -1); }
    else if (e.key === 'Tab') ctl.close(false);
  }, true);

  // ---------- waveform drawing ----------
  const W = VR.draw = {};
  W.fit = (canvas, maxW = 16384) => {
    const dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.min(maxW, Math.round(r.width * dpr)));
    const h = Math.max(1, Math.round(r.height * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    return { W: w, H: h, dpr };
  };
  W.buckets = canvas => {
    const { W: w, dpr } = W.fit(canvas);
    return Math.max(1, Math.floor(w / (3 * dpr)));
  };
  W.bars = (canvas, peaks, opts = {}) => {
    const { played = 0, colorA = '#f0567a', colorB = '#5b5367', playhead = null, midline = true } = opts;
    const { W: w, H: h, dpr } = W.fit(canvas);
    const ctx = canvas.getContext('2d');
    const mid = h / 2, bar = 2 * dpr, gap = dpr, n = Math.floor(w / (bar + gap));
    ctx.clearRect(0, 0, w, h);
    if (midline) { ctx.fillStyle = 'rgba(255,255,255,0.06)'; ctx.fillRect(0, mid, w, Math.max(1, dpr)); }
    if (peaks && peaks.length) {
      const playedX = played * w;
      for (let i = 0; i < n; i++) {
        const p = peaks[Math.min(peaks.length - 1, Math.floor(i * peaks.length / n))];
        const amp = Math.max(Math.abs(p[0]), Math.abs(p[1]));
        const bh = Math.max(dpr, amp * (h - 8 * dpr));
        const x = i * (bar + gap);
        ctx.fillStyle = x < playedX ? colorA : colorB;
        ctx.fillRect(x, mid - bh / 2, bar, bh);
      }
    }
    if (playhead != null) {
      ctx.fillStyle = '#f1eef5';
      ctx.fillRect(Math.round(playhead * w) - dpr, 0, 2 * dpr, h);
    }
  };

  // ---------- take counter (Practice only) ----------
  const takeNumEl = $('takeNum');
  VR.takes = {
    count: parseInt(store.get('vr.takeCount') || '0', 10) || 0,
    next() { this.count += 1; store.set('vr.takeCount', String(this.count)); takeNumEl.textContent = this.count; return this.count; },
    reset() { this.count = 0; store.set('vr.takeCount', '0'); takeNumEl.textContent = '0'; },
  };
  takeNumEl.textContent = VR.takes.count;
  $('takeReset').addEventListener('click', () => VR.takes.reset());

  // ---------- record button / shared UI state ----------
  const stage = $('stage'), recBtn = $('recBtn'), recLabel = $('recLabel'), micBtn = $('micBtn');
  const ui = VR.ui = { idleLabel: 'RECORD', listeners: [] };
  ui.setIdleLabel = label => { ui.idleLabel = label; ui.sync(); };
  ui.sync = () => {
    const R = VR.recorder;
    stage.classList.toggle('recording', R.recording);
    recLabel.textContent = R.recording ? 'STOP' : ui.idleLabel;
    recBtn.setAttribute('aria-label', R.recording ? 'Stop recording' : 'Start recording');
    micBtn.disabled = R.recording || R.starting;
    ui.listeners.forEach(f => f());
  };
  const clockEl = $('clock');
  ui.setClock = t => {
    const whole = Math.floor(t);
    clockEl.innerHTML = `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}<small>.${Math.floor((t % 1) * 10)}</small>`;
  };

  // ---------- level meter ----------
  const meterFill = $('meterFill'), meterPeak = $('meterPeak'), dbReadout = $('dbReadout');
  const meterBuf = new Float32Array(2048);
  const DB_FLOOR = -60;
  const dbToPct = db => Math.max(0, Math.min(100, (db - DB_FLOOR) / -DB_FLOOR * 100));
  let peakHoldDb = -Infinity, peakHoldAt = 0;
  VR.meter = {
    resetHold() { peakHoldDb = -Infinity; },
    update(an) {
      if (!an) {
        meterFill.style.width = '0%';
        meterPeak.style.opacity = 0;
        dbReadout.innerHTML = '<b>—</b> dBFS';
        return;
      }
      an.getFloatTimeDomainData(meterBuf);
      let sumSq = 0, peak = 0;
      for (let i = 0; i < meterBuf.length; i++) { const v = meterBuf[i]; sumSq += v * v; const a = Math.abs(v); if (a > peak) peak = a; }
      const rmsDb = U.toDb(Math.sqrt(sumSq / meterBuf.length));
      const peakDb = U.toDb(peak);
      const now = performance.now();
      if (peakDb > peakHoldDb || now - peakHoldAt > 1500) { peakHoldDb = peakDb; peakHoldAt = now; }
      meterFill.style.width = dbToPct(peakDb) + '%';
      meterPeak.style.opacity = isFinite(peakHoldDb) ? 1 : 0;
      meterPeak.style.left = `calc(${dbToPct(peakHoldDb)}% - 1px)`;
      dbReadout.innerHTML = `<b class="${peak >= 0.999 ? 'clip' : ''}">${U.fmtDb(Math.max(rmsDb, -99))}</b> dBFS`;
    },
  };

  // ---------- microphone ----------
  // Browsers only reveal device names once mic access is granted, and some (Chrome with
  // "allow this time", pages opened from disk) only while a mic stream is open. Chrome also
  // asks again whenever such a page reopens the mic, so once access is granted we keep one
  // stream open and reuse it for every take.
  const micName = $('micName'), micDialog = $('micDialog');
  const micList = $('micList'), micHint = $('micHint'), micAllow = $('micAllow');
  const M = VR.mic = { ready: false, dialog: micDialog };
  let selectedDeviceId = store.get('vr.deviceId') || '';
  let activeLabel = '';
  let devices = [];
  let liveStream = null, liveDeviceId = null;
  let knownLabels = {};
  try { knownLabels = JSON.parse(store.get('vr.micLabels') || '{}') || {}; } catch (e) { knownLabels = {}; }
  const stripDefault = label => label.replace(/^(Default|Communications)\s*-\s*/i, '');

  // Some browsers never answer this query for pages opened from disk, so don't wait long.
  M.permission = async () => {
    try {
      return await Promise.race([
        navigator.permissions.query({ name: 'microphone' }).then(p => p.state),
        new Promise(r => setTimeout(() => r('unknown'), 800)),
      ]);
    } catch (e) { return 'unknown'; }
  };

  function learnFromStream(s) {
    const t = s && s.getAudioTracks()[0];
    if (!t || !t.label) return;
    const id = (t.getSettings && t.getSettings().deviceId) || '';
    if (id) {
      knownLabels[id] = id === 'default' || id === 'communications' ? t.label : stripDefault(t.label);
      store.set('vr.micLabels', JSON.stringify(knownLabels));
    }
  }

  function setSelected(id) { selectedDeviceId = id; store.set('vr.deviceId', id); }

  async function openMic() {
    const base = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: selectedDeviceId ? { ...base, deviceId: { exact: selectedDeviceId } } : base
      });
    } catch (err) {
      // The chosen device was unplugged: fall back to the default one.
      if (selectedDeviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
        setSelected('');
        return navigator.mediaDevices.getUserMedia({ audio: base });
      }
      throw err;
    }
  }

  const streamAlive = s => !!s && s.getAudioTracks().some(t => t.readyState === 'live');

  M.get = async () => {
    if (streamAlive(liveStream) && liveDeviceId === selectedDeviceId) return liveStream;
    const s = await openMic();
    if (liveStream && liveStream !== s) liveStream.getTracks().forEach(t => t.stop());
    liveStream = s;
    liveDeviceId = selectedDeviceId;
    s.getAudioTracks().forEach(t => t.addEventListener('ended', () => {
      if (liveStream === s) { liveStream = null; refreshDevices(); }   // e.g. unplugged
    }));
    const t = s.getAudioTracks()[0];
    if (t && t.label) activeLabel = t.label;
    learnFromStream(s);
    M.ready = true;
    await enumerate();
    return s;
  };
  window.addEventListener('pagehide', () => { if (liveStream) liveStream.getTracks().forEach(t => t.stop()); liveStream = null; });

  function realDevices() {
    const real = devices.filter(d => d.label && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
    if (!real.length && activeLabel) real.push({ deviceId: selectedDeviceId, label: stripDefault(activeLabel), groupId: '' });
    return real;
  }
  function effectiveDevice() {
    const real = realDevices();
    if (selectedDeviceId) { const d = real.find(d => d.deviceId === selectedDeviceId); if (d) return d; }
    const def = devices.find(d => d.deviceId === 'default');
    if (def && def.label) {
      const name = stripDefault(def.label);
      const m = real.find(d => d.label === name) || real.find(d => def.groupId && d.groupId === def.groupId);
      if (m) return m;
    }
    if (activeLabel) { const m = real.find(d => d.label === activeLabel); if (m) return m; }
    return real[0] || null;
  }
  M.label = () => {
    const d = effectiveDevice();
    return d ? d.label : (activeLabel ? stripDefault(activeLabel) : 'Choose microphone');
  };
  M.renderName = () => {
    const label = M.label();
    micName.textContent = label;
    micBtn.title = effectiveDevice() || activeLabel ? `Recording from: ${label}. Click to change.` : 'Choose a recording device';
  };

  async function enumerate() {
    try {
      devices = (await navigator.mediaDevices.enumerateDevices())
        .filter(d => d.kind === 'audioinput')
        .map(d => ({ deviceId: d.deviceId, groupId: d.groupId, label: d.label || knownLabels[d.deviceId] || '' }));
    } catch (e) { devices = []; }
  }

  const blockedMsg = 'Microphone access is blocked. Allow it in the address bar, then press Refresh.';

  async function refreshDevices(mayOpenMic = false) {
    await enumerate();
    const named = realDevices().length > 0;
    const unnamed = devices.some(d => !d.label && d.deviceId !== 'default' && d.deviceId !== 'communications');
    if ((!named || unnamed) && devices.length && !VR.recorder.recording && !streamAlive(liveStream) &&
        (mayOpenMic === true || M.ready || (await M.permission()) === 'granted')) {
      try { await M.get(); }
      catch (err) { micHint.textContent = err && err.name === 'NotAllowedError' ? blockedMsg : `Could not open the microphone: ${err && err.message || err}`; }
    }
    M.renderName();
    if (micDialog.open) renderMicList();
  }

  async function selectDevice(id) {
    setSelected(id);
    activeLabel = '';
    M.renderName();
    if (micDialog.open) renderMicList();
    if (!VR.recorder.recording && (M.ready || streamAlive(liveStream))) {
      try { await M.get(); }
      catch (err) { micHint.textContent = err && err.name === 'NotAllowedError' ? blockedMsg : `Could not open that microphone: ${err && err.message || err}`; }
      M.renderName();
      if (micDialog.open) renderMicList();
    }
  }

  function renderMicList() {
    micList.innerHTML = '';
    const real = realDevices();
    const inUse = effectiveDevice();
    for (const d of real) {
      const on = inUse && d.deviceId === inUse.deviceId;
      const row = document.createElement('label');
      row.className = 'mic-opt' + (on ? ' sel' : '');
      const input = document.createElement('input');
      input.type = 'radio'; input.name = 'mic'; input.value = d.deviceId; input.checked = !!on;
      input.addEventListener('change', () => selectDevice(d.deviceId));
      const name = document.createElement('span');
      name.className = 'opt-name'; name.textContent = d.label; name.title = d.label;
      row.append(input, name);
      if (on) { const tag = document.createElement('span'); tag.className = 'opt-tag'; tag.textContent = 'IN USE'; row.append(tag); }
      micList.append(row);
    }
    micAllow.hidden = real.length > 0;
    if (real.length) micHint.textContent = '';
    else if (!micHint.textContent) micHint.textContent = devices.length
      ? 'Allow microphone access to see your devices.'
      : 'No microphones found. Plug one in, then press Refresh.';
  }

  M.prime = async () => { await M.get(); M.renderName(); if (micDialog.open) renderMicList(); };

  micBtn.addEventListener('click', () => {
    if (VR.recorder.recording) return;
    micHint.textContent = '';
    renderMicList();
    micDialog.showModal();
    refreshDevices(true);
  });
  micAllow.addEventListener('click', async () => {
    micAllow.disabled = true;
    micHint.textContent = 'Asking for microphone access…';
    try { await M.prime(); micHint.textContent = ''; }
    catch (err) {
      micHint.textContent = err && err.name === 'NotAllowedError' ? blockedMsg
        : err && err.name === 'NotFoundError' ? 'No microphone found. Plug one in, then press Refresh.'
        : `Could not open the microphone: ${err && err.message || err}`;
    } finally { micAllow.disabled = false; M.renderName(); renderMicList(); }
  });
  $('micRefresh').addEventListener('click', () => { micHint.textContent = ''; refreshDevices(true); });
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => refreshDevices());
  }

  // ---------- recorder ----------
  const workletCode = `
    class Capture extends AudioWorkletProcessor {
      constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; this.port.onmessage = e => { if (e.data === 'flush') this.flush(); }; }
      flush() { if (this.n) { this.port.postMessage(this.buf.slice(0, this.n)); this.n = 0; } }
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (ch) {
          for (let i = 0; i < ch.length; i++) {
            this.buf[this.n++] = ch[i];
            if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
          }
        }
        return true;
      }
    }
    registerProcessor('capture', Capture);`;
  let workletReady = null;

  // Pages opened from disk get a "null" origin and Chrome then refuses blob: worklets.
  // Try blob, then data:, then fall back to ScriptProcessorNode, which needs no script.
  async function loadWorklet() {
    const ac = A.ac;
    if (!ac.audioWorklet || typeof AudioWorkletNode === 'undefined') return false;
    const sources = [
      URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' })),
      'data:application/javascript;charset=utf-8,' + encodeURIComponent(workletCode),
    ];
    for (const src of sources) {
      try { await ac.audioWorklet.addModule(src); return true; } catch (e) { /* try next */ }
    }
    return false;
  }

  const R = VR.recorder = { recording: false, starting: false, analyser: null, livePeaks: [], startedAt: 0 };
  let srcNode = null, captureNode = null, sinkNode = null;
  let chunks = [], recordedLength = 0;
  let pendingMin = 1, pendingMax = -1, pendingCount = 0, samplesPerLivePeak = 1200;

  function onChunk(data) {
    chunks.push(data);
    recordedLength += data.length;
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v < pendingMin) pendingMin = v;
      if (v > pendingMax) pendingMax = v;
      if (++pendingCount >= samplesPerLivePeak) {
        R.livePeaks.push([pendingMin, pendingMax]);
        pendingMin = 1; pendingMax = -1; pendingCount = 0;
      }
    }
  }

  function createCaptureNode(useWorklet) {
    const ac = A.ac;
    if (useWorklet) {
      const node = new AudioWorkletNode(ac, 'capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
      node.port.onmessage = e => onChunk(e.data);
      node.flush = () => new Promise(resolve => {
        node.port.onmessage = e => { onChunk(e.data); resolve(); };
        node.port.postMessage('flush');
        setTimeout(resolve, 150);
      });
      node.detach = () => { node.port.onmessage = null; };
      return node;
    }
    const node = ac.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = e => onChunk(e.inputBuffer.getChannelData(0).slice(0));
    node.flush = () => Promise.resolve();
    node.detach = () => { node.onaudioprocess = null; };
    return node;
  }

  function cleanup() {
    if (captureNode) { captureNode.detach(); captureNode.disconnect(); }
    if (srcNode) srcNode.disconnect();
    if (sinkNode) sinkNode.disconnect();
    // The mic stream itself stays open (see M.get) so the next take needs no new permission.
    captureNode = srcNode = sinkNode = R.analyser = null;
  }

  // Returns 'started', 'primed' (first use: access asked, nothing recorded), 'busy' or 'error'.
  R.start = async () => {
    if (R.recording || R.starting) return 'busy';
    R.starting = true; ui.sync();
    try {
      A.ensure();
      if (!M.ready && (await M.permission()) !== 'granted') {
        await M.prime();
        VR.setStatus(`Microphone ready: ${M.label()}. Press record or R to start.`);
        return 'primed';
      }
      const stream = await M.get();
      M.renderName();
      if (!workletReady) workletReady = loadWorklet();
      const useWorklet = await workletReady;
      const ac = A.ac;
      srcNode = ac.createMediaStreamSource(stream);
      R.analyser = ac.createAnalyser();
      R.analyser.fftSize = 2048;
      captureNode = createCaptureNode(useWorklet);
      sinkNode = ac.createGain();
      sinkNode.gain.value = 0;
      srcNode.connect(R.analyser);
      srcNode.connect(captureNode);
      captureNode.connect(sinkNode).connect(ac.destination);
      chunks = []; recordedLength = 0; R.livePeaks = [];
      pendingMin = 1; pendingMax = -1; pendingCount = 0;
      samplesPerLivePeak = Math.round(ac.sampleRate * 0.025);
      R.recording = true;
      R.startedAt = performance.now();
      VR.meter.resetHold();
      return 'started';
    } catch (err) {
      cleanup();
      VR.setStatus(err && err.name === 'NotAllowedError' ? 'Microphone access was blocked. Allow it in the address bar and try again.'
        : err && err.name === 'NotFoundError' ? 'No microphone found.'
        : `Could not start recording: ${err && err.message || err}`, true);
      return 'error';
    } finally {
      R.starting = false; ui.sync();
    }
  };

  // Returns { samples, sampleRate, trimmedSec } or null if nothing was captured.
  R.stop = async () => {
    if (!R.recording) return null;
    R.recording = false;
    await captureNode.flush();
    const sampleRate = A.ac.sampleRate;
    cleanup();
    ui.sync();
    if (recordedLength === 0) {
      VR.setStatus('Nothing was captured. Check your microphone and try again.', true);
      return null;
    }
    const raw = new Float32Array(recordedLength);
    let off = 0;
    for (const c of chunks) { raw.set(c, off); off += c.length; }
    chunks = [];
    const startAt = D.findAudioStart(raw, sampleRate);
    const samples = startAt > 0 ? raw.slice(startAt) : raw;
    return { samples, sampleRate, trimmedSec: startAt / sampleRate };
  };
  R.elapsed = () => R.recording ? (performance.now() - R.startedAt) / 1000 : 0;

  // Shared "N s trimmed" phrase for status lines.
  VR.trimNote = r => r.trimmedSec >= 0.05 ? ` Trimmed ${r.trimmedSec.toFixed(1)}s of silence from the start.` : '';

  refreshDevices();
})();
