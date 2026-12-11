/* App shell: the Practice/Studio switch, the record button, keyboard shortcuts and
   the animation loop that drives the meter, clock and the active mode's drawing. */
(() => {
  const { $, store, recorder: R, audio: A } = VR;
  const modes = { practice: VR.practice, studio: VR.studio };
  const tabs = { practice: $('modePractice'), studio: $('modeStudio') };
  let current = store.get('vr.mode') === 'studio' ? 'studio' : 'practice';
  const mode = () => modes[current];

  function setMode(name, announce = true) {
    if (R.recording || R.starting || !modes[name]) return;
    if (name !== current) mode().leave();
    current = name;
    store.set('vr.mode', name);
    document.body.classList.toggle('studio', name === 'studio');
    for (const [k, b] of Object.entries(tabs)) b.setAttribute('aria-selected', String(k === name));
    for (const [k, m] of Object.entries(modes)) if (k !== name) m.view.hidden = true;
    mode().enter();
    if (announce) VR.setStatus(mode().intro());
    requestAnimationFrame(() => { mode().onResize(); sizeMeter(); });
  }

  async function toggleRecord() {
    if (R.recording) {
      const r = await R.stop();
      mode().onTake(r);
      return;
    }
    if (R.starting) return;
    if (!mode().beforeRecord()) return;
    const res = await R.start();
    if (res === 'started') mode().onRecordStart();
  }
  VR.app = { toggleRecord, setMode };

  $('recBtn').addEventListener('click', toggleRecord);
  tabs.practice.addEventListener('click', () => setMode('practice'));
  tabs.studio.addEventListener('click', () => setMode('studio'));
  VR.ui.listeners.push(() => {
    const busy = R.recording || R.starting;
    Object.values(tabs).forEach(b => { b.disabled = busy; });
  });

  // ---------- shortcuts ----------
  document.addEventListener('keydown', e => {
    if (VR.mic.dialog.open) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (mode().onKey(e)) { e.preventDefault(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      if (!e.repeat) toggleRecord();            // holding R shouldn't flip it on and off
    } else if (e.code === 'Space' || e.key === ' ') {
      e.preventDefault();                        // also stops Space "clicking" a focused button
      if (R.recording) toggleRecord();
      else mode().togglePlay();
    }
  });
  document.addEventListener('keyup', e => { if (e.code === 'Space' && !VR.mic.dialog.open) e.preventDefault(); });

  // ---------- loop ----------
  function frame() {
    const m = mode();
    VR.meter.update(R.recording ? R.analyser : (m.isPlaying() && A.outAnalyser ? A.outAnalyser : null));
    VR.ui.setClock(R.recording ? R.elapsed() : m.clockTime());
    m.frame();
    requestAnimationFrame(frame);
  }

  function sizeMeter() {
    document.documentElement.style.setProperty('--meter-w', $('meter').clientWidth + 'px');
  }
  window.addEventListener('resize', () => { sizeMeter(); mode().onResize(); });

  setMode(current, false);
  VR.setStatus(current === 'practice' ? 'Press record or hit R. The first press asks for your microphone.' : mode().intro());
  requestAnimationFrame(frame);
})();
