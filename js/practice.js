/* Practice mode: one take at a time. Each new recording replaces the last one,
   plays back straight away, and can be downloaded as a WAV. */
(() => {
  const { $, util: U, audio: A, dsp: D, draw: W } = VR;
  const view = $('practiceView');
  const waveBox = $('waveBox'), canvas = $('wave'), waveEmpty = $('waveEmpty'), waveNote = $('waveNote');
  const playBtn = $('playBtn'), stopBtn = $('stopBtn'), toStartBtn = $('toStartBtn');
  const playIcon = $('playIcon'), tTime = $('tTime'), sendBtn = $('sendBtn'), sendLabel = $('sendLabel');

  const audio = new Audio();
  audio.preload = 'auto';
  let routed = false;
  // Route the <audio> element through the shared output so the meter sees playback.
  function route() {
    if (routed) return;
    A.ensure();
    A.ac.createMediaElementSource(audio).connect(A.out);
    routed = true;
  }

  let take = { samples: null, sampleRate: 0, blob: null, url: null, peaks: null, number: 0, sent: false };

  function showStats() {
    const { samples, sampleRate, blob } = take;
    let peak = 0, sumSq = 0, clipped = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
      if (a >= 0.999) clipped++;
      sumSq += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sumSq / samples.length);
    $('sDur').textContent = U.fmtTime(samples.length / sampleRate);
    $('sSize').textContent = U.fmtBytes(blob.size);
    $('sFmt').textContent = `${(sampleRate / 1000).toFixed(1)}k · 16-bit`;
    $('sPeak').textContent = `${U.fmtDb(U.toDb(peak))} dB`;
    $('sRms').textContent = `${U.fmtDb(U.toDb(rms))} dB`;
    const clipEl = $('sClip');
    clipEl.textContent = clipped.toLocaleString();
    clipEl.classList.toggle('clip', clipped > 0);
  }

  function drawLive() {
    const n = W.buckets(canvas);
    const recent = VR.recorder.livePeaks.slice(-n);
    const padded = recent.length < n ? new Array(n - recent.length).fill([0, 0]).concat(recent) : recent;
    W.bars(canvas, padded, { played: 1 });
  }

  function drawTake() {
    if (!take.samples) {
      W.bars(canvas, null, { midline: false });
      waveEmpty.style.display = '';
      waveNote.textContent = '';
      return;
    }
    waveEmpty.style.display = 'none';
    const n = W.buckets(canvas);
    if (!take.peaks || take.peaks.length !== n) take.peaks = D.computePeaks(take.samples, n);
    const dur = take.samples.length / take.sampleRate;
    const frac = dur ? Math.min(1, audio.currentTime / dur) : 0;
    W.bars(canvas, take.peaks, { played: frac, playhead: audio.currentTime > 0 ? frac : null });
  }

  function updateTransport() {
    const has = !!take.samples && !VR.recorder.recording;
    playBtn.disabled = stopBtn.disabled = toStartBtn.disabled = !has;
    exportCtl.setDisabled(!has);
    sendBtn.disabled = !has || take.sent;
    sendLabel.textContent = take.sent ? 'IN STUDIO' : 'TO STUDIO';
    sendBtn.title = take.sent ? 'This take is already on the Studio timeline' : 'Add this take to the end of the Studio timeline';
    playIcon.innerHTML = audio.paused ? '<path d="M4 2v12l10-6z"/>' : '<path d="M3 2h4v12H3zM9 2h4v12H9z"/>';
  }

  function togglePlay() {
    if (!take.samples || VR.recorder.recording) return;
    route();
    A.ensure();
    if (audio.paused) {
      if (audio.ended || audio.currentTime >= audio.duration - 0.01) audio.currentTime = 0;
      audio.play();
    } else audio.pause();
  }

  audio.addEventListener('play', updateTransport);
  audio.addEventListener('pause', updateTransport);
  audio.addEventListener('ended', updateTransport);
  playBtn.addEventListener('click', togglePlay);
  stopBtn.addEventListener('click', () => { audio.pause(); audio.currentTime = 0; });
  toStartBtn.addEventListener('click', () => { audio.currentTime = 0; });
  const exportCtl = VR.exportControl($('practiceExport'), () => take.samples && ({
    samples: take.samples, sampleRate: take.sampleRate,
    base: `take-${String(take.number).padStart(2, '0')}`, what: `take ${take.number}`,
  }));
  sendBtn.addEventListener('click', () => {
    if (!take.samples || take.sent) return;
    const c = VR.studio.appendTake(take.samples, take.sampleRate);
    take.sent = true;
    updateTransport();
    VR.setStatus(`Sent practice take ${take.number} to the Studio as “${c.name}”, at ${U.fmtTime(c.start)} on the timeline.`);
  });
  waveBox.addEventListener('click', e => {
    if (!take.samples || VR.recorder.recording) return;
    const r = waveBox.getBoundingClientRect();
    audio.currentTime = ((e.clientX - r.left) / r.width) * (take.samples.length / take.sampleRate);
  });

  VR.practice = {
    view,
    intro() {
      return take.samples
        ? `Practice: take ${take.number} is loaded. Recording again replaces it.`
        : 'Press record or hit R. The first press asks for your microphone.';
    },
    enter() { view.hidden = false; VR.ui.setIdleLabel('RECORD'); take.peaks = null; updateTransport(); },
    leave() { audio.pause(); view.hidden = true; },
    beforeRecord() { return true; },
    onRecordStart() {
      if (!audio.paused) audio.pause();
      waveEmpty.style.display = 'none';
      waveBox.classList.remove('seekable');
      waveNote.textContent = 'LIVE';
      VR.setStatus(`Recording take ${VR.takes.count + 1}… press R or Space to stop.`);
      updateTransport();
    },
    onTake(r) {
      if (!r) { drawTake(); updateTransport(); return; }
      const number = VR.takes.next();
      if (take.url) URL.revokeObjectURL(take.url);   // overwrite the previous take
      const blob = D.encodeWav(r.samples, r.sampleRate);
      take = { samples: r.samples, sampleRate: r.sampleRate, blob, url: URL.createObjectURL(blob), peaks: null, number, sent: false };
      audio.src = take.url;
      audio.load();
      showStats();
      waveNote.textContent = 'CLICK TO SEEK';
      waveBox.classList.add('seekable');
      drawTake();
      updateTransport();
      VR.setStatus(`Take ${number} saved (${U.fmtTime(r.samples.length / r.sampleRate)}).${VR.trimNote(r)} Recording again replaces it.`);
      route();
      audio.currentTime = 0;
      audio.play().catch(() => {});
    },
    togglePlay,
    isPlaying: () => !audio.paused,
    clockTime: () => audio.currentTime,
    frame() {
      if (VR.recorder.recording) drawLive();
      else if (take.samples) {
        tTime.textContent = `${U.fmtTime(audio.currentTime)} / ${U.fmtTime(take.samples.length / take.sampleRate)}`;
        drawTake();
      }
    },
    onKey() { return false; },
    onResize() { take.peaks = null; },
  };
})();
