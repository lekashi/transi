/*
 * LectureFlow Cloud — Zentraler SPA-Controller (Vanilla ES Module, kein Build-Step)
 * Verbindet IndexedDB-Offline-Puffer, Google Drive Sync, Gemini File API,
 * 60-FPS-Waveform, S-Pen-Notizen, .ics-Stundenplan, Master-Skripte,
 * Klausur-Trainer (inkl. Samsung Notes Lösungs-Korrektur) und KaTeX-Formelsammlung.
 */

import {
  openDB,
  getConfig,
  saveConfig,
  ensureStarterModules,
  getAllModules,
  getModule,
  putModule,
  deleteModule,
  getAllRecordings,
  getRecording,
  putRecording,
  deleteRecording,
  putFile,
  getFile,
  recoverInterruptedSessions,
  getAllScheduleEvents,
  replaceScheduleEvents,
  exportLocalBackupJson,
  importLocalBackupJson
} from './db.js';

import {
  onDriveStatusChange,
  isDriveConnected,
  restoreCachedDriveSession,
  connectGoogleDrive,
  disconnectGoogleDrive,
  syncWithGoogleDrive,
  scheduleBackgroundSync,
  refreshStatusBadge,
  ensureLocalFileBlob
} from './drive.js';

import {
  analyzeLectureRecording,
  analyzeSpeakingRecording,
  generatePreLectureBriefing,
  generateQuizForRecording,
  evaluateQuizAnswers,
  askContextChat,
  generateExamTasks,
  gradeHandwrittenSolution,
  extractModuleFormulas
} from './gemini.js';

import {
  WaveformStudio,
  LectureRecorderEngine,
  analyzeAcousticPausesAndDuration,
  SPenSketchPad
} from './audio.js';

import { parseIcsCalendar, relinkScheduleToModules } from './ics.js';

import {
  escapeHtml,
  renderLatexToHtml,
  renderRichMarkdown,
  countPdfPages,
  renderWpmGaugeSvg,
  render12WeekHeatmapHtml,
  formatDuration,
  formatClockTimer,
  formatBytes
} from './render.js';

/* ==================== GLOBAL APP STATE ==================== */

const state = {
  config: null,
  modules: [],
  recordings: [],
  schedule: [],

  currentView: 'home',
  previousView: 'home',
  homeFilter: 'all',
  notetakerMode: 'lecture',

  activeModuleId: null,
  activeRecordingId: null,
  selectedExamModuleId: null,
  selectedFormulaModuleId: null,
  pendingScriptUploadModuleId: null,
  audioImportTargetModuleId: null,

  currentAudioObjectUrl: null,
  pendingSolutionFile: null
};

let waveform = null;
let recorder = null;
let sketchPad = null;
let notesAutosaveTimer = null;

const $ = (id) => document.getElementById(id);

/* ==================== BOOTSTRAP ==================== */

async function initApp() {
  // PDF.js Worker konfigurieren (falls über CDN geladen)
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  await openDB();
  state.config = await getConfig();
  applyTheme(state.config.theme || 'light');

  await ensureStarterModules();

  // Crash-Recovery: Prüfen, ob im Hörsaal 3-Sekunden-Audio-Chunks unvollendet blieben
  const recovered = await recoverInterruptedSessions();
  if (recovered.length > 0) {
    showToast(`${recovered.length} unterbrochene Aufnahme(n) aus dem Offline-Puffer wiederhergestellt!`);
  }

  await reloadDataFromDB();

  // Waveform, Recorder & S-Pen Skizzenblock initialisieren
  waveform = new WaveformStudio($('waveformCanvas'));
  waveform.startLoop();

  sketchPad = new SPenSketchPad($('spenCanvas'), () => {
    queueLiveNotesAutosave();
  });

  recorder = new LectureRecorderEngine({
    waveform,
    onTick: (sec) => {
      $('ntTimer').textContent = formatClockTimer(sec);
    },
    onChunkSaved: ({ chunkCount }) => {
      const badge = $('ntChunkBufferBadge');
      badge.classList.remove('hidden');
      badge.textContent = `💾 ${chunkCount} Chunks lokal gepuffert`;
    },
    onLiveTranscript: (finalTxt, interimTxt) => {
      const box = $('ntLiveTranscriptBox');
      if (!finalTxt && !interimTxt) return;
      box.innerHTML = `
        <p>${escapeHtml(finalTxt)} <span class="text-muted">${escapeHtml(interimTxt)}</span></p>
      `;
      box.scrollTop = box.scrollHeight;
    },
    onStateChange: (recState, info) => {
      updateRecorderStageUi(recState, info);
    }
  });

  // Google Drive Status-Listener für die Sidebar unten links
  onDriveStatusChange(updateSyncStatusUi);
  const hadToken = restoreCachedDriveSession();
  await refreshStatusBadge();

  bindUiEvents();
  renderAll();

  // Offline/Online Netzwerkwechsel überwachen -> automatischer Drive-Sync sobald WLAN wieder steht!
  window.addEventListener('online', () => {
    showToast('Internetverbindung wiederhergestellt — prüfe Google Drive Sync…');
    refreshStatusBadge();
    if (isDriveConnected()) {
      syncWithGoogleDrive().then(() => reloadAndRender()).catch(() => {});
    }
  });
  window.addEventListener('offline', () => {
    showToast('Offline-Modus aktiv — alle Aufnahmen & Notizen werden lokal in IndexedDB gepuffert.');
    refreshStatusBadge();
  });

  if (hadToken && navigator.onLine) {
    syncWithGoogleDrive().then(() => reloadAndRender()).catch(() => {});
  }

  // Service Worker für GitHub Pages & Samsung Galaxy Tab S8 Offline-Start registrieren
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }
}

async function reloadDataFromDB() {
  const [cfg, mods, recs, sched] = await Promise.all([
    getConfig(),
    getAllModules(),
    getAllRecordings(),
    getAllScheduleEvents()
  ]);
  state.config = cfg;
  state.modules = mods;
  state.recordings = recs;
  state.schedule = sched;

  if (!state.selectedExamModuleId && mods[0]) state.selectedExamModuleId = mods[0].id;
  if (!state.selectedFormulaModuleId && mods[0]) state.selectedFormulaModuleId = mods[0].id;
}

async function reloadAndRender() {
  await reloadDataFromDB();
  applyTheme(state.config.theme || 'light');
  renderAll();
}

/* ==================== NAVIGATION & THEME ==================== */

function switchView(viewName) {
  if (state.currentView !== 'recording-detail') {
    state.previousView = state.currentView;
  }
  state.currentView = viewName;

  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  const target = $(`view-${viewName}`);
  if (target) target.classList.add('active');

  const navHighlight =
    viewName === 'module-detail' || viewName === 'recording-detail' ? 'modules' : viewName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === navHighlight);
  });

  closeMobileSidebar();
  $('mainCanvas').scrollTop = 0;

  if (viewName === 'notetaker') {
    setTimeout(() => sketchPad?.resizeIfNeeded(), 60);
  } else if (viewName === 'exams') {
    renderExamsView();
  } else if (viewName === 'formulas') {
    renderFormulasView();
  } else if (viewName === 'insights') {
    renderInsightsView();
  } else if (viewName === 'settings') {
    renderSettingsView();
  } else if (viewName === 'modules') {
    renderModulesGrid();
  } else if (viewName === 'home') {
    renderHomeView();
  }
}

function applyTheme(theme) {
  const clean = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', clean);
  $('iconSun')?.classList.toggle('hidden', clean !== 'dark');
  $('iconMoon')?.classList.toggle('hidden', clean === 'dark');
  if ($('chkDarkMode')) $('chkDarkMode').checked = clean === 'dark';
}

function openMobileSidebar() {
  $('appSidebar').classList.add('open');
  $('sidebarBackdrop').classList.remove('hidden');
}

function closeMobileSidebar() {
  $('appSidebar').classList.remove('open');
  $('sidebarBackdrop').classList.add('hidden');
}

function updateSyncStatusUi({ state: st, label, detail }) {
  const dot = $('syncStatusDot');
  dot.className = 'status-dot';
  if (st === 'connected') dot.classList.add('connected');
  else if (st === 'syncing') dot.classList.add('syncing');
  else if (st === 'error') dot.classList.add('error');

  const hasGemini = Boolean(state.config?.geminiApiKey);
  const subText = detail
    ? `${detail}${hasGemini ? ' · Gemini bereit' : ''}`
    : hasGemini
    ? 'Gemini API bereit'
    : 'API-Key fehlt';

  $('syncStatusMain').textContent = label;
  $('syncStatusSub').textContent = subText;
  $('mobileSyncPill').textContent = st === 'connected' ? 'Drive aktiv' : 'Offline-Puffer';

  if ($('settingsDriveBadge')) {
    $('settingsDriveBadge').textContent = isDriveConnected()
      ? 'Google Drive verbunden'
      : 'Lokaler Offline-Puffer';
  }
  $('btnDisconnectDrive')?.classList.toggle('hidden', !isDriveConnected());
}

/* ==================== GLOBAL RENDER ORCHESTRATION ==================== */

function renderAll() {
  $('navModuleCount').textContent = String(state.modules.length);
  populateModuleSelects();
  renderHomeView();
  renderModulesGrid();
  renderSettingsView();
  updateNotetakerHints();

  if (state.currentView === 'module-detail' && state.activeModuleId) {
    renderModuleDetailView(state.activeModuleId);
  }
  if (state.currentView === 'recording-detail' && state.activeRecordingId) {
    renderRecordingDetailView(state.activeRecordingId);
  }
  if (state.currentView === 'exams') renderExamsView();
  if (state.currentView === 'formulas') renderFormulasView();
  if (state.currentView === 'insights') renderInsightsView();

  refreshStatusBadge();
}

function populateModuleSelects() {
  const selects = [$('ntModule'), $('homeBriefingModuleSelect')];
  for (const sel of selects) {
    if (!sel) continue;
    const prev = sel.value;
    sel.innerHTML = state.modules
      .map(
        (m) =>
          `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)} (S. ${m.currentPage || 0}/${m.totalPages || '?'})</option>`
      )
      .join('');
    if (prev && state.modules.some((m) => m.id === prev)) {
      sel.value = prev;
    }
  }
}

/* ==================== 1. STARTSEITE (VOR-/NACHARBEITUNG, KPI, FEED) ==================== */

function renderHomeView() {
  const now = new Date();
  $('homeDateEyebrow').textContent = `Hörsaal-Studio · ${now.toLocaleDateString('de-DE', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  })}`;

  $('homeApiBanner').classList.toggle('hidden', Boolean(state.config?.geminiApiKey));

  renderUpcomingAndBriefingCard();
  renderHomeReviewCard();
  renderHomeKpis();
  renderHomeRecordingsFeed();
}

function getNextUpcomingEvents() {
  const nowMs = Date.now() - 30 * 60 * 1000;
  const horizonMs = Date.now() + 7 * 86400 * 1000;
  return state.schedule.filter((ev) => {
    const t = new Date(ev.startIso).getTime();
    return t >= nowMs && t <= horizonMs;
  });
}

function renderUpcomingAndBriefingCard() {
  const upcoming = getNextUpcomingEvents();
  const schedBox = $('homeUpcomingScheduleBox');
  const briefingSelect = $('homeBriefingModuleSelect');

  if (upcoming.length > 0) {
    const nextEv = upcoming[0];
    const linkedMod = state.modules.find((m) => m.id === nextEv.moduleId);
    if (linkedMod && !briefingSelect.dataset.userChanged) {
      briefingSelect.value = linkedMod.id;
    }
    const startDt = new Date(nextEv.startIso);
    const dayTag = isSameDay(startDt, new Date())
      ? 'Heute'
      : isTomorrow(startDt)
      ? 'Morgen'
      : startDt.toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });

    schedBox.innerHTML = `
      <div><strong>${escapeHtml(dayTag)}, ${startDt.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })} Uhr:</strong> ${escapeHtml(nextEv.summary)}</div>
      <div class="text-muted">${nextEv.location ? `Raum: ${escapeHtml(nextEv.location)} · ` : ''}${
      linkedMod
        ? `Verknüpft mit <strong>${escapeHtml(linkedMod.name)}</strong> (Status Quo: S. ${linkedMod.currentPage || 0} von ${linkedMod.totalPages || '?'})`
        : 'Modul rechts oben auswählen'
    }</div>
    `;
  } else {
    const activeMod = state.modules.find((m) => m.id === briefingSelect.value) || state.modules[0];
    schedBox.innerHTML = activeMod
      ? `<div><strong>Modul: ${escapeHtml(activeMod.name)}</strong> · Aktueller Stand: <strong>Seite ${activeMod.currentPage || 0} von ${activeMod.totalPages || '?'}</strong></div>
         <div class="text-muted">${
           activeMod.scriptFileName
             ? `Hinterlegtes Skript: ${escapeHtml(activeMod.scriptFileName)}`
             : 'Tipp: Lade im Modul-Ordner dein Vorlesungsskript (.pdf) hoch & importiere optional deine .ics-Datei.'
         }</div>`
      : '<div class="text-muted">Lege zuerst ein Studienmodul an.</div>';
  }

  const chosenMod = state.modules.find((m) => m.id === briefingSelect.value) || state.modules[0];
  const out = $('homeBriefingOutput');
  if (chosenMod?.briefing) {
    const b = chosenMod.briefing;
    out.innerHTML = `
      <div class="mt-8">
        <span class="script-ref-pill">${escapeHtml(b.page_range_label || '')}</span>
        <strong style="margin-left:6px;">${escapeHtml(b.title || '')}</strong>
      </div>
      <div class="rich-content mt-8">${renderRichMarkdown(b.summary_markdown || '')}</div>
      ${
        b.guiding_questions?.length
          ? `<div class="briefing-questions">
               <strong>Leitfragen für den Hörsaal:</strong>
               <ul>${b.guiding_questions.map((q) => `<li>${renderRichMarkdown(q)}</li>`).join('')}</ul>
             </div>`
          : ''
      }
    `;
  } else {
    out.innerHTML = `<p class="text-muted">Klicke unten auf „2-Min-Briefing“, damit Gemini ab deinem aktuellen Status Quo die nächsten 10–15 Seiten im Skript vorab zusammenfasst.</p>`;
  }
}

function renderHomeReviewCard() {
  const box = $('homeReviewBox');
  const latestLecture = state.recordings.find(
    (r) => r.mode === 'lecture' && r.transcriptStatus === 'done'
  );

  if (!latestLecture) {
    box.innerHTML = `
      <p class="text-muted">Nach deiner ersten ausgewerteten Vorlesung generiert Gemini hier automatisch <strong>3 Verständnis- &amp; Rechenfragen</strong> zur aktiven Nacharbeitung.</p>
    `;
    return;
  }

  const quizCount = latestLecture.quiz?.length || 0;
  const lastScore = latestLecture.quizEvaluation?.overall_score_pct;

  box.innerHTML = `
    <div>
      <strong>${escapeHtml(latestLecture.title)}</strong>
      <div class="text-muted">${escapeHtml(latestLecture.moduleName || '')} · ${escapeHtml(latestLecture.date || '')}</div>
      ${
        latestLecture.scriptMatch?.badge_text
          ? `<div class="mt-8"><span class="script-ref-pill">${escapeHtml(latestLecture.scriptMatch.badge_text)}</span></div>`
          : ''
      }
      <p class="mt-12 text-muted">
        ${
          typeof lastScore === 'number'
            ? `Letztes Quiz-Ergebnis: <strong>${lastScore} %</strong> — bereit zur Auffrischung vor der nächsten Vorlesung.`
            : `${quizCount || 3} gezielte Verständnis- &amp; Rechenfragen warten auf deine Lösung.`
        }
      </p>
      <div class="mt-12">
        <button class="btn btn-primary btn-sm" id="btnOpenHomeQuiz">🧠 3-Fragen-Quiz öffnen →</button>
      </div>
    </div>
  `;

  $('btnOpenHomeQuiz')?.addEventListener('click', () => {
    openRecordingDetail(latestLecture.id, 'quiz');
  });
}

function renderHomeKpis() {
  let totalWords = 0;
  let wpmValues = [];
  let sideTalks = 0;
  let fillers = 0;
  const activeDates = new Set();

  for (const r of state.recordings) {
    if (r.date) activeDates.add(r.date.slice(0, 10));
    const txt = r.cleanTranscript || r.rawTranscript || '';
    if (txt) totalWords += txt.trim().split(/\s+/).filter(Boolean).length;
    if (r.speakingStats?.wpm) wpmValues.push(r.speakingStats.wpm);
    sideTalks += Number(r.filteredSideTalks || 0);
    fillers += Number(r.filteredFillers || r.speakingStats?.total_fillers || 0);
  }

  $('kpiWords').textContent = totalWords.toLocaleString('de-DE');
  $('kpiWpm').textContent =
    wpmValues.length > 0
      ? String(Math.round(wpmValues.reduce((a, b) => a + b, 0) / wpmValues.length))
      : '—';
  $('kpiSideTalks').textContent = String(sideTalks);
  $('kpiFillers').textContent = String(fillers);
  $('kpiStreak').textContent = String(computeStreak(activeDates));

  const pendingCount = state.recordings.filter((r) => r.transcriptStatus !== 'done').length;
  $('badgePendingCount').textContent = String(pendingCount);
}

function computeStreak(dateSet) {
  if (dateSet.size === 0) return 0;
  let streak = 0;
  const cursor = new Date();
  cursor.setHours(12, 0, 0, 0);

  for (let i = 0; i < 365; i++) {
    const iso = cursor.toISOString().slice(0, 10);
    if (dateSet.has(iso)) {
      streak++;
    } else if (i > 0) {
      break;
    }
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

function renderHomeRecordingsFeed() {
  const listEl = $('homeRecordingList');
  const todayIso = new Date().toISOString().slice(0, 10);

  let filtered = state.recordings;
  if (state.homeFilter === 'today') {
    filtered = filtered.filter((r) => (r.date || '').slice(0, 10) === todayIso);
  } else if (state.homeFilter === 'pending') {
    filtered = filtered.filter((r) => r.transcriptStatus !== 'done');
  }

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="card text-muted">
        Noch keine Sitzungen in dieser Ansicht. Starte eine Vorlesungs-Aufnahme im <strong>Notetaker</strong> oder importiere eine vorhandene Audio-Datei.
      </div>
    `;
    return;
  }

  listEl.innerHTML = filtered.map((r) => renderRecordingRowHtml(r)).join('');
  bindRecordingRowClicks(listEl);
}

function renderRecordingRowHtml(r) {
  const isTrainer = r.mode === 'speaking_trainer';
  const statusClass =
    r.transcriptStatus === 'done'
      ? 'status-done'
      : r.transcriptStatus === 'error'
      ? 'status-error'
      : 'status-pending';
  const statusText =
    r.transcriptStatus === 'done'
      ? isTrainer
        ? `${r.speakingStats?.wpm || '—'} WPM · ${r.speakingStats?.total_fillers ?? 0} Füllwörter`
        : r.scriptMatch?.badge_text || 'Ausgewertet'
      : r.transcriptStatus === 'processing'
      ? 'Gemini verarbeitet…'
      : r.transcriptStatus === 'error'
      ? 'Fehler — Klick zum Wiederholen'
      : 'Nur Audio gepuffert';

  return `
    <div class="rec-row" data-rec-id="${escapeHtml(r.id)}">
      <div class="rec-row-main">
        <div class="rec-row-title">
          <span>${isTrainer ? '🎙️' : '🎓'} ${escapeHtml(r.title || 'Unbenannte Sitzung')}</span>
        </div>
        <div class="rec-row-meta">
          <span>${escapeHtml(r.moduleName || 'Allgemein')}</span>
          <span>•</span>
          <span>${escapeHtml(r.date || '')}</span>
          <span>•</span>
          <span>${formatDuration(r.durationSec)}</span>
        </div>
      </div>
      <span class="status-badge ${statusClass}">${escapeHtml(statusText)}</span>
    </div>
  `;
}

function bindRecordingRowClicks(container) {
  container.querySelectorAll('.rec-row').forEach((row) => {
    row.addEventListener('click', () => openRecordingDetail(row.dataset.recId));
  });
}

/* ==================== 2. NOTETAKER & RECORDING WORKFLOW ==================== */

function updateNotetakerHints() {
  const modelName =
    state.config?.geminiModel === 'gemini-2.5-pro' ? 'Gemini 2.5 Pro' : 'Gemini 2.5 Flash';
  $('ntGeminiModelChip').textContent = modelName;

  const isTrainer = state.notetakerMode === 'speaking_trainer';
  $('ntVoiceFilterField').classList.toggle('hidden', isTrainer);

  const selMod = state.modules.find((m) => m.id === $('ntModule').value);
  if (isTrainer) {
    $('ntScriptStatusHint').textContent =
      'Speaking Trainer: Füllwörter („ähm“, „quasi“, „halt“) & Pausen ≥ 1,5 s werden sekundengenau erfasst.';
  } else if (selMod?.scriptFileName) {
    $('ntScriptStatusHint').textContent = `Hauptdatei aktiv: ${selMod.scriptFileName} (Stand S. ${selMod.currentPage || 0}/${selMod.totalPages || '?'}) — automatischer Seitenabgleich beim Stopp.`;
  } else {
    $('ntScriptStatusHint').textContent =
      'Hinweis: Noch kein Skript-PDF in diesem Modul hinterlegt (Zusammenfassung funktioniert trotzdem sofort).';
  }
}

function updateRecorderStageUi(recState, info = {}) {
  const badge = $('ntStateBadge');
  badge.className = 'rec-state-badge';

  if (recState === 'recording') {
    badge.classList.add('recording');
    badge.textContent = '● Aufnahme läuft (3s Offline-Sicherung)';
    $('btnStartRecording').classList.add('hidden');
    $('ntActiveControls').classList.remove('hidden');
    $('btnPauseRecording').textContent = '⏸ Pause';
    $('navLivePill').classList.remove('hidden');
    $('ntWakeLockBadge').classList.toggle('hidden', !info.wakeLock);
  } else if (recState === 'paused') {
    badge.classList.add('paused');
    badge.textContent = '⏸ Pausiert';
    $('btnPauseRecording').textContent = '▶ Weiter';
  } else {
    badge.textContent = 'Bereit für Aufnahme';
    $('btnStartRecording').classList.remove('hidden');
    $('ntActiveControls').classList.add('hidden');
    $('navLivePill').classList.add('hidden');
    $('ntWakeLockBadge').classList.add('hidden');
    $('ntChunkBufferBadge').classList.add('hidden');
    $('ntTimer').textContent = '00:00:00';
  }
}

function queueLiveNotesAutosave() {
  if (notesAutosaveTimer) clearTimeout(notesAutosaveTimer);
  notesAutosaveTimer = setTimeout(async () => {
    if (recorder && recorder.state !== 'idle') {
      await recorder.saveLiveNotesToBuffer(
        $('ntLiveNotes').value,
        sketchPad ? sketchPad.toDataURL() : ''
      );
      $('ntAutosaveHint').textContent = `Offline-Puffer gesichert (${new Date().toLocaleTimeString('de-DE')})`;
    }
  }, 1200);
}

async function handleStartRecording() {
  const mod = state.modules.find((m) => m.id === $('ntModule').value) || state.modules[0];
  const dateLabel = new Date().toLocaleDateString('de-DE');
  const defaultTitle =
    state.notetakerMode === 'speaking_trainer'
      ? `Rhetorik-Training ${dateLabel}`
      : `${mod ? mod.name : 'Vorlesung'} · ${dateLabel}`;

  const title = $('ntTitle').value.trim() || defaultTitle;
  $('ntTitle').value = title;

  try {
    $('ntLiveTranscriptBox').innerHTML =
      '<p class="muted-placeholder">Höre zu… Audio-Chunks werden alle 3 Sek. lokal in IndexedDB gepuffert.</p>';
    await recorder.start({
      title,
      mode: state.notetakerMode,
      moduleId: mod ? mod.id : '',
      moduleName: mod ? mod.name : 'Allgemein',
      audioSource: $('ntAudioSource').value,
      voiceFilter: $('ntVoiceFilter').value,
      liveTranscribe: $('ntLiveToggle').checked
    });
  } catch (err) {
    showToast(err.message || 'Mikrofon-/Audio-Zugriff fehlgeschlagen.');
  }
}

async function handleStopRecording(analyzeImmediately) {
  const mod = state.modules.find((m) => m.id === $('ntModule').value) || state.modules[0];
  const title = $('ntTitle').value.trim() || 'Vorlesung';
  const mode = state.notetakerMode;
  const audioSource = $('ntAudioSource').value;
  const voiceFilter = $('ntVoiceFilter').value;
  const liveNotes = $('ntLiveNotes').value;
  const sketchDataUrl = sketchPad ? sketchPad.toDataURL() : '';

  const result = await recorder.stop();
  if (!result || !result.blob) {
    showToast('Keine Audiodaten aufgezeichnet.');
    return;
  }

  const recId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const audioFileId = `file_audio_${recId}`;
  const ext = result.mimeType.includes('mp4') ? 'm4a' : result.mimeType.includes('ogg') ? 'ogg' : 'webm';
  const fileName = `${recId}.${ext}`;

  await putFile({
    id: audioFileId,
    blob: result.blob,
    mimeType: result.mimeType,
    fileName,
    kind: 'audio',
    parentId: recId,
    driveFileId: null
  });

  const rec = await putRecording({
    id: recId,
    title,
    mode,
    moduleId: mod ? mod.id : '',
    moduleName: mod ? mod.name : 'Allgemein',
    date: new Date().toISOString().slice(0, 10),
    createdAt: Date.now(),
    durationSec: result.durationSec,
    audioSource,
    voiceFilter,
    audioFileId,
    audioMimeType: result.mimeType,
    audioFileName: fileName,
    audioSize: result.blob.size,
    audioDriveFileId: null,
    transcriptStatus: 'audio_only',
    stepLabel: 'Lokal in IndexedDB gesichert',
    rawTranscript: result.livePreviewText || '',
    cleanTranscript: '',
    keyTakeaways: [],
    structuredSummary: '',
    filteredSideTalks: 0,
    filteredFillers: 0,
    scriptMatch: null,
    speakingStats: null,
    coachFeedback: '',
    liveNotes,
    sketchDataUrl,
    quiz: [],
    chatHistory: []
  });

  // Notetaker-Felder für die nächste Sitzung zurücksetzen
  $('ntTitle').value = '';
  $('ntLiveNotes').value = '';
  sketchPad?.clear();

  await reloadDataFromDB();
  renderAll();
  scheduleBackgroundSync();

  await openRecordingDetail(rec.id);

  if (analyzeImmediately) {
    if (!navigator.onLine) {
      showToast('Offline gespeichert! Sobald WLAN verfügbar ist, kannst du die Gemini-Analyse starten.');
      return;
    }
    if (!state.config?.geminiApiKey) {
      showToast('Audio sicher gespeichert! Hinterlege noch deinen Gemini API-Key für die KI-Auswertung.');
      return;
    }
    await runGeminiAnalysisOnRecording(rec.id);
  } else {
    showToast('Audio in 0 Sek. im Offline-Puffer gesichert!');
  }
}

async function handleAudioFileImport(file) {
  if (!file) return;
  const targetMod =
    state.modules.find((m) => m.id === state.audioImportTargetModuleId) ||
    state.modules.find((m) => m.id === $('ntModule')?.value) ||
    state.modules[0];
  state.audioImportTargetModuleId = null;

  showToast(`Importiere Audio „${file.name}“…`);
  const acoustic = await analyzeAcousticPausesAndDuration(file);
  const recId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const audioFileId = `file_audio_${recId}`;
  const cleanTitle = file.name.replace(/\.[^.]+$/, '');

  await putFile({
    id: audioFileId,
    blob: file,
    mimeType: file.type || 'audio/mpeg',
    fileName: file.name,
    kind: 'audio',
    parentId: recId,
    driveFileId: null
  });

  const rec = await putRecording({
    id: recId,
    title: cleanTitle,
    mode: state.notetakerMode || 'lecture',
    moduleId: targetMod ? targetMod.id : '',
    moduleName: targetMod ? targetMod.name : 'Allgemein',
    date: new Date().toISOString().slice(0, 10),
    createdAt: Date.now(),
    durationSec: acoustic.durationSec || 0,
    audioSource: 'import',
    voiceFilter: state.config?.voiceFilter || 'smart',
    audioFileId,
    audioMimeType: file.type || 'audio/mpeg',
    audioFileName: file.name,
    audioSize: file.size,
    audioDriveFileId: null,
    transcriptStatus: 'audio_only',
    stepLabel: 'Importiert · Bereit für Gemini',
    rawTranscript: '',
    cleanTranscript: '',
    keyTakeaways: [],
    structuredSummary: '',
    filteredSideTalks: 0,
    filteredFillers: 0,
    scriptMatch: null,
    speakingStats: null,
    coachFeedback: '',
    liveNotes: '',
    sketchDataUrl: '',
    quiz: [],
    chatHistory: []
  });

  await reloadDataFromDB();
  renderAll();
  scheduleBackgroundSync();
  await openRecordingDetail(rec.id);

  if (navigator.onLine && state.config?.geminiApiKey) {
    await runGeminiAnalysisOnRecording(rec.id);
  }
}

/* ==================== GEMINI VERARBEITUNG + MASTER-SKRIPT UPDATE ==================== */

async function runGeminiAnalysisOnRecording(recId) {
  const rec = await getRecording(recId);
  if (!rec) return;

  const audioRecord = await ensureLocalFileBlob(
    rec.audioFileId,
    rec.audioDriveFileId,
    rec.audioMimeType,
    rec.audioFileName,
    'audio',
    rec.id
  );
  if (!audioRecord?.blob) {
    showToast('Audiodatei ist lokal nicht verfügbar. Bitte verbinde Google Drive zum Nachladen.');
    return;
  }

  rec.transcriptStatus = 'processing';
  rec.stepLabel = 'Starte Upload zur Gemini File API…';
  await putRecording(rec);
  await reloadDataFromDB();
  if (state.activeRecordingId === recId) renderRecordingDetailView(recId);

  const onProgress = (msg) => {
    if ($('recProcessingStep') && state.activeRecordingId === recId) {
      $('recProcessingStep').textContent = msg;
    }
  };

  try {
    const mod = rec.moduleId ? await getModule(rec.moduleId) : null;

    if (rec.mode === 'speaking_trainer') {
      onProgress('Messe akustische Sprechpausen ≥ 1,5 s…');
      const acoustic = await analyzeAcousticPausesAndDuration(audioRecord.blob, 1.5);
      const dur = rec.durationSec || acoustic.durationSec || 60;

      const out = await analyzeSpeakingRecording({
        audioBlob: audioRecord.blob,
        audioMimeType: rec.audioMimeType,
        audioFileName: rec.audioFileName,
        durationSec: dur,
        detectedPauses: acoustic.pauses,
        onProgress
      });

      rec.durationSec = dur;
      rec.rawTranscript = out.raw_transcript || '';
      rec.cleanTranscript = out.clean_transcript || '';
      rec.speakingStats = out.speaking_stats;
      rec.coachFeedback = out.coach_feedback || '';
      rec.structuredSummary = out.coach_feedback || '';
      rec.transcriptStatus = 'done';
      rec.stepLabel = 'Speaking-Analyse abgeschlossen';
      await putRecording(rec);
    } else {
      const out = await analyzeLectureRecording({
        audioBlob: audioRecord.blob,
        audioMimeType: rec.audioMimeType,
        audioFileName: rec.audioFileName,
        moduleObj: mod,
        recordingTitle: rec.title,
        voiceFilter: rec.voiceFilter || 'smart',
        liveNotes: rec.liveNotes || '',
        onProgress
      });

      rec.rawTranscript = out.raw_transcript || '';
      rec.cleanTranscript = out.clean_transcript || '';
      rec.filteredSideTalks = out.filtered_side_talks || 0;
      rec.filteredFillers = out.filtered_fillers || 0;
      rec.keyTakeaways = out.key_takeaways || [];
      rec.structuredSummary = out.structured_summary || '';
      rec.scriptMatch = out.script_match || null;
      rec.quiz = (out.quiz || []).map((q) => ({ ...q, userAnswer: '' }));
      rec.transcriptStatus = 'done';
      rec.stepLabel = 'Vorlesung & Skript-Abgleich fertig';
      await putRecording(rec);

      // Modul Status Quo & chronologische Master-Zusammenfassung aktualisieren!
      if (mod) {
        const freshMod = await getModule(mod.id);
        const sm = out.script_match;
        if (sm?.matched && sm.pages_to > 0) {
          freshMod.currentPage = Math.max(freshMod.currentPage || 0, sm.pages_to);
          if (sm.total_pages > 0 && (!freshMod.totalPages || freshMod.isStarterSeed)) {
            freshMod.totalPages = sm.total_pages;
          }
          freshMod.statusQuoTopic = sm.badge_text || sm.topic_title || freshMod.statusQuoTopic;
        } else if (sm?.topic_title) {
          freshMod.statusQuoTopic = sm.topic_title;
        }

        const pageBadge =
          sm?.matched && sm.pages_to > 0
            ? `Skript S. ${sm.pages_from}–${sm.pages_to} · ${sm.topic_title || ''}`
            : sm?.topic_title || 'Vorlesungs-Zusammenfassung';

        const masterEntry = {
          recordingId: rec.id,
          date: rec.date,
          title: rec.title,
          pagesFrom: sm?.pages_from || 0,
          pagesTo: sm?.pages_to || 0,
          pageBadge,
          takeaways: rec.keyTakeaways,
          summary: rec.structuredSummary,
          oralAdditions: sm?.oral_additions || []
        };

        const existingList = Array.isArray(freshMod.masterSummary) ? [...freshMod.masterSummary] : [];
        const idx = existingList.findIndex((e) => e.recordingId === rec.id);
        if (idx >= 0) existingList[idx] = masterEntry;
        else existingList.push(masterEntry);

        // Chronologisch sortieren
        existingList.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
        freshMod.masterSummary = existingList;
        freshMod.isStarterSeed = false;

        await putModule(freshMod);
      }
    }

    await reloadDataFromDB();
    renderAll();
    if (state.activeRecordingId === recId) {
      renderRecordingDetailView(recId);
    }
    scheduleBackgroundSync();
    showToast('Gemini-Auswertung erfolgreich abgeschlossen!');
  } catch (err) {
    rec.transcriptStatus = 'error';
    rec.errorMsg = err.message;
    rec.stepLabel = err.message;
    await putRecording(rec);
    await reloadDataFromDB();
    if (state.activeRecordingId === recId) renderRecordingDetailView(recId);
    showToast(err.message || 'Gemini-Analyse fehlgeschlagen.');
  }
}

/* ==================== 3. MODULE & SKRIPTE + MASTER-DOKUMENT + KONTEXT-CHAT ==================== */

function renderModulesGrid() {
  const grid = $('modulesGrid');
  if (!grid) return;

  if (state.modules.length === 0) {
    grid.innerHTML = `<div class="card text-muted">Noch keine Module angelegt. Klicke oben rechts auf „+ Neues Modul anlegen“.</div>`;
    return;
  }

  grid.innerHTML = state.modules
    .map((m) => {
      const recCount = state.recordings.filter((r) => r.moduleId === m.id).length;
      const pct = m.totalPages > 0 ? Math.min(100, Math.round(((m.currentPage || 0) / m.totalPages) * 100)) : 0;
      return `
        <div class="module-card" data-mod-id="${escapeHtml(m.id)}">
          <div class="module-card-top">
            <span class="module-tag" style="background:${escapeHtml(m.color || '#1E6B60')}">${escapeHtml(m.shortCode || m.name.slice(0, 3).toUpperCase())}</span>
            <span class="meta-pill">${recCount} Vorlesung(en)</span>
          </div>
          <div>
            <h3>${escapeHtml(m.name)}</h3>
            <p class="text-muted">${
              m.scriptFileName
                ? `📄 ${escapeHtml(m.scriptFileName)}`
                : '📄 Noch kein Skript-PDF hochgeladen'
            }</p>
          </div>
          <div>
            <div class="card-head-row" style="margin-bottom:6px;">
              <span class="text-muted">Status Quo: <strong>Seite ${m.currentPage || 0} von ${m.totalPages || '?'}</strong></span>
              <span class="text-muted">${pct} %</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${pct}%; background:${escapeHtml(m.color || '#1E6B60')}"></div>
            </div>
            <p class="text-muted mt-8">${escapeHtml(m.statusQuoTopic || '')}</p>
          </div>
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('.module-card').forEach((card) => {
    card.addEventListener('click', () => openModuleDetail(card.dataset.modId));
  });
}

function openModuleDetail(moduleId) {
  state.activeModuleId = moduleId;
  renderModuleDetailView(moduleId);
  switchView('module-detail');
}

function renderModuleDetailView(moduleId) {
  const mod = state.modules.find((m) => m.id === moduleId);
  if (!mod) {
    switchView('modules');
    return;
  }

  const pct =
    mod.totalPages > 0 ? Math.min(100, Math.round(((mod.currentPage || 0) / mod.totalPages) * 100)) : 0;

  $('moduleDetailHero').innerHTML = `
    <div class="card-head-row">
      <div>
        <span class="module-tag" style="background:${escapeHtml(mod.color || '#1E6B60')}">${escapeHtml(mod.shortCode || 'MOD')}</span>
        <h1 class="view-title mt-8">${escapeHtml(mod.name)}</h1>
        <p class="text-muted">${escapeHtml(mod.statusQuoTopic || 'Bereit für Skript-Abgleich')}</p>
      </div>
      <div style="min-width:230px;">
        <div class="card-head-row" style="margin-bottom:6px;">
          <span><strong>Aktueller Stand: Seite ${mod.currentPage || 0} von ${mod.totalPages || '?'}</strong></span>
          <span class="chip chip-teal">${pct} %</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" style="width:${pct}%"></div>
        </div>
      </div>
    </div>

    <div class="script-banner">
      <div>
        <strong>Hauptdatei (Offizielles Vorlesungsskript):</strong>
        <div class="text-muted">
          ${
            mod.scriptFileName
              ? `✅ ${escapeHtml(mod.scriptFileName)} (${mod.totalPages || '?'} Seiten · ${formatBytes(mod.scriptSize)})${
                  mod.scriptDriveFileId ? ' · In Google Drive synchronisiert' : ' · Lokal im Puffer'
                }`
              : 'Lade das Vorlesungsskript (.pdf) hoch, damit Gemini behandelte Seiten erkennt, Formeln übernimmt und Fragen mit Seitenangaben beantwortet.'
          }
        </div>
      </div>
      <div class="header-actions">
        <button class="btn btn-primary btn-sm" id="btnUploadModuleScript">
          📄 ${mod.scriptFileName ? 'Skript-PDF ersetzen' : 'Skript-PDF hochladen'}
        </button>
        <button class="btn btn-secondary btn-sm" id="btnImportAudioInModule">Audio importieren</button>
      </div>
    </div>
  `;

  $('btnUploadModuleScript')?.addEventListener('click', () => {
    state.pendingScriptUploadModuleId = mod.id;
    $('hiddenScriptPdfInput').value = '';
    $('hiddenScriptPdfInput').click();
  });

  $('btnImportAudioInModule')?.addEventListener('click', () => {
    state.audioImportTargetModuleId = mod.id;
    $('hiddenAudioImport').value = '';
    $('hiddenAudioImport').click();
  });

  // Tab 1: Vorlesungsliste im Modul
  const modRecs = state.recordings.filter((r) => r.moduleId === mod.id);
  const recListEl = $('moduleRecordingsList');
  if (modRecs.length === 0) {
    recListEl.innerHTML = `<div class="card text-muted">Noch keine Vorlesungen in <strong>${escapeHtml(mod.name)}</strong>. Klicke oben rechts auf „Vorlesung hier aufnehmen“ oder importiere eine Audiodatei.</div>`;
  } else {
    recListEl.innerHTML = modRecs.map((r) => renderRecordingRowHtml(r)).join('');
    bindRecordingRowClicks(recListEl);
  }

  // Tab 2: Wachsendes Master-Gesamtdokument
  const masterEl = $('moduleMasterSummaryContent');
  const entries = mod.masterSummary || [];
  if (entries.length === 0) {
    masterEl.innerHTML = `<p class="text-muted">Sobald Vorlesungen in diesem Modul von Gemini ausgewertet wurden, wächst hier automatisch dein chronologisches Semester-Gesamtdokument inklusive Skript-Seitenreferenzen.</p>`;
  } else {
    masterEl.innerHTML = entries
      .map(
        (e, idx) => `
        <article class="master-chapter" style="${idx > 0 ? 'margin-top:26px; padding-top:22px; border-top:1px solid var(--border);' : ''}">
          <div class="card-head-row">
            <div>
              <span class="script-ref-pill">${escapeHtml(e.pageBadge || 'Vorlesung')}</span>
              <h3 class="mt-8">${escapeHtml(e.date || '')} — ${escapeHtml(e.title || '')}</h3>
            </div>
          </div>
          ${
            e.takeaways?.length
              ? `<div class="takeaways-box">
                   <h3>3 Kernaussagen</h3>
                   <ol>${e.takeaways.map((t) => `<li>${renderRichMarkdown(t)}</li>`).join('')}</ol>
                 </div>`
              : ''
          }
          <div class="rich-content">${renderRichMarkdown(e.summary || '')}</div>
          ${
            e.oralAdditions?.length
              ? `<div class="oral-box">
                   <strong>🎙️ Mündliche Herleitungen &amp; Dozenten-Ergänzungen (über das Skript hinaus):</strong>
                   <ul class="md-list mt-8">${e.oralAdditions.map((o) => `<li>${renderRichMarkdown(o)}</li>`).join('')}</ul>
                 </div>`
              : ''
          }
        </article>
      `
      )
      .join('');
  }

  // Tab 3: Modul-Kontext-Chat
  renderChatHistory($('moduleChatMessages'), mod.chatHistory || [], 'Stelle deine erste Frage zum Modul-Skript oder zum bisherigen Semesterstoff!');
}

async function handleScriptPdfSelected(file) {
  const modId = state.pendingScriptUploadModuleId || state.activeModuleId;
  state.pendingScriptUploadModuleId = null;
  if (!file || !modId) return;

  const mod = await getModule(modId);
  if (!mod) return;

  showToast(`Lese Skript „${file.name}“ & ermittle Seitenzahl…`);
  const pages = await countPdfPages(file);

  const scriptFileId = `file_script_${mod.id}`;
  await putFile({
    id: scriptFileId,
    blob: file,
    mimeType: 'application/pdf',
    fileName: file.name,
    kind: 'script_pdf',
    parentId: mod.id,
    driveFileId: null
  });

  mod.scriptFileId = scriptFileId;
  mod.scriptFileName = file.name;
  mod.scriptMimeType = 'application/pdf';
  mod.scriptSize = file.size;
  mod.scriptDriveFileId = null; // Erzwingt Upload der neuen Datei nach Google Drive
  mod.geminiScriptUri = null; // Erzwingt frischen Gemini-File-API-Upload
  mod.geminiScriptExpiry = 0;
  if (pages > 0) mod.totalPages = pages;
  mod.isStarterSeed = false;

  await putModule(mod);
  await reloadDataFromDB();
  renderAll();
  scheduleBackgroundSync();

  showToast(`Skript „${file.name}“ gespeichert (${pages > 0 ? `${pages} Seiten erkannt` : 'bereit'})!`);
}

/* ==================== 3C. VORLESUNGS-DETAILANSICHT (SUMMARY, QUIZ, CHAT, SPEAKING CHIPS) ==================== */

async function openRecordingDetail(recId, initialTab = 'summary') {
  state.activeRecordingId = recId;
  await renderRecordingDetailView(recId);
  switchView('recording-detail');
  activateRecordingDetailTab(initialTab);
}

function activateRecordingDetailTab(tabName) {
  document.querySelectorAll('#recDetailTabs .pill-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.rtab === tabName);
  });
  document.querySelectorAll('.rtab-pane').forEach((p) => {
    p.classList.toggle('hidden', p.id !== `rtab-${tabName}`);
  });
}

async function renderRecordingDetailView(recId) {
  const rec = state.recordings.find((r) => r.id === recId);
  if (!rec) {
    switchView('home');
    return;
  }

  const isTrainer = rec.mode === 'speaking_trainer';
  $('tabBtnCoaching').classList.toggle('hidden', !isTrainer);

  // Header
  $('recDetailHeader').innerHTML = `
    <div class="card-head-row">
      <div>
        <div class="stage-badges">
          <span class="chip ${isTrainer ? 'chip-amber' : 'chip-teal'}">${
    isTrainer ? '🎙️ Speaking Trainer' : '🎓 Vorlesungs-Modus'
  }</span>
          <span class="meta-pill">${escapeHtml(rec.moduleName || 'Allgemein')}</span>
          <span class="meta-pill">${escapeHtml(rec.date || '')} · ${formatDuration(rec.durationSec)}</span>
        </div>
        <h1 class="view-title mt-8">${escapeHtml(rec.title)}</h1>
        ${
          rec.scriptMatch?.badge_text
            ? `<div class="mt-8"><span class="script-ref-pill">📘 ${escapeHtml(rec.scriptMatch.badge_text)}</span></div>`
            : ''
        }
      </div>
    </div>
  `;

  // Processing Banner
  const isProc = rec.transcriptStatus === 'processing';
  $('recProcessingBanner').classList.toggle('hidden', !isProc);
  if (isProc) {
    $('recProcessingStep').textContent = rec.stepLabel || 'Verarbeitung läuft…';
  }

  // Audio-Blob in Player laden (ggf. aus Google Drive nachladen)
  const player = $('recAudioPlayer');
  if (player.dataset.loadedRecId !== rec.id) {
    if (state.currentAudioObjectUrl) {
      URL.revokeObjectURL(state.currentAudioObjectUrl);
      state.currentAudioObjectUrl = null;
    }
    const fileObj = await ensureLocalFileBlob(
      rec.audioFileId,
      rec.audioDriveFileId,
      rec.audioMimeType,
      rec.audioFileName,
      'audio',
      rec.id
    ).catch(() => null);

    if (fileObj?.blob) {
      state.currentAudioObjectUrl = URL.createObjectURL(fileObj.blob);
      player.src = state.currentAudioObjectUrl;
      player.dataset.loadedRecId = rec.id;
    } else {
      player.removeAttribute('src');
      player.dataset.loadedRecId = '';
    }
  }

  // Klickbare Füllwort- & Pausen-Sprungchips (Speaking Trainer)
  const chipsPanel = $('recSpeakingChipsPanel');
  if (isTrainer && rec.speakingStats) {
    const st = rec.speakingStats;
    chipsPanel.classList.remove('hidden');
    const fillerChips = (st.filler_events || [])
      .map(
        (ev) =>
          `<button class="filler-jump-chip" data-seek="${Number(ev.time_sec || 0)}" title="${escapeHtml(ev.context || '')}">
             ${escapeHtml(ev.word)} · ${formatDuration(ev.time_sec)}
           </button>`
      )
      .join('');

    const pauseChips = (st.pauses || [])
      .map(
        (p) =>
          `<button class="filler-jump-chip pause-chip" data-seek="${Number(p.start_sec || 0)}">
             ⏸ Pause ${Number(p.duration_sec).toFixed(1)}s @ ${formatDuration(p.start_sec)}
           </button>`
      )
      .join('');

    chipsPanel.innerHTML = `
      <div class="stage-badges">
        <span class="chip chip-teal">Sprechtempo: <strong>${st.wpm || 0} WPM</strong> (Ziel 120–150)</span>
        <span class="chip chip-amber">Füllwörter: <strong>${st.total_fillers || 0}</strong> (${st.fillers_per_min || 0}/Min.)</span>
        <span class="meta-pill">Pausen ≥ 1,5 s: <strong>${(st.pauses || []).length}</strong></span>
      </div>
      <div class="jump-chips-wrap">
        ${fillerChips || '<span class="text-muted">Keine Füllwörter erkannt — stark!</span>'}
        ${pauseChips}
      </div>
    `;

    chipsPanel.querySelectorAll('[data-seek]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = Math.max(0, Number(btn.dataset.seek) - 0.4);
        player.currentTime = t;
        player.play().catch(() => {});
      });
    });
  } else {
    chipsPanel.classList.add('hidden');
  }

  // Tab 1: Zusammenfassung + Mündliche Ergänzungen + Eigene Notizen/S-Pen-Skizze
  const sumCard = $('recSummaryCard');
  if (rec.transcriptStatus === 'audio_only' || rec.transcriptStatus === 'error') {
    sumCard.innerHTML = `
      <div>
        <h3>${rec.transcriptStatus === 'error' ? '⚠️ Auswertung fehlgeschlagen' : '💾 Audio bereit zur KI-Auswertung'}</h3>
        <p class="text-muted mt-8">${escapeHtml(rec.errorMsg || 'Diese Aufnahme wurde lokal gesichert und noch nicht an Gemini gesendet.')}</p>
        <button class="btn btn-primary mt-12" id="btnTriggerAnalyzeInline">✨ Jetzt mit Gemini transkribieren &amp; Skript abgleichen</button>
      </div>
    `;
    $('btnTriggerAnalyzeInline')?.addEventListener('click', () => runGeminiAnalysisOnRecording(rec.id));
  } else {
    sumCard.innerHTML = `
      ${
        rec.keyTakeaways?.length
          ? `<div class="takeaways-box">
               <h3>3 Kernaussagen der Sitzung</h3>
               <ol>${rec.keyTakeaways.map((t) => `<li>${renderRichMarkdown(t)}</li>`).join('')}</ol>
             </div>`
          : ''
      }
      <div class="rich-content">${renderRichMarkdown(rec.structuredSummary || (isTrainer ? rec.coachFeedback : ''))}</div>
      ${
        rec.scriptMatch?.oral_additions?.length
          ? `<div class="oral-box">
               <strong>🎙️ Mündliche Herleitungen &amp; Zusatzhinweise des Dozenten:</strong>
               <ul class="md-list mt-8">${rec.scriptMatch.oral_additions.map((o) => `<li>${renderRichMarkdown(o)}</li>`).join('')}</ul>
             </div>`
          : ''
      }
      ${
        rec.liveNotes?.trim()
          ? `<div class="mt-16" style="padding-top:14px; border-top:1px solid var(--border);">
               <strong>✍️ Eigene Hörsaal-Notizen:</strong>
               <pre class="mt-8" style="white-space:pre-wrap; font-family:inherit; font-size:13.5px;">${escapeHtml(rec.liveNotes)}</pre>
             </div>`
          : ''
      }
      ${
        rec.sketchDataUrl
          ? `<div class="mt-16">
               <strong>🖊️ S-Pen Hörsaal-Skizze:</strong>
               <div class="mt-8"><img src="${rec.sketchDataUrl}" alt="S-Pen Skizze" style="max-width:100%; border:1px solid var(--border); border-radius:10px;" /></div>
             </div>`
          : ''
      }
    `;
  }

  // Eingebetteter Vorlesungs-Kontext-Chat
  renderChatHistory(
    $('recChatMessages'),
    rec.chatHistory || [],
    'Stelle eine Rückfrage zu dieser Vorlesung — Gemini nutzt Transkript, Zusammenfassung und das Modul-Skript!'
  );

  // Tab 2: Interaktives 3-Fragen-Quiz
  renderRecordingQuizTab(rec);

  // Tab 3 & 4: Transkripte
  $('recCleanTranscriptBox').innerHTML = rec.cleanTranscript
    ? `<div class="rich-content">${renderRichMarkdown(rec.cleanTranscript)}</div>`
    : '<p class="text-muted">Noch kein bereinigtes Transkript vorhanden.</p>';

  $('recRawTranscriptBox').innerHTML = rec.rawTranscript
    ? `<div class="rich-content">${renderRichMarkdown(rec.rawTranscript)}</div>`
    : '<p class="text-muted">Noch kein Rohtranskript vorhanden.</p>';

  // Tab 5: Rhetorik-Coaching
  $('recCoachingBox').innerHTML = rec.coachFeedback
    ? renderRichMarkdown(rec.coachFeedback)
    : '<p class="text-muted">Kein Coaching-Bericht vorhanden.</p>';
}

function renderRecordingQuizTab(rec) {
  const container = $('recQuizContainer');
  const quiz = rec.quiz || [];
  const evalData = rec.quizEvaluation || null;

  if (quiz.length === 0) {
    container.innerHTML = `
      <div class="card-head-row">
        <div>
          <h3>Interaktives 3-Fragen-Quiz (Nacharbeitung)</h3>
          <p class="text-muted">Lass dir von Gemini 3 Verständnis- &amp; Rechenfragen zu genau dieser Vorlesung stellen.</p>
        </div>
        <button class="btn btn-primary" id="btnGenQuizNow">✨ 3 Fragen generieren</button>
      </div>
    `;
    $('btnGenQuizNow')?.addEventListener('click', async () => {
      try {
        showToast('Gemini erstellt 3 Verständnis- & Rechenfragen…');
        const mod = rec.moduleId ? await getModule(rec.moduleId) : null;
        const questions = await generateQuizForRecording(rec, mod);
        rec.quiz = questions.map((q) => ({ ...q, userAnswer: '' }));
        rec.quizEvaluation = null;
        await putRecording(rec);
        await reloadDataFromDB();
        renderRecordingDetailView(rec.id);
        scheduleBackgroundSync();
      } catch (err) {
        showToast(err.message);
      }
    });
    return;
  }

  container.innerHTML = `
    <div class="card-head-row">
      <div>
        <span class="chip chip-amber">Aktiv-Recall · 3 Fragen</span>
        <h2 class="card-title-md">Verständnis- &amp; Rechen-Check</h2>
      </div>
      <button class="btn btn-secondary btn-sm" id="btnRegenerateQuiz">🔄 Neue Fragen</button>
    </div>

    ${
      evalData
        ? `<div class="setup-callout">
             <div><strong>Gesamtbewertung: ${evalData.overall_score_pct} %</strong> — ${escapeHtml(evalData.overall_comment || '')}</div>
           </div>`
        : ''
    }

    <div id="quizQuestionsList">
      ${quiz
        .map((q, i) => {
          const ev = evalData?.evaluations?.[i];
          return `
            <div class="quiz-item">
              <div class="card-head-row">
                <strong>Frage ${i + 1} ${q.question_type ? `(${escapeHtml(q.question_type)})` : ''}</strong>
                ${ev ? `<span class="chip chip-teal">${ev.score_pct} % · ${escapeHtml(ev.verdict)}</span>` : ''}
              </div>
              <div class="rich-content">${renderRichMarkdown(q.question)}</div>
              <textarea class="mt-8 quiz-answer-input" data-qidx="${i}" rows="3" placeholder="Deine Antwort / Rechnung eingeben...">${escapeHtml(q.userAnswer || '')}</textarea>
              ${
                ev
                  ? `<div class="quiz-eval-box">
                       <strong>Bewertung:</strong>
                       <div class="rich-content mt-8">${renderRichMarkdown(ev.feedback_markdown)}</div>
                       <strong class="block mt-12">Musterlösung &amp; Schritt-für-Schritt-Herleitung:</strong>
                       <div class="rich-content mt-8">${renderRichMarkdown(ev.step_by_step_solution)}</div>
                     </div>`
                  : ''
              }
            </div>
          `;
        })
        .join('')}
    </div>

    <div class="card-action-row">
      <button class="btn btn-primary" id="btnEvaluateQuiz">✅ Antworten prüfen &amp; Musterlösung anzeigen</button>
    </div>
  `;

  $('btnRegenerateQuiz')?.addEventListener('click', async () => {
    try {
      showToast('Generiere 3 frische Nacharbeitungs-Fragen…');
      const mod = rec.moduleId ? await getModule(rec.moduleId) : null;
      const questions = await generateQuizForRecording(rec, mod);
      rec.quiz = questions.map((q) => ({ ...q, userAnswer: '' }));
      rec.quizEvaluation = null;
      await putRecording(rec);
      await reloadDataFromDB();
      renderRecordingDetailView(rec.id);
      scheduleBackgroundSync();
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btnEvaluateQuiz')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Gemini prüft deine Antworten…';
    try {
      container.querySelectorAll('.quiz-answer-input').forEach((ta) => {
        const idx = Number(ta.dataset.qidx);
        if (rec.quiz[idx]) rec.quiz[idx].userAnswer = ta.value;
      });
      const mod = rec.moduleId ? await getModule(rec.moduleId) : null;
      const evaluation = await evaluateQuizAnswers(rec, rec.quiz, mod);
      rec.quizEvaluation = evaluation;
      await putRecording(rec);
      await reloadDataFromDB();
      renderRecordingDetailView(rec.id);
      scheduleBackgroundSync();
    } catch (err) {
      showToast(err.message);
      btn.disabled = false;
      btn.textContent = '✅ Antworten prüfen & Musterlösung anzeigen';
    }
  });
}

/* ==================== KONTEXT-CHAT HELFER ==================== */

function renderChatHistory(container, messages, emptyHint) {
  if (!container) return;
  if (!messages || messages.length === 0) {
    container.innerHTML = `<p class="muted-placeholder">${escapeHtml(emptyHint)}</p>`;
    return;
  }
  container.innerHTML = messages
    .map(
      (m) => `
      <div class="chat-bubble ${m.role === 'user' ? 'user' : 'assistant'}">
        ${m.role === 'user' ? escapeHtml(m.content) : `<div class="rich-content">${renderRichMarkdown(m.content)}</div>`}
      </div>
    `
    )
    .join('');
  container.scrollTop = container.scrollHeight;
}

/* ==================== 4. KLAUSUR-TRAINER & S-PEN LÖSUNGS-KORREKTUR ==================== */

function renderExamsView() {
  renderModulePillsBar($('examModulePills'), state.selectedExamModuleId, (modId) => {
    state.selectedExamModuleId = modId;
    state.pendingSolutionFile = null;
    renderExamsView();
  });

  const mod = state.modules.find((m) => m.id === state.selectedExamModuleId) || state.modules[0];
  if (!mod) {
    $('examTasksOutput').innerHTML = '<div class="card text-muted">Bitte lege zuerst ein Modul an.</div>';
    $('examSolutionUploadCard').classList.add('hidden');
    return;
  }

  $('examScopeSelect').options[0].textContent = `Stoff bis zum aktuellen Status Quo (S. 1–${mod.currentPage || 30})`;
  $('examScopeSelect').options[1].textContent = `Gesamtes Vorlesungsskript (S. 1–${mod.totalPages || '?'})`;

  const latestSet = (mod.examSets || [])[0] || null;
  if (!latestSet) {
    $('examTasksOutput').innerHTML = `
      <div class="card text-muted mt-12">
        Noch keine Übungsaufgaben oder Probeklausur für <strong>${escapeHtml(mod.name)}</strong> generiert. Wähle oben den Stoffumfang und klicke auf „Aufgaben mit Gemini generieren“.
      </div>
    `;
    $('examSolutionUploadCard').classList.add('hidden');
    return;
  }

  $('examTasksOutput').innerHTML = `
    <div class="card mt-16">
      <div class="card-head-row">
        <div>
          <span class="chip chip-teal">${escapeHtml(latestSet.scope_label || '')}</span>
          <h2 class="card-title-md">${escapeHtml(latestSet.exam_title || 'Übungsblatt')}</h2>
        </div>
        <span class="meta-pill">Gesamt: ${latestSet.total_points || 0} Pkt.</span>
      </div>

      ${(latestSet.tasks || [])
        .map(
          (t) => `
          <div class="card exam-task-card" style="background:var(--bg-subtle);">
            <div class="card-head-row">
              <strong>Aufgabe ${t.task_number}: ${escapeHtml(t.title)}</strong>
              <div class="stage-badges">
                ${t.script_reference ? `<span class="script-ref-pill">${escapeHtml(t.script_reference)}</span>` : ''}
                <span class="chip chip-amber">${t.points} Pkt.</span>
              </div>
            </div>
            <div class="rich-content">${renderRichMarkdown(t.problem_markdown)}</div>
            <details class="setup-details mt-12">
              <summary>Musterlösung einblenden</summary>
              <div class="rich-content mt-8">${renderRichMarkdown(t.solution_markdown)}</div>
            </details>
          </div>
        `
        )
        .join('')}
    </div>
  `;

  // S-Pen Lösungs-Upload Karte einblenden
  $('examSolutionUploadCard').classList.remove('hidden');
  const taskSel = $('gradeTaskNumberSelect');
  taskSel.innerHTML =
    `<option value="">Alle Aufgaben auf dem hochgeladenen Blatt</option>` +
    (latestSet.tasks || [])
      .map((t) => `<option value="${t.task_number}">Nur Aufgabe ${t.task_number}: ${escapeHtml(t.title)}</option>`)
      .join('');

  if (latestSet.lastGrading) {
    renderExamGradingResult(latestSet.lastGrading);
  } else {
    $('examGradingOutput').innerHTML = '';
  }
}

function renderExamGradingResult(g) {
  $('examGradingOutput').innerHTML = `
    <div class="card" style="border-color:var(--teal-border);">
      <div class="card-head-row">
        <div>
          <span class="chip chip-teal">Schritt-für-Schritt-Korrektur</span>
          <h3 class="mt-8">${escapeHtml(g.summary_verdict || 'Korrektur abgeschlossen')}</h3>
        </div>
        <span class="chip chip-amber" style="font-size:14px;">${g.awarded_points} / ${g.max_points} Pkt.</span>
      </div>

      ${
        g.detected_errors?.length
          ? `<div class="error-chip-list">
               ${g.detected_errors
                 .map(
                   (e) => `
                   <div class="error-highlight-item">
                     <strong>⚠️ ${escapeHtml(e.error_type)} (${escapeHtml(e.step_location)}):</strong>
                     <div class="rich-content mt-8">${renderRichMarkdown(e.explanation)}</div>
                   </div>
                 `
                 )
                 .join('')}
             </div>`
          : `<div class="setup-callout"><strong>Stark!</strong> Keine Vorzeichen-, Einheiten- oder Formelfehler gefunden.</div>`
      }

      <h4 class="mt-12">Detaillierte Prüfung deines Rechenwegs:</h4>
      <div class="rich-content mt-8">${renderRichMarkdown(g.step_by_step_review_markdown)}</div>

      <h4 class="mt-16">Optimaler Lösungsweg:</h4>
      <div class="rich-content mt-8">${renderRichMarkdown(g.optimal_solution_markdown)}</div>
    </div>
  `;
}

/* ==================== 5. AUTOMATISCHE FORMELSAMMLUNG (KATEX) ==================== */

function renderFormulasView() {
  renderModulePillsBar($('formulaModulePills'), state.selectedFormulaModuleId, (modId) => {
    state.selectedFormulaModuleId = modId;
    renderFormulasView();
  });

  const mod = state.modules.find((m) => m.id === state.selectedFormulaModuleId) || state.modules[0];
  const container = $('formulasContainer');
  if (!mod) {
    container.innerHTML = '<div class="card text-muted">Bitte lege zuerst ein Modul an.</div>';
    return;
  }

  const query = ($('formulaSearchInput').value || '').trim().toLowerCase();
  const allFormulas = mod.formulas || [];

  if (allFormulas.length === 0) {
    container.innerHTML = `
      <div class="card text-muted" style="grid-column: 1 / -1;">
        Noch keine Formeln für <strong>${escapeHtml(mod.name)}</strong> extrahiert. Klicke oben rechts auf „Formeln automatisch extrahieren“, damit Gemini alle Gleichungen, Variablen, Einheiten und Klausur-Fallen aus deinem Skript-PDF &amp; den Transkripten aufbereitet.
      </div>
    `;
    return;
  }

  const filtered = query
    ? allFormulas.filter((f) =>
        `${f.category} ${f.name} ${f.latex} ${f.exam_trap} ${(f.variables || []).map((v) => v.meaning).join(' ')}`
          .toLowerCase()
          .includes(query)
      )
    : allFormulas;

  container.innerHTML = filtered
    .map(
      (f) => `
      <div class="card formula-card">
        <div class="card-head-row" style="margin-bottom:0;">
          <span class="chip chip-teal">${escapeHtml(f.category || 'Allgemein')}</span>
          ${f.script_page ? `<span class="script-ref-pill">${escapeHtml(f.script_page)}</span>` : ''}
        </div>
        <h3>${escapeHtml(f.name)}</h3>
        <div class="formula-equation-box">
          ${renderLatexToHtml(cleanBareLatex(f.latex), true)}
        </div>
        <table class="vars-table">
          <tbody>
            ${(f.variables || [])
              .map(
                (v) => `
                <tr>
                  <td style="width:24%; font-weight:600;">${renderLatexToHtml(cleanBareLatex(v.symbol), false)}</td>
                  <td>${escapeHtml(v.meaning)}</td>
                  <td style="width:28%; text-align:right; color:var(--text-secondary);">${renderLatexToHtml(cleanBareLatex(v.unit), false)}</td>
                </tr>
              `
              )
              .join('')}
          </tbody>
        </table>
        ${
          f.exam_trap
            ? `<div class="formula-trap">
                 <strong>⚠️ Klausur-Falle:</strong> ${renderRichMarkdown(f.exam_trap)}
               </div>`
            : ''
        }
      </div>
    `
    )
    .join('');
}

function cleanBareLatex(str) {
  return String(str || '')
    .trim()
    .replace(/^\$\$|\$\$$/g, '')
    .replace(/^\$|\$$/g, '');
}

function renderModulePillsBar(container, selectedId, onSelect) {
  if (!container) return;
  container.innerHTML = state.modules
    .map(
      (m) => `
      <button class="mod-select-pill ${m.id === selectedId ? 'active' : ''}" data-mid="${escapeHtml(m.id)}">
        ${escapeHtml(m.name)}
      </button>
    `
    )
    .join('');

  container.querySelectorAll('.mod-select-pill').forEach((btn) => {
    btn.addEventListener('click', () => onSelect(btn.dataset.mid));
  });
}

/* ==================== 6. ERKENNTNISSE (SPEAKING-STATS & HEATMAP) ==================== */

function renderInsightsView() {
  const trainerRecs = state.recordings.filter(
    (r) => r.mode === 'speaking_trainer' && r.speakingStats
  );

  const avgWpm =
    trainerRecs.length > 0
      ? Math.round(
          trainerRecs.reduce((acc, r) => acc + (r.speakingStats.wpm || 0), 0) / trainerRecs.length
        )
      : 0;

  $('insightsWpmGauge').innerHTML = renderWpmGaugeSvg(avgWpm);

  // Füllwörter über alle Trainings aggregieren
  const aggFillers = {};
  let totalPauses = 0;
  for (const r of trainerRecs) {
    const counts = r.speakingStats.filler_counts || {};
    for (const [w, c] of Object.entries(counts)) {
      aggFillers[w] = (aggFillers[w] || 0) + c;
    }
    totalPauses += (r.speakingStats.pauses || []).length;
  }

  const sortedFillers = Object.entries(aggFillers)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 7);

  const fillerBox = $('insightsFillerBars');
  if (sortedFillers.length === 0) {
    fillerBox.innerHTML = `<p class="text-muted mt-12">Starte ein Training im Modus <strong>Speaking Trainer</strong>, um deine Füllwort-Verteilung („ähm“, „quasi“, „halt“…) zu messen.</p>`;
  } else {
    const maxCnt = sortedFillers[0][1] || 1;
    fillerBox.innerHTML = sortedFillers
      .map(
        ([word, cnt]) => `
        <div class="filler-bar-row">
          <strong>„${escapeHtml(word)}“</strong>
          <div class="filler-bar-track">
            <div class="filler-bar-fill" style="width:${Math.round((cnt / maxCnt) * 100)}%"></div>
          </div>
          <span>${cnt}×</span>
        </div>
      `
      )
      .join('');
  }

  $('insightsPauseSummary').innerHTML =
    trainerRecs.length === 0
      ? `<p class="text-muted mt-8">Noch keine Speaking-Trainings aufgezeichnet.</p>`
      : `
        <div class="stage-badges mt-8">
          <span class="chip chip-teal">${trainerRecs.length} Trainings absolviert</span>
          <span class="chip chip-amber">${totalPauses} Pausen ≥ 1,5 s erkannt</span>
        </div>
        <div class="recording-list mt-12">
          ${trainerRecs.slice(0, 5).map((r) => renderRecordingRowHtml(r)).join('')}
        </div>
      `;
  bindRecordingRowClicks($('insightsPauseSummary'));

  $('insightsHeatmap').innerHTML = render12WeekHeatmapHtml(state.recordings);
}

/* ==================== 7. EINSTELLUNGEN (.ICS, DRIVE, GEMINI) ==================== */

function renderSettingsView() {
  const cfg = state.config || {};
  $('inputGoogleClientId').value = cfg.googleClientId || '';
  $('inputGeminiKey').value = cfg.geminiApiKey || '';
  $('selectGeminiModel').value = cfg.geminiModel || 'gemini-2.5-flash';
  $('chkSyncKeyToDrive').checked = cfg.syncApiKeyToDrive !== false;
  $('chkDarkMode').checked = cfg.theme === 'dark';
  $('chkAutoAnalyze').checked = cfg.autoAnalyzeOnStop !== false;

  if (cfg.icsMeta) {
    $('icsStatusLabel').textContent = `Aktiv: ${cfg.icsMeta.fileName} (${state.schedule.length} Termine im Semesterfenster)`;
  } else {
    $('icsStatusLabel').textContent = 'Noch keine .ics-Datei importiert.';
  }

  renderIcsMappingTable();
}

function renderIcsMappingTable() {
  const box = $('icsMappingContainer');
  if (!box) return;
  if (state.schedule.length === 0) {
    box.innerHTML = '';
    return;
  }

  // Eindeutige Veranstaltungsnamen gruppieren
  const bySummary = new Map();
  for (const ev of state.schedule) {
    if (!bySummary.has(ev.summary)) {
      bySummary.set(ev.summary, ev.moduleId || '');
    }
  }

  const rows = [...bySummary.entries()].slice(0, 20);
  box.innerHTML = `
    <p class="text-muted mb-12"><strong>Verknüpfung erkannter Kalender-Vorlesungen mit deinen Modul-Ordnern:</strong></p>
    ${rows
      .map(
        ([sum, modId]) => `
        <div class="ics-map-row">
          <span>📅 ${escapeHtml(sum)}</span>
          <select class="select-compact ics-mod-mapper" data-summary="${escapeHtml(sum)}">
            <option value="">— Kein Modul zugeordnet —</option>
            ${state.modules
              .map(
                (m) =>
                  `<option value="${escapeHtml(m.id)}" ${m.id === modId ? 'selected' : ''}>${escapeHtml(m.name)}</option>`
              )
              .join('')}
          </select>
        </div>
      `
      )
      .join('')}
  `;

  box.querySelectorAll('.ics-mod-mapper').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const targetSummary = sel.dataset.summary;
      const chosenModId = sel.value;
      const updated = state.schedule.map((ev) =>
        ev.summary === targetSummary ? { ...ev, moduleId: chosenModId, manualLock: true } : ev
      );
      await replaceScheduleEvents(updated);
      await reloadDataFromDB();
      renderHomeView();
      scheduleBackgroundSync();
      showToast(`Kalender-Serie „${targetSummary}“ verknüpft!`);
    });
  });
}

/* ==================== MODUL-MODAL ==================== */

function openModuleModal(existingMod = null) {
  $('moduleModalTitle').textContent = existingMod ? 'Modul bearbeiten' : 'Neues Modul anlegen';
  $('modModalId').value = existingMod ? existingMod.id : '';
  $('modModalName').value = existingMod ? existingMod.name : '';
  $('modModalCode').value = existingMod ? existingMod.shortCode || '' : '';
  $('modModalColor').value = existingMod ? existingMod.color || '#1E6B60' : '#1E6B60';
  $('modModalCurrentPage').value = existingMod ? existingMod.currentPage || 0 : 0;
  $('modModalTotalPages').value = existingMod ? existingMod.totalPages || 140 : 140;
  $('modModalKeywords').value = existingMod ? existingMod.keywords || '' : '';

  $('btnDeleteModuleModal').classList.toggle('hidden', !existingMod);
  $('moduleModalBackdrop').classList.remove('hidden');
}

function closeModuleModal() {
  $('moduleModalBackdrop').classList.add('hidden');
}

/* ==================== UI EVENT BINDINGS ==================== */

function bindUiEvents() {
  // Hauptnavigation
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('btnMobileMenu').addEventListener('click', openMobileSidebar);
  $('sidebarBackdrop').addEventListener('click', closeMobileSidebar);
  $('btnMobileQuickRec').addEventListener('click', () => switchView('notetaker'));
  $('btnSidebarRecord').addEventListener('click', () => switchView('notetaker'));

  // Theme Toggle
  $('btnThemeToggle').addEventListener('click', async () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    state.config = await saveConfig({ theme: next });
    scheduleBackgroundSync();
  });

  // Sidebar Sync-Status Klick
  $('btnSidebarSyncStatus').addEventListener('click', async () => {
    if (isDriveConnected() && navigator.onLine) {
      showToast('Synchronisiere mit Google Drive…');
      await syncWithGoogleDrive().then(() => reloadAndRender()).catch((e) => showToast(e.message));
    } else {
      switchView('settings');
    }
  });

  // Startseite Events
  $('btnBannerGoSettings').addEventListener('click', () => switchView('settings'));
  $('btnHomeSyncNow').addEventListener('click', async () => {
    if (!isDriveConnected()) {
      switchView('settings');
      showToast('Verbinde einmalig dein Google Drive unter Einstellungen.');
      return;
    }
    try {
      await syncWithGoogleDrive();
      await reloadAndRender();
      showToast('Google Drive ist auf dem neuesten Stand!');
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btnImportAudioHome').addEventListener('click', () => {
    state.audioImportTargetModuleId = null;
    $('hiddenAudioImport').value = '';
    $('hiddenAudioImport').click();
  });

  $('hiddenAudioImport').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) handleAudioFileImport(f);
  });

  $('hiddenScriptPdfInput').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) handleScriptPdfSelected(f);
  });

  $('homeBriefingModuleSelect').addEventListener('change', () => {
    $('homeBriefingModuleSelect').dataset.userChanged = '1';
    renderUpcomingAndBriefingCard();
  });

  $('btnGenerateBriefing').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const mod = state.modules.find((m) => m.id === $('homeBriefingModuleSelect').value) || state.modules[0];
    if (!mod) return;

    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = 'Gemini liest die nächsten 10–15 Skript-Seiten…';
    try {
      const nextEv = getNextUpcomingEvents().find((ev) => ev.moduleId === mod.id) || null;
      const briefing = await generatePreLectureBriefing(mod, nextEv);
      mod.briefing = briefing;
      mod.isStarterSeed = false;
      await putModule(mod);
      await reloadDataFromDB();
      renderUpcomingAndBriefingCard();
      scheduleBackgroundSync();
      showToast('2-Minuten-Briefing erstellt!');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  $('btnStartUpcomingLecture').addEventListener('click', () => {
    const modId = $('homeBriefingModuleSelect').value;
    if (modId) $('ntModule').value = modId;
    setNotetakerMode('lecture');
    switchView('notetaker');
  });

  $('cardQuickLecture').addEventListener('click', () => {
    setNotetakerMode('lecture');
    switchView('notetaker');
  });

  $('cardQuickTrainer').addEventListener('click', () => {
    setNotetakerMode('speaking_trainer');
    switchView('notetaker');
  });

  $('homeFilterTabs').querySelectorAll('.pill-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $('homeFilterTabs').querySelectorAll('.pill-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      state.homeFilter = tab.dataset.filter;
      renderHomeRecordingsFeed();
    });
  });

  // Notetaker Events
  $('ntModeSwitch').querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => setNotetakerMode(btn.dataset.mode));
  });

  $('ntModule').addEventListener('change', updateNotetakerHints);
  $('btnQuickAddModule').addEventListener('click', () => openModuleModal(null));
  $('ntLiveToggle').addEventListener('change', (e) => recorder?.setLiveTranscribe(e.target.checked));

  $('btnStartRecording').addEventListener('click', handleStartRecording);
  $('btnPauseRecording').addEventListener('click', () => recorder?.togglePause());
  $('btnStopAndAnalyze').addEventListener('click', () => handleStopRecording(true));
  $('btnStopAudioOnly').addEventListener('click', () => handleStopRecording(false));

  // Notetaker Live-Workspace Tabs (Notizen / S-Pen / Live-Vorschau)
  $('ntWorkspaceTabs').querySelectorAll('.pill-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $('ntWorkspaceTabs').querySelectorAll('.pill-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      ['notes', 'spen', 'live'].forEach((k) => {
        $(`wtab-${k}`).classList.toggle('hidden', k !== tab.dataset.wtab);
      });
      if (tab.dataset.wtab === 'spen') {
        setTimeout(() => sketchPad?.resizeIfNeeded(), 30);
      }
    });
  });

  $('ntLiveNotes').addEventListener('input', queueLiveNotesAutosave);

  $('btnInsertTimestamp').addEventListener('click', () => {
    const stamp = `[${formatDuration(recorder?.getElapsedSeconds() || 0)}] `;
    insertAtTextarea($('ntLiveNotes'), stamp);
  });

  $('btnInsertExamHint').addEventListener('click', () => {
    const stamp = `\n⭐ [${formatDuration(recorder?.getElapsedSeconds() || 0)}] KLAUSUR-HINWEIS: `;
    insertAtTextarea($('ntLiveNotes'), stamp);
  });

  // S-Pen Toolbar
  $('spenColors').querySelectorAll('.swatch').forEach((sw) => {
    sw.addEventListener('click', () => {
      $('spenColors').querySelectorAll('.swatch').forEach((s) => s.classList.remove('active'));
      sw.classList.add('active');
      sketchPad?.setColor(sw.dataset.color);
    });
  });
  $('btnSpenEraser').addEventListener('click', () => sketchPad?.setEraser(true));
  $('btnSpenClear').addEventListener('click', () => sketchPad?.clear());
  $('chkSpenOnly').addEventListener('change', (e) => sketchPad?.setPenOnly(e.target.checked));

  // Module & Modul-Detail Events
  $('btnNewModuleModal').addEventListener('click', () => openModuleModal(null));
  $('btnBackToModules').addEventListener('click', () => switchView('modules'));
  $('btnEditCurrentModule').addEventListener('click', () => {
    const mod = state.modules.find((m) => m.id === state.activeModuleId);
    if (mod) openModuleModal(mod);
  });
  $('btnRecordInModule').addEventListener('click', () => {
    if (state.activeModuleId) $('ntModule').value = state.activeModuleId;
    setNotetakerMode('lecture');
    updateNotetakerHints();
    switchView('notetaker');
  });

  $('moduleDetailTabs').querySelectorAll('.pill-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $('moduleDetailTabs').querySelectorAll('.pill-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      ['lectures', 'master', 'chat'].forEach((k) => {
        $(`mtab-${k}`).classList.toggle('hidden', k !== tab.dataset.mtab);
      });
    });
  });

  $('btnJumpModuleFormulas').addEventListener('click', () => {
    state.selectedFormulaModuleId = state.activeModuleId;
    switchView('formulas');
  });
  $('btnJumpModuleExams').addEventListener('click', () => {
    state.selectedExamModuleId = state.activeModuleId;
    switchView('exams');
  });

  $('btnDownloadMasterMd').addEventListener('click', () => {
    const mod = state.modules.find((m) => m.id === state.activeModuleId);
    if (!mod) return;
    const md = buildMasterMarkdown(mod);
    downloadTextFile(`Master_Skript_${mod.name.replace(/\s+/g, '_')}.md`, md, 'text/markdown');
  });
  $('btnPrintMasterPdf').addEventListener('click', () => window.print());

  // Modul-Kontext-Chat absenden
  $('formModuleChat').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('inputModuleChat').value.trim();
    const mod = state.modules.find((m) => m.id === state.activeModuleId);
    if (!q || !mod) return;

    $('inputModuleChat').value = '';
    mod.chatHistory = [...(mod.chatHistory || []), { role: 'user', content: q }];
    renderChatHistory($('moduleChatMessages'), mod.chatHistory, '');

    try {
      const modRecs = state.recordings.filter((r) => r.moduleId === mod.id);
      const answer = await askContextChat({
        question: q,
        chatHistory: mod.chatHistory,
        moduleObj: mod,
        allModuleRecordings: modRecs
      });
      mod.chatHistory.push({ role: 'assistant', content: answer });
      mod.isStarterSeed = false;
      await putModule(mod);
      renderChatHistory($('moduleChatMessages'), mod.chatHistory, '');
      scheduleBackgroundSync();
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btnClearModuleChat').addEventListener('click', async () => {
    const mod = state.modules.find((m) => m.id === state.activeModuleId);
    if (!mod) return;
    mod.chatHistory = [];
    await putModule(mod);
    renderChatHistory($('moduleChatMessages'), [], 'Chatverlauf geleert.');
  });

  // Vorlesungs-Detail Events
  $('btnBackFromRecording').addEventListener('click', () => {
    switchView(state.previousView || 'home');
  });

  $('btnReanalyzeRecording').addEventListener('click', () => {
    if (state.activeRecordingId) runGeminiAnalysisOnRecording(state.activeRecordingId);
  });

  $('btnDeleteRecording').addEventListener('click', async () => {
    if (!state.activeRecordingId) return;
    if (!confirm('Diese Aufnahme inklusive Transkript wirklich löschen?')) return;
    await deleteRecording(state.activeRecordingId);
    state.activeRecordingId = null;
    await reloadDataFromDB();
    renderAll();
    scheduleBackgroundSync();
    switchView('home');
  });

  $('audioSpeedPills').querySelectorAll('.speed-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('audioSpeedPills').querySelectorAll('.speed-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      $('recAudioPlayer').playbackRate = Number(btn.dataset.rate || 1);
    });
  });

  $('recDetailTabs').querySelectorAll('.pill-tab').forEach((tab) => {
    tab.addEventListener('click', () => activateRecordingDetailTab(tab.dataset.rtab));
  });

  // Vorlesungs-Kontext-Chat absenden
  $('formRecChat').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('inputRecChat').value.trim();
    const rec = state.recordings.find((r) => r.id === state.activeRecordingId);
    if (!q || !rec) return;

    $('inputRecChat').value = '';
    rec.chatHistory = [...(rec.chatHistory || []), { role: 'user', content: q }];
    renderChatHistory($('recChatMessages'), rec.chatHistory, '');

    try {
      const mod = rec.moduleId ? await getModule(rec.moduleId) : null;
      const answer = await askContextChat({
        question: q,
        chatHistory: rec.chatHistory,
        moduleObj: mod,
        recordingObj: rec
      });
      rec.chatHistory.push({ role: 'assistant', content: answer });
      await putRecording(rec);
      renderChatHistory($('recChatMessages'), rec.chatHistory, '');
      scheduleBackgroundSync();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Klausur-Trainer & S-Pen Lösungs-Upload Events
  $('btnGenerateExam').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const mod = state.modules.find((m) => m.id === state.selectedExamModuleId) || state.modules[0];
    if (!mod) return;

    btn.disabled = true;
    $('examStatusHint').textContent = 'Gemini generiert Aufgaben & Musterlösungen…';
    try {
      const modRecs = state.recordings.filter((r) => r.moduleId === mod.id);
      const examSet = await generateExamTasks({
        moduleObj: mod,
        moduleRecordings: modRecs,
        scope: $('examScopeSelect').value,
        examType: $('examTypeSelect').value,
        focusTopic: $('examTopicFocus').value.trim(),
        onProgress: (msg) => { $('examStatusHint').textContent = msg; }
      });

      mod.examSets = [{ ...examSet, createdAt: Date.now() }, ...(mod.examSets || []).slice(0, 4)];
      mod.isStarterSeed = false;
      await putModule(mod);
      await reloadDataFromDB();
      renderExamsView();
      scheduleBackgroundSync();
      $('examStatusHint').textContent = '';
      showToast('Übungsaufgaben erstellt!');
    } catch (err) {
      $('examStatusHint').textContent = '';
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $('btnPickSolutionFile').addEventListener('click', () => $('inputSolutionFile').click());
  $('btnTakeSolutionPhoto').addEventListener('click', () => $('inputSolutionCamera').click());

  const onSolutionPicked = (file) => {
    if (!file) return;
    state.pendingSolutionFile = file;
    $('solutionFileLabel').innerHTML = `✅ Ausgewählt: <strong>${escapeHtml(file.name)}</strong> (${formatBytes(file.size)})`;
    $('btnGradeSolution').disabled = false;
  };

  $('inputSolutionFile').addEventListener('change', (e) => onSolutionPicked(e.target.files?.[0]));
  $('inputSolutionCamera').addEventListener('change', (e) => onSolutionPicked(e.target.files?.[0]));

  const dz = $('solutionDropzone');
  dz.addEventListener('dragover', (e) => { e.preventDefault(); });
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files?.[0]) onSolutionPicked(e.dataTransfer.files[0]);
  });

  $('btnGradeSolution').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const mod = state.modules.find((m) => m.id === state.selectedExamModuleId) || state.modules[0];
    const latestSet = mod?.examSets?.[0];
    if (!state.pendingSolutionFile || !mod || !latestSet) return;

    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = 'Gemini prüft deinen Rechenweg Schritt für Schritt…';
    try {
      const grading = await gradeHandwrittenSolution({
        solutionBlob: state.pendingSolutionFile,
        solutionMimeType: state.pendingSolutionFile.type,
        solutionFileName: state.pendingSolutionFile.name,
        examSet: latestSet,
        selectedTaskNumber: $('gradeTaskNumberSelect').value || null,
        moduleObj: mod
      });

      latestSet.lastGrading = grading;
      await putModule(mod);
      await reloadDataFromDB();
      renderExamGradingResult(grading);
      scheduleBackgroundSync();
      showToast('Rechenweg-Korrektur fertig!');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // Formelsammlung Events
  $('formulaSearchInput').addEventListener('input', renderFormulasView);
  $('btnPrintFormulas').addEventListener('click', () => window.print());

  $('btnExtractFormulas').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const mod = state.modules.find((m) => m.id === state.selectedFormulaModuleId) || state.modules[0];
    if (!mod) return;

    btn.disabled = true;
    $('formulaStatusHint').textContent = 'Gemini extrahiert Formeln, Einheiten & Klausur-Fallen aus Skript & Transkripten…';
    try {
      const modRecs = state.recordings.filter((r) => r.moduleId === mod.id);
      const formulas = await extractModuleFormulas({
        moduleObj: mod,
        moduleRecordings: modRecs,
        scope: $('formulaScopeSelect').value,
        onProgress: (msg) => { $('formulaStatusHint').textContent = msg; }
      });

      mod.formulas = formulas;
      mod.isStarterSeed = false;
      await putModule(mod);
      await reloadDataFromDB();
      renderFormulasView();
      scheduleBackgroundSync();
      $('formulaStatusHint').textContent = `${formulas.length} Formeln erfolgreich mit KaTeX gerendert.`;
      showToast(`${formulas.length} Formeln extrahiert!`);
    } catch (err) {
      $('formulaStatusHint').textContent = '';
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Einstellungen Events
  $('btnConnectDrive').addEventListener('click', async () => {
    try {
      const clientId = $('inputGoogleClientId').value.trim();
      state.config = await saveConfig({ googleClientId: clientId });
      await connectGoogleDrive(true);
      showToast('Google Drive verbunden — starte Synchronisation…');
      await syncWithGoogleDrive();
      await reloadAndRender();
      showToast('Alle Daten mit LectureFlow_Data/ abgeglichen!');
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btnSyncDriveManual').addEventListener('click', async () => {
    try {
      const clientId = $('inputGoogleClientId').value.trim();
      if (clientId && clientId !== state.config.googleClientId) {
        state.config = await saveConfig({ googleClientId: clientId });
      }
      if (!isDriveConnected()) {
        await connectGoogleDrive(true);
      }
      await syncWithGoogleDrive();
      await reloadAndRender();
      showToast('Synchronisation mit Google Drive abgeschlossen!');
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btnDisconnectDrive').addEventListener('click', () => {
    disconnectGoogleDrive();
    renderSettingsView();
    showToast('Google Drive getrennt — lokaler Offline-Puffer bleibt erhalten.');
  });

  $('btnToggleKeyVis').addEventListener('click', () => {
    const inp = $('inputGeminiKey');
    const isPw = inp.type === 'password';
    inp.type = isPw ? 'text' : 'password';
    $('btnToggleKeyVis').textContent = isPw ? 'Verbergen' : 'Anzeigen';
  });

  $('btnSaveApiSettings').addEventListener('click', async () => {
    state.config = await saveConfig({
      googleClientId: $('inputGoogleClientId').value.trim(),
      geminiApiKey: $('inputGeminiKey').value.trim(),
      geminiModel: $('selectGeminiModel').value,
      syncApiKeyToDrive: $('chkSyncKeyToDrive').checked
    });
    $('apiSaveFeedback').textContent = '✓ Gespeichert!';
    setTimeout(() => { $('apiSaveFeedback').textContent = ''; }, 2500);
    renderAll();
    scheduleBackgroundSync();
    showToast('KI- & Cloud-Einstellungen gespeichert!');
  });

  $('btnUploadIcs').addEventListener('click', () => {
    $('hiddenIcsInput').value = '';
    $('hiddenIcsInput').click();
  });

  $('hiddenIcsInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const events = parseIcsCalendar(text, state.modules);
      await replaceScheduleEvents(events);
      await putFile({
        id: 'file_schedule_ics',
        blob: file,
        mimeType: 'text/calendar',
        fileName: file.name,
        kind: 'ics',
        parentId: 'schedule',
        driveFileId: null
      });
      state.config = await saveConfig({
        icsMeta: {
          fileName: file.name,
          importedAt: Date.now(),
          eventCount: events.length
        }
      });
      await reloadDataFromDB();
      renderAll();
      scheduleBackgroundSync();
      showToast(`${events.length} Vorlesungstermine aus „${file.name}“ importiert!`);
    } catch (err) {
      showToast(`ICS-Import fehlgeschlagen: ${err.message}`);
    }
  });

  $('chkDarkMode').addEventListener('change', async (e) => {
    const theme = e.target.checked ? 'dark' : 'light';
    applyTheme(theme);
    state.config = await saveConfig({ theme });
    scheduleBackgroundSync();
  });

  $('chkAutoAnalyze').addEventListener('change', async (e) => {
    state.config = await saveConfig({ autoAnalyzeOnStop: e.target.checked });
  });

  $('btnExportBackup').addEventListener('click', async () => {
    const json = await exportLocalBackupJson();
    downloadTextFile(`LectureFlow_Backup_${new Date().toISOString().slice(0, 10)}.json`, json, 'application/json');
  });

  $('btnImportBackup').addEventListener('click', () => {
    $('hiddenBackupImport').value = '';
    $('hiddenBackupImport').click();
  });

  $('hiddenBackupImport').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const txt = await file.text();
      await importLocalBackupJson(txt);
      await reloadAndRender();
      scheduleBackgroundSync();
      showToast('Backup erfolgreich eingespielt!');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Modul-Modal Events
  $('btnCloseModuleModal').addEventListener('click', closeModuleModal);
  $('btnCancelModuleModal').addEventListener('click', closeModuleModal);

  $('formModuleModal').addEventListener('submit', async (e) => {
    e.preventDefault();
    const existingId = $('modModalId').value;
    const existing = existingId ? await getModule(existingId) : null;

    const name = $('modModalName').value.trim();
    if (!name) return;

    const modRecord = {
      ...(existing || {
        id: `mod_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        statusQuoTopic: 'Noch keine Vorlesung abgeglichen',
        scriptFileId: null,
        scriptFileName: null,
        scriptMimeType: null,
        scriptSize: 0,
        scriptDriveFileId: null,
        geminiScriptUri: null,
        geminiScriptExpiry: 0,
        driveFolderId: null,
        masterSummary: [],
        formulas: [],
        examSets: [],
        chatHistory: [],
        briefing: null
      }),
      name,
      shortCode: $('modModalCode').value.trim() || name.slice(0, 3).toUpperCase(),
      color: $('modModalColor').value || '#1E6B60',
      currentPage: Math.max(0, Number($('modModalCurrentPage').value || 0)),
      totalPages: Math.max(1, Number($('modModalTotalPages').value || 140)),
      keywords: $('modModalKeywords').value.trim(),
      isStarterSeed: false
    };

    await putModule(modRecord);

    // Stundenplan-Verknüpfung mit neuen Keywords aktualisieren
    if (state.schedule.length > 0) {
      const allMods = await getAllModules();
      const relinked = relinkScheduleToModules(state.schedule, allMods);
      await replaceScheduleEvents(relinked);
    }

    closeModuleModal();
    await reloadDataFromDB();
    renderAll();
    scheduleBackgroundSync();
    showToast(`Modul „${modRecord.name}“ gespeichert!`);
  });

  $('btnDeleteModuleModal').addEventListener('click', async () => {
    const id = $('modModalId').value;
    if (!id) return;
    if (!confirm('Dieses Modul wirklich löschen? Vorhandene Aufnahmen bleiben erhalten.')) return;
    await deleteModule(id);
    closeModuleModal();
    await reloadDataFromDB();
    renderAll();
    scheduleBackgroundSync();
    switchView('modules');
  });
}

/* ==================== KLEINE HELFER ==================== */

function setNotetakerMode(mode) {
  state.notetakerMode = mode === 'speaking_trainer' ? 'speaking_trainer' : 'lecture';
  $('ntModeSwitch').querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.notetakerMode);
  });
  waveform?.setMode(state.notetakerMode);
  updateNotetakerHints();
}

function insertAtTextarea(ta, snippet) {
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, start) + snippet + ta.value.slice(end);
  ta.focus();
  ta.selectionStart = ta.selectionEnd = start + snippet.length;
  queueLiveNotesAutosave();
}

function buildMasterMarkdown(mod) {
  const header = `# Master-Zusammenfassung: ${mod.name}\nStatus Quo: Seite ${mod.currentPage || 0} von ${mod.totalPages || '?'}\n\n---\n\n`;
  const body = (mod.masterSummary || [])
    .map(
      (e) =>
        `## ${e.date} — ${e.title}\n**${e.pageBadge || ''}**\n\n### 3 Kernaussagen\n${(e.takeaways || [])
          .map((t, i) => `${i + 1}. ${t}`)
          .join('\n')}\n\n${e.summary || ''}\n${
          e.oralAdditions?.length
            ? `\n### Mündliche Dozenten-Ergänzungen\n${e.oralAdditions.map((o) => `- ${o}`).join('\n')}\n`
            : ''
        }`
    )
    .join('\n\n---\n\n');
  return header + (body || '_Noch keine Einträge._');
}

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function isSameDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function isTomorrow(d) {
  const t = new Date();
  t.setDate(t.getDate() + 1);
  return isSameDay(d, t);
}

function showToast(msg) {
  const stack = $('toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 3800);
}

document.addEventListener('DOMContentLoaded', () => {
  initApp().catch((err) => console.error('[LectureFlow Boot Error]', err));
});
