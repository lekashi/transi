/*
 * LectureFlow Cloud — 60-FPS Studio Audio Engine, Wake Lock, 3s IndexedDB Chunking & S-Pen Pad
 * - 56 abgerundete Balken mit adaptivem Peak-Gain & Teal/Amber-Verlauf (60 FPS)
 * - 3 Audio-Quellen: Mikrofon, System/Tab-Audio, oder Beides gemischt via Web Audio API
 * - Crash-sicherer 3-Sekunden-Puffer in IndexedDB + Screen Wake Lock für das Galaxy Tab S8
 * - Akustische Sprechpausen-Erkennung (>= 1,5 Sek.) für den Speaking Trainer
 */

import {
  startActiveRecordingSession,
  saveAudioChunk,
  updateActiveSessionNotes,
  assembleAndClearSessionChunks
} from './db.js';

/* ==================== 60-FPS 56-BAR STUDIO WAVEFORM ==================== */

export class WaveformStudio {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.barCount = 56;
    this.bars = new Float32Array(this.barCount).fill(0.06);
    this.targetBars = new Float32Array(this.barCount).fill(0.06);
    this.adaptivePeak = 0.035;
    this.analyser = null;
    this.freqData = null;
    this.timeData = null;
    this.rafId = null;
    this.state = 'idle'; // 'idle' | 'recording' | 'paused'
    this.mode = 'lecture'; // 'lecture' | 'speaking_trainer'
    this.phase = 0;
  }

  attachAnalyser(analyserNode) {
    this.analyser = analyserNode;
    if (analyserNode) {
      analyserNode.fftSize = 256;
      analyserNode.smoothingTimeConstant = 0.72;
      this.freqData = new Uint8Array(analyserNode.frequencyBinCount);
      this.timeData = new Float32Array(analyserNode.fftSize);
    } else {
      this.freqData = null;
      this.timeData = null;
    }
  }

  setMode(mode) {
    this.mode = mode;
  }

  setState(state) {
    this.state = state;
    if (!this.rafId) this.startLoop();
  }

  startLoop() {
    if (!this.canvas || !this.ctx) return;
    const tick = () => {
      this.renderFrame();
      this.rafId = requestAnimationFrame(tick);
    };
    if (!this.rafId) {
      this.rafId = requestAnimationFrame(tick);
    }
  }

  stopLoop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  renderFrame() {
    const canvas = this.canvas;
    const ctx = this.ctx;
    if (!canvas || !ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(260, Math.floor(rect.width || 800));
    const cssH = Math.max(84, Math.floor(rect.height || 112));

    if (canvas.width !== Math.floor(cssW * dpr) || canvas.height !== Math.floor(cssH * dpr)) {
      canvas.width = Math.floor(cssW * dpr);
      canvas.height = Math.floor(cssH * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    this.phase += 0.045;
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';

    if (this.state === 'recording' && this.analyser && this.freqData && this.timeData) {
      this.analyser.getByteFrequencyData(this.freqData);
      this.analyser.getFloatTimeDomainData(this.timeData);

      // RMS berechnen für adaptiven Hörsaal-Peak-Gain
      let sumSq = 0;
      for (let i = 0; i < this.timeData.length; i++) {
        sumSq += this.timeData[i] * this.timeData[i];
      }
      const rms = Math.sqrt(sumSq / this.timeData.length);
      this.adaptivePeak = Math.max(0.016, this.adaptivePeak * 0.991, rms * 2.15);
      const gainBoost = Math.min(5.2, 0.28 / this.adaptivePeak);

      const usableBins = Math.min(this.freqData.length, 76);
      for (let i = 0; i < this.barCount; i++) {
        // Symmetrisch-organische Studio-Verteilung über das Sprachspektrum
        const normPos = i / (this.barCount - 1);
        const mirrored = 1 - Math.abs(normPos * 2 - 1); // Mitte stärker betont
        const binIdx = Math.min(
          usableBins - 1,
          Math.floor((0.06 + (1 - mirrored) * 0.78) * usableBins)
        );
        const rawVal = this.freqData[binIdx] / 255;
        const boosted = Math.min(1, Math.pow(rawVal * Math.sqrt(gainBoost), 0.85));
        const jitter = 0.92 + 0.08 * Math.sin(this.phase * 1.7 + i * 0.45);
        this.targetBars[i] = Math.max(0.055, Math.min(0.98, boosted * jitter));
      }
    } else if (this.state === 'paused') {
      for (let i = 0; i < this.barCount; i++) {
        this.targetBars[i] = 0.09 + 0.025 * Math.sin(this.phase * 0.6 + i * 0.3);
      }
    } else {
      // Ruhiges Studio-Atmen im Bereitschaftszustand
      for (let i = 0; i < this.barCount; i++) {
        const centerWeight = 1 - Math.abs((i / (this.barCount - 1)) * 2 - 1);
        this.targetBars[i] =
          0.055 + centerWeight * 0.065 * (0.5 + 0.5 * Math.sin(this.phase * 0.85 + i * 0.22));
      }
    }

    // Sanfte 60-FPS-Interpolation (schneller Attack, weicher Release)
    for (let i = 0; i < this.barCount; i++) {
      const curr = this.bars[i];
      const targ = this.targetBars[i];
      const alpha = targ > curr ? 0.38 : 0.16;
      this.bars[i] = curr + (targ - curr) * alpha;
    }

    // 56 abgerundete Balken zeichnen mit Teal -> Amber Farbverlauf
    const padX = 10;
    const availW = cssW - padX * 2;
    const step = availW / this.barCount;
    const barW = Math.max(3, Math.min(9.5, step * 0.62));
    const centerY = cssH / 2;
    const maxBarH = cssH * 0.86;

    const tealHex = isDark ? '#2AA392' : '#1E6B60';
    const amberHex = isDark ? '#F59E0B' : '#D97706';
    const mutedHex = isDark ? 'rgba(166, 171, 180, 0.22)' : 'rgba(30, 107, 96, 0.22)';

    for (let i = 0; i < this.barCount; i++) {
      const val = this.bars[i];
      const h = Math.max(5, val * maxBarH);
      const x = padX + i * step + (step - barW) / 2;
      const y = centerY - h / 2;

      if (this.state === 'idle') {
        ctx.fillStyle = mutedHex;
      } else if (this.state === 'paused') {
        ctx.fillStyle = isDark ? 'rgba(245, 158, 11, 0.48)' : 'rgba(217, 119, 6, 0.45)';
      } else {
        const grad = ctx.createLinearGradient(0, y, 0, y + h);
        if (this.mode === 'speaking_trainer' || val > 0.68) {
          grad.addColorStop(0, amberHex);
          grad.addColorStop(0.55, tealHex);
          grad.addColorStop(1, amberHex);
        } else {
          grad.addColorStop(0, tealHex);
          grad.addColorStop(1, isDark ? '#1E7D70' : '#278779');
        }
        ctx.fillStyle = grad;
      }

      drawRoundedBar(ctx, x, y, barW, h, barW / 2);
    }

    ctx.restore();
  }
}

function drawRoundedBar(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, radius);
  } else {
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }
  ctx.fill();
}

/* ==================== LECTURE RECORDER ENGINE (3S CHUNKS + WAKE LOCK) ==================== */

export class LectureRecorderEngine {
  constructor({ waveform, onTick, onChunkSaved, onLiveTranscript, onStateChange }) {
    this.waveform = waveform;
    this.onTick = onTick;
    this.onChunkSaved = onChunkSaved;
    this.onLiveTranscript = onLiveTranscript;
    this.onStateChange = onStateChange;

    this.state = 'idle'; // 'idle' | 'recording' | 'paused'
    this.sessionId = null;
    this.chunkIndex = 0;
    this.mimeType = 'audio/webm';
    this.mediaRecorder = null;
    this.audioCtx = null;
    this.streamsToStop = [];
    this.wakeLock = null;

    this.startedAtMs = 0;
    this.accumulatedSec = 0;
    this.lastResumeMs = 0;
    this.timerInterval = null;

    this.speechRec = null;
    this.liveTranscribeEnabled = true;
    this.finalLiveText = '';
    this.interimLiveText = '';

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.state === 'recording') {
        this.acquireWakeLock();
      }
    });
  }

  pickSupportedMimeType() {
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus'
    ];
    for (const c of candidates) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(c)) return c;
    }
    return '';
  }

  async start({
    title,
    mode = 'lecture',
    moduleId = '',
    moduleName = '',
    audioSource = 'mic',
    voiceFilter = 'smart',
    liveTranscribe = true
  }) {
    if (this.state !== 'idle') return;

    this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    const dest = this.audioCtx.createMediaStreamDestination();
    const analyser = this.audioCtx.createAnalyser();
    const masterGain = this.audioCtx.createGain();
    masterGain.gain.value = 1.0;

    this.streamsToStop = [];

    // 1. Mikrofon-Stream (Hörsaal / Sprache)
    if (audioSource === 'mic' || audioSource === 'both') {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: mode === 'lecture',
          autoGainControl: true
        },
        video: false
      });
      this.streamsToStop.push(micStream);
      const micNode = this.audioCtx.createMediaStreamSource(micStream);
      micNode.connect(masterGain);
    }

    // 2. System-/Tab-Audio (Online-Vorlesung am PC / Tablet)
    if (audioSource === 'system' || audioSource === 'both') {
      if (!navigator.mediaDevices.getDisplayMedia) {
        this.cleanupStreams();
        throw new Error('System-/Tab-Audio wird von diesem Browser nicht unterstützt. Bitte wähle „Nur Mikrofon“.');
      }
      const sysStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true
      });
      // Video-Spur sofort beenden — wir benötigen nur den System-Audio-Stream
      sysStream.getVideoTracks().forEach((t) => t.stop());
      if (sysStream.getAudioTracks().length === 0) {
        sysStream.getTracks().forEach((t) => t.stop());
        this.cleanupStreams();
        throw new Error('Keine System-Audiospur freigegeben. Bitte aktiviere im Teilen-Dialog „Tab-/System-Audio teilen“.');
      }
      this.streamsToStop.push(sysStream);
      const sysNode = this.audioCtx.createMediaStreamSource(sysStream);
      sysNode.connect(masterGain);
    }

    masterGain.connect(analyser);
    masterGain.connect(dest);

    this.mimeType = this.pickSupportedMimeType() || 'audio/webm';
    const recOptions = {
      audioBitsPerSecond: 48000 // Klarer Sprach-Opus-Stream (~21 MB / 60 Min. Vorlesung)
    };
    if (this.mimeType) recOptions.mimeType = this.mimeType;

    this.sessionId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    this.chunkIndex = 0;
    this.finalLiveText = '';
    this.interimLiveText = '';
    this.liveTranscribeEnabled = liveTranscribe;

    await startActiveRecordingSession(this.sessionId, {
      title,
      mode,
      moduleId,
      moduleName,
      audioSource,
      voiceFilter,
      mimeType: this.mimeType,
      startedAt: Date.now()
    });

    this.mediaRecorder = new MediaRecorder(dest.stream, recOptions);
    this.mimeType = this.mediaRecorder.mimeType || this.mimeType;

    this.mediaRecorder.ondataavailable = async (ev) => {
      if (ev.data && ev.data.size > 0 && this.sessionId) {
        const idx = this.chunkIndex++;
        try {
          await saveAudioChunk(this.sessionId, idx, ev.data, this.mimeType, {
            durationSec: this.getElapsedSeconds(),
            livePreviewText: this.finalLiveText
          });
          if (this.onChunkSaved) {
            this.onChunkSaved({ chunkCount: idx + 1, bytes: ev.data.size });
          }
        } catch (err) {
          console.error('[IndexedDB 3s Chunk Error]', err);
        }
      }
    };

    // Alle 3.000 ms (3 Sek.) sicheren Audio-Chunk in IndexedDB schreiben!
    this.mediaRecorder.start(3000);

    this.startedAtMs = Date.now();
    this.accumulatedSec = 0;
    this.lastResumeMs = Date.now();
    this.state = 'recording';

    if (this.waveform) {
      this.waveform.setMode(mode);
      this.waveform.attachAnalyser(analyser);
      this.waveform.setState('recording');
    }

    await this.acquireWakeLock();
    if (liveTranscribe) this.startLiveSpeechPreview();

    this.timerInterval = setInterval(() => {
      if (this.onTick) this.onTick(this.getElapsedSeconds());
    }, 200);

    if (this.onStateChange) this.onStateChange('recording', { wakeLock: Boolean(this.wakeLock) });
  }

  getElapsedSeconds() {
    if (this.state === 'recording') {
      return this.accumulatedSec + (Date.now() - this.lastResumeMs) / 1000;
    }
    return this.accumulatedSec;
  }

  togglePause() {
    if (!this.mediaRecorder) return this.state;
    if (this.state === 'recording') {
      this.mediaRecorder.pause();
      this.accumulatedSec += (Date.now() - this.lastResumeMs) / 1000;
      this.state = 'paused';
      if (this.waveform) this.waveform.setState('paused');
      this.stopLiveSpeechPreview();
    } else if (this.state === 'paused') {
      this.mediaRecorder.resume();
      this.lastResumeMs = Date.now();
      this.state = 'recording';
      if (this.waveform) this.waveform.setState('recording');
      if (this.liveTranscribeEnabled) this.startLiveSpeechPreview();
    }
    if (this.onStateChange) this.onStateChange(this.state, { wakeLock: Boolean(this.wakeLock) });
    return this.state;
  }

  setLiveTranscribe(enabled) {
    this.liveTranscribeEnabled = enabled;
    if (enabled && this.state === 'recording') {
      this.startLiveSpeechPreview();
    } else {
      this.stopLiveSpeechPreview();
    }
  }

  async saveLiveNotesToBuffer(liveNotes, sketchDataUrl) {
    if (!this.sessionId) return;
    await updateActiveSessionNotes(this.sessionId, {
      liveNotes,
      sketchDataUrl,
      durationSec: this.getElapsedSeconds()
    });
  }

  async stop() {
    if (this.state === 'idle' || !this.mediaRecorder) return null;

    const totalSec = this.getElapsedSeconds();
    const activeSessionId = this.sessionId;
    const activeMime = this.mimeType;

    clearInterval(this.timerInterval);
    this.timerInterval = null;
    this.stopLiveSpeechPreview();

    await new Promise((resolve) => {
      this.mediaRecorder.onstop = () => resolve();
      try {
        if (this.mediaRecorder.state !== 'inactive') {
          this.mediaRecorder.requestData();
          this.mediaRecorder.stop();
        } else {
          resolve();
        }
      } catch (_) {
        resolve();
      }
    });

    // Kurz warten, damit der finale ondataavailable-Chunk in IndexedDB geschrieben ist
    await new Promise((r) => setTimeout(r, 180));

    const { blob, mimeType, chunkCount } = await assembleAndClearSessionChunks(
      activeSessionId,
      activeMime
    );

    this.cleanupStreams();
    await this.releaseWakeLock();

    this.state = 'idle';
    this.sessionId = null;
    this.mediaRecorder = null;

    if (this.waveform) {
      this.waveform.attachAnalyser(null);
      this.waveform.setState('idle');
    }
    if (this.onStateChange) this.onStateChange('idle', { wakeLock: false });

    return {
      blob,
      mimeType,
      durationSec: Math.max(1, Number(totalSec.toFixed(1))),
      chunkCount,
      livePreviewText: (this.finalLiveText + ' ' + this.interimLiveText).trim()
    };
  }

  cleanupStreams() {
    for (const s of this.streamsToStop) {
      try {
        s.getTracks().forEach((t) => t.stop());
      } catch (_) {}
    }
    this.streamsToStop = [];
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }

  async acquireWakeLock() {
    if (!('wakeLock' in navigator)) return false;
    try {
      if (this.wakeLock) return true;
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async releaseWakeLock() {
    if (this.wakeLock) {
      try {
        await this.wakeLock.release();
      } catch (_) {}
      this.wakeLock = null;
    }
  }

  startLiveSpeechPreview() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec || this.speechRec) return;

    try {
      const rec = new SpeechRec();
      rec.lang = 'de-DE';
      rec.continuous = true;
      rec.interimResults = true;

      rec.onresult = (event) => {
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const transcript = event.results[i][0].transcript;
          if (event.results[i].isFinal) {
            this.finalLiveText += (this.finalLiveText ? ' ' : '') + transcript.trim();
          } else {
            interim += transcript;
          }
        }
        this.interimLiveText = interim;
        if (this.onLiveTranscript) {
          this.onLiveTranscript(this.finalLiveText, this.interimLiveText);
        }
      };

      rec.onerror = () => {};
      rec.onend = () => {
        this.speechRec = null;
        if (this.state === 'recording' && this.liveTranscribeEnabled && navigator.onLine) {
          setTimeout(() => {
            if (this.state === 'recording' && this.liveTranscribeEnabled) {
              this.startLiveSpeechPreview();
            }
          }, 350);
        }
      };

      rec.start();
      this.speechRec = rec;
    } catch (_) {}
  }

  stopLiveSpeechPreview() {
    if (this.speechRec) {
      try {
        this.speechRec.onend = null;
        this.speechRec.stop();
      } catch (_) {}
      this.speechRec = null;
    }
  }
}

/* ==================== AKUSTISCHE SPRECHPAUSEN-MESSUNG (>= 1,5 SEK.) ==================== */

export async function analyzeAcousticPausesAndDuration(audioBlob, minPauseSec = 1.5) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx || !audioBlob) return { durationSec: 0, pauses: [] };

  const ctx = new AudioCtx();
  try {
    const arrayBuf = await audioBlob.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(arrayBuf);
    const durationSec = audioBuf.duration;
    const channel = audioBuf.getChannelData(0);
    const sampleRate = audioBuf.sampleRate;

    const winSamples = Math.max(1, Math.floor(sampleRate * 0.05)); // 50ms Fenster
    const rmsList = [];
    for (let offset = 0; offset < channel.length; offset += winSamples) {
      const end = Math.min(channel.length, offset + winSamples);
      let sum = 0;
      for (let i = offset; i < end; i++) sum += channel[i] * channel[i];
      rmsList.push(Math.sqrt(sum / (end - offset)));
    }

    // Adaptiver Stille-Schwellenwert anhand der Lautstärke-Verteilung
    const sorted = [...rmsList].sort((a, b) => a - b);
    const p75 = sorted[Math.floor(sorted.length * 0.75)] || 0.02;
    const silenceThreshold = Math.max(0.0045, Math.min(0.025, p75 * 0.22));

    const pauses = [];
    let silentStartWin = -1;
    let hasSpokenYet = false;

    for (let w = 0; w < rmsList.length; w++) {
      const isSilent = rmsList[w] < silenceThreshold;
      if (!isSilent) {
        if (hasSpokenYet && silentStartWin >= 0) {
          const pauseDur = (w - silentStartWin) * 0.05;
          if (pauseDur >= minPauseSec) {
            pauses.push({
              start_sec: Number((silentStartWin * 0.05).toFixed(1)),
              duration_sec: Number(pauseDur.toFixed(1)),
              context: 'Akustisch gemessene Sprechpause'
            });
          }
        }
        hasSpokenYet = true;
        silentStartWin = -1;
      } else if (hasSpokenYet && silentStartWin < 0) {
        silentStartWin = w;
      }
    }

    return {
      durationSec: Number(durationSec.toFixed(1)),
      pauses
    };
  } catch (_) {
    return { durationSec: 0, pauses: [] };
  } finally {
    ctx.close().catch(() => {});
  }
}

/* ==================== S-PEN FREIHAND-SKIZZENBLOCK (GALAXY TAB S8) ==================== */

export class SPenSketchPad {
  constructor(canvas, onChange = null) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.onChange = onChange;
    this.drawing = false;
    this.color = '#1E6B60';
    this.eraser = false;
    this.penOnly = false;
    this.lastPt = null;
    this.hasContent = false;

    if (this.canvas) this.initEvents();
  }

  initEvents() {
    this.resizeIfNeeded();
    window.addEventListener('resize', () => this.resizeIfNeeded());

    this.canvas.addEventListener('pointerdown', (e) => {
      if (this.penOnly && e.pointerType === 'touch') return;
      e.preventDefault();
      this.canvas.setPointerCapture(e.pointerId);
      this.drawing = true;
      this.lastPt = this.getPos(e);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.drawing) return;
      if (this.penOnly && e.pointerType === 'touch') return;
      e.preventDefault();

      const pt = this.getPos(e);
      const pressure = e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.55;
      const ctx = this.ctx;

      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      if (this.eraser) {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.lineWidth = 18;
      } else {
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = this.color;
        ctx.lineWidth = Math.max(1.4, pressure * 4.4);
      }

      ctx.beginPath();
      ctx.moveTo(this.lastPt.x, this.lastPt.y);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
      ctx.restore();

      this.lastPt = pt;
      this.hasContent = true;
    });

    const endStroke = (e) => {
      if (!this.drawing) return;
      this.drawing = false;
      this.lastPt = null;
      try {
        this.canvas.releasePointerCapture(e.pointerId);
      } catch (_) {}
      if (this.onChange) this.onChange(this.toDataURL());
    };

    this.canvas.addEventListener('pointerup', endStroke);
    this.canvas.addEventListener('pointercancel', endStroke);
  }

  resizeIfNeeded() {
    if (!this.canvas || !this.ctx) return;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(300, Math.floor(rect.width || 600));
    const h = Math.max(170, Math.floor(rect.height || 200));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (this.canvas.width === w * dpr && this.canvas.height === h * dpr) return;

    const prev = this.hasContent ? this.canvas.toDataURL('image/png') : null;
    this.canvas.width = w * dpr;
    this.canvas.height = h * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (prev) this.loadDataURL(prev);
  }

  getPos(e) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top
    };
  }

  setColor(color) {
    this.color = color;
    this.eraser = false;
  }

  setEraser(active) {
    this.eraser = active;
  }

  setPenOnly(penOnly) {
    this.penOnly = Boolean(penOnly);
  }

  clear() {
    if (!this.ctx || !this.canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.ctx.clearRect(0, 0, this.canvas.width / dpr, this.canvas.height / dpr);
    this.hasContent = false;
    if (this.onChange) this.onChange('');
  }

  toDataURL() {
    if (!this.canvas || !this.hasContent) return '';
    return this.canvas.toDataURL('image/png');
  }

  loadDataURL(dataUrl) {
    if (!dataUrl || !this.ctx || !this.canvas) {
      this.clear();
      return;
    }
    const img = new Image();
    img.onload = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.ctx.clearRect(0, 0, this.canvas.width / dpr, this.canvas.height / dpr);
      this.ctx.drawImage(img, 0, 0, this.canvas.width / dpr, this.canvas.height / dpr);
      this.hasContent = true;
    };
    img.src = dataUrl;
  }
}
