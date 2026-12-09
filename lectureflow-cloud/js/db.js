/*
 * LectureFlow Cloud — IndexedDB Offline-Puffer & lokaler Datenspeicher
 * Speichert Module, Skript-PDFs, Aufnahmen, alle 3-Sekunden-Audio-Chunks (Crash-Recovery),
 * Stundenplan (.ics) und Sync-Metadaten lokal für 100 % Offline-Sicherheit im Hörsaal.
 */

const DB_NAME = 'LectureFlowCloudDB';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('modules')) {
        const modStore = db.createObjectStore('modules', { keyPath: 'id' });
        modStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('recordings')) {
        const recStore = db.createObjectStore('recordings', { keyPath: 'id' });
        recStore.createIndex('moduleId', 'moduleId', { unique: false });
        recStore.createIndex('date', 'date', { unique: false });
      }
      if (!db.objectStoreNames.contains('files')) {
        db.createObjectStore('files', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('audio_chunks')) {
        const chunkStore = db.createObjectStore('audio_chunks', { keyPath: 'chunkKey' });
        chunkStore.createIndex('sessionId', 'sessionId', { unique: false });
      }
      if (!db.objectStoreNames.contains('active_sessions')) {
        db.createObjectStore('active_sessions', { keyPath: 'sessionId' });
      }
      if (!db.objectStoreNames.contains('schedule')) {
        const schedStore = db.createObjectStore('schedule', { keyPath: 'id' });
        schedStore.createIndex('startIso', 'startIso', { unique: false });
      }
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  return dbPromise;
}

async function txRequest(storeName, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    try {
      const req = fn(store, tx);
      if (req && typeof req.onsuccess !== 'undefined') {
        req.onsuccess = () => { result = req.result; };
        req.onerror = () => reject(req.error);
      } else {
        result = req;
      }
    } catch (err) {
      reject(err);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
  });
}

/* ==================== SETTINGS & CONFIG ==================== */

const DEFAULT_CONFIG = {
  geminiApiKey: '',
  geminiModel: 'gemini-2.5-flash',
  syncApiKeyToDrive: true,
  googleClientId: '',
  theme: 'light',
  autoAnalyzeOnStop: true,
  voiceFilter: 'smart',
  palmRejectionPenOnly: false,
  icsMeta: null,
  lastDriveSyncAt: null,
  configUpdatedAt: 0,
  tombstones: {
    modules: {},
    recordings: {}
  }
};

export async function getConfig() {
  const row = await txRequest('settings', 'readonly', (s) => s.get('app_config'));
  const saved = row ? row.value : {};
  return {
    ...DEFAULT_CONFIG,
    ...saved,
    tombstones: {
      modules: { ...(saved?.tombstones?.modules || {}) },
      recordings: { ...(saved?.tombstones?.recordings || {}) }
    }
  };
}

export async function saveConfig(partial, bumpTimestamp = true) {
  const current = await getConfig();
  const next = {
    ...current,
    ...partial,
    configUpdatedAt: bumpTimestamp ? Date.now() : (partial.configUpdatedAt ?? current.configUpdatedAt)
  };
  await txRequest('settings', 'readwrite', (s) => s.put({ key: 'app_config', value: next }));
  return next;
}

/* ==================== MODULES (FÄCHER & SKRIPTE) ==================== */

export async function getAllModules() {
  const list = await txRequest('modules', 'readonly', (s) => s.getAll());
  return (list || []).sort((a, b) => (a.name || '').localeCompare(b.name || '', 'de'));
}

export async function getModule(id) {
  if (!id) return null;
  return txRequest('modules', 'readonly', (s) => s.get(id));
}

export async function putModule(mod, markDirty = true) {
  const record = {
    ...mod,
    updatedAt: markDirty ? Date.now() : (mod.updatedAt || Date.now()),
    syncDirty: markDirty ? true : Boolean(mod.syncDirty)
  };
  await txRequest('modules', 'readwrite', (s) => s.put(record));
  return record;
}

export async function deleteModule(id) {
  const mod = await getModule(id);
  if (mod?.scriptFileId) {
    await deleteFile(mod.scriptFileId).catch(() => {});
  }
  await txRequest('modules', 'readwrite', (s) => s.delete(id));
  const cfg = await getConfig();
  cfg.tombstones.modules[id] = Date.now();
  await saveConfig({ tombstones: cfg.tombstones });
}

export async function ensureStarterModules() {
  const existing = await getAllModules();
  const cfg = await getConfig();
  if (existing.length > 0 || Object.keys(cfg.tombstones.modules).length > 0 || cfg.lastDriveSyncAt) {
    return existing;
  }

  const starters = [
    {
      id: 'mod_tm1',
      name: 'Technische Mechanik 1',
      shortCode: 'TM1',
      color: '#1E6B60',
      professor: '',
      keywords: 'mechanik, tm1, statik',
      totalPages: 140,
      currentPage: 0,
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
      briefing: null,
      isStarterSeed: true,
      updatedAt: 1,
      syncDirty: false
    },
    {
      id: 'mod_mathe1',
      name: 'Mathematik 1',
      shortCode: 'MA1',
      color: '#2563EB',
      professor: '',
      keywords: 'mathematik, mathe, analysis, lineare algebra',
      totalPages: 160,
      currentPage: 0,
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
      briefing: null,
      isStarterSeed: true,
      updatedAt: 1,
      syncDirty: false
    },
    {
      id: 'mod_fertigung',
      name: 'Fertigungslehre',
      shortCode: 'FTL',
      color: '#D97706',
      professor: '',
      keywords: 'fertigung, fertigungslehre, werkstoff, produktion',
      totalPages: 120,
      currentPage: 0,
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
      briefing: null,
      isStarterSeed: true,
      updatedAt: 1,
      syncDirty: false
    }
  ];

  for (const mod of starters) {
    await txRequest('modules', 'readwrite', (s) => s.put(mod));
  }
  return starters;
}

/* ==================== RECORDINGS (VORLESUNGEN & SPEAKING) ==================== */

export async function getAllRecordings() {
  const list = await txRequest('recordings', 'readonly', (s) => s.getAll());
  return (list || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function getRecording(id) {
  if (!id) return null;
  return txRequest('recordings', 'readonly', (s) => s.get(id));
}

export async function putRecording(rec, markDirty = true) {
  const record = {
    ...rec,
    updatedAt: markDirty ? Date.now() : (rec.updatedAt || Date.now()),
    syncDirty: markDirty ? true : Boolean(rec.syncDirty)
  };
  await txRequest('recordings', 'readwrite', (s) => s.put(record));
  return record;
}

export async function deleteRecording(id) {
  const rec = await getRecording(id);
  if (rec?.audioFileId) {
    await deleteFile(rec.audioFileId).catch(() => {});
  }
  await txRequest('recordings', 'readwrite', (s) => s.delete(id));
  const cfg = await getConfig();
  cfg.tombstones.recordings[id] = Date.now();
  await saveConfig({ tombstones: cfg.tombstones });
}

/* ==================== BINARY FILES (PDFs, AUDIO, SOLUTIONS, ICS) ==================== */

export async function putFile(fileRecord) {
  const rec = {
    ...fileRecord,
    size: fileRecord.blob ? fileRecord.blob.size : (fileRecord.size || 0),
    updatedAt: fileRecord.updatedAt || Date.now()
  };
  await txRequest('files', 'readwrite', (s) => s.put(rec));
  return rec;
}

export async function getFile(id) {
  if (!id) return null;
  return txRequest('files', 'readonly', (s) => s.get(id));
}

export async function getAllFilesMeta() {
  const all = await txRequest('files', 'readonly', (s) => s.getAll());
  return (all || []).map(({ blob, ...meta }) => ({
    ...meta,
    hasLocalBlob: Boolean(blob)
  }));
}

export async function deleteFile(id) {
  if (!id) return;
  await txRequest('files', 'readwrite', (s) => s.delete(id));
}

/* ==================== 3-SEKUNDEN AUDIO-CHUNKS (OFFLINE CRASH BUFFER) ==================== */

export async function startActiveRecordingSession(sessionId, meta) {
  await txRequest('active_sessions', 'readwrite', (s) =>
    s.put({
      sessionId,
      meta: {
        ...meta,
        startedAt: meta.startedAt || Date.now(),
        lastChunkAt: Date.now()
      }
    })
  );
}

export async function saveAudioChunk(sessionId, index, blob, mimeType, extraMeta = {}) {
  const chunkKey = `${sessionId}_${String(index).padStart(6, '0')}`;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['audio_chunks', 'active_sessions'], 'readwrite');
    tx.objectStore('audio_chunks').put({
      chunkKey,
      sessionId,
      index,
      blob,
      mimeType,
      timestamp: Date.now()
    });
    const sessStore = tx.objectStore('active_sessions');
    const getReq = sessStore.get(sessionId);
    getReq.onsuccess = () => {
      if (getReq.result) {
        sessStore.put({
          sessionId,
          meta: {
            ...getReq.result.meta,
            ...extraMeta,
            lastChunkAt: Date.now(),
            chunkCount: index + 1
          }
        });
      }
    };
    tx.oncomplete = () => resolve(chunkKey);
    tx.onerror = () => reject(tx.error);
  });
}

export async function updateActiveSessionNotes(sessionId, patch) {
  const existing = await txRequest('active_sessions', 'readonly', (s) => s.get(sessionId));
  if (!existing) return;
  await txRequest('active_sessions', 'readwrite', (s) =>
    s.put({
      sessionId,
      meta: {
        ...existing.meta,
        ...patch,
        lastNotesSavedAt: Date.now()
      }
    })
  );
}

export async function assembleAndClearSessionChunks(sessionId, fallbackMime = 'audio/webm') {
  const db = await openDB();
  const chunks = await new Promise((resolve, reject) => {
    const tx = db.transaction('audio_chunks', 'readonly');
    const idx = tx.objectStore('audio_chunks').index('sessionId');
    const req = idx.getAll(IDBKeyRange.only(sessionId));
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });

  chunks.sort((a, b) => a.index - b.index);
  const mimeType = chunks[0]?.mimeType || fallbackMime;
  const blob = chunks.length > 0 ? new Blob(chunks.map((c) => c.blob), { type: mimeType }) : null;

  await clearSessionChunks(sessionId);
  return { blob, mimeType, chunkCount: chunks.length };
}

export async function clearSessionChunks(sessionId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['audio_chunks', 'active_sessions'], 'readwrite');
    tx.objectStore('active_sessions').delete(sessionId);
    const chunkStore = tx.objectStore('audio_chunks');
    const idx = chunkStore.index('sessionId');
    const cursorReq = idx.openKeyCursor(IDBKeyRange.only(sessionId));
    cursorReq.onsuccess = (e) => {
      const cursor = e.target.result;
      if (cursor) {
        chunkStore.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function recoverInterruptedSessions() {
  const sessions = await txRequest('active_sessions', 'readonly', (s) => s.getAll());
  if (!sessions || sessions.length === 0) return [];

  const recovered = [];
  for (const sess of sessions) {
    const { sessionId, meta } = sess;
    const { blob, mimeType, chunkCount } = await assembleAndClearSessionChunks(
      sessionId,
      meta?.mimeType || 'audio/webm'
    );
    if (!blob || blob.size === 0 || chunkCount === 0) continue;

    const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('ogg') ? 'ogg' : 'webm';
    const recId = `rec_${sessionId}`;
    const audioFileId = `file_audio_${sessionId}`;
    const startedDate = new Date(meta.startedAt || Date.now());
    const dateStr = startedDate.toISOString().slice(0, 10);

    await putFile({
      id: audioFileId,
      blob,
      mimeType,
      fileName: `${recId}.${ext}`,
      kind: 'audio',
      parentId: recId,
      driveFileId: null
    });

    const durationEst = meta.durationSec || chunkCount * 3;
    const rec = await putRecording({
      id: recId,
      title: `${meta.title || 'Wiederhergestellte Vorlesung'} (Notfall-Puffer)`,
      mode: meta.mode || 'lecture',
      moduleId: meta.moduleId || '',
      moduleName: meta.moduleName || 'Allgemein',
      date: dateStr,
      createdAt: meta.startedAt || Date.now(),
      durationSec: durationEst,
      audioSource: meta.audioSource || 'mic',
      voiceFilter: meta.voiceFilter || 'smart',
      audioFileId,
      audioMimeType: mimeType,
      audioFileName: `${recId}.${ext}`,
      audioSize: blob.size,
      audioDriveFileId: null,
      transcriptStatus: 'audio_only',
      stepLabel: 'Aus Offline-Puffer gerettet · Bereit für Gemini',
      rawTranscript: meta.livePreviewText || '',
      cleanTranscript: '',
      keyTakeaways: [],
      structuredSummary: '',
      filteredSideTalks: 0,
      filteredFillers: 0,
      scriptMatch: null,
      speakingStats: null,
      coachFeedback: '',
      liveNotes: meta.liveNotes || '',
      sketchDataUrl: meta.sketchDataUrl || '',
      quiz: [],
      chatHistory: []
    });
    recovered.push(rec);
  }
  return recovered;
}

/* ==================== SCHEDULE (.ICS EVENTS) ==================== */

export async function getAllScheduleEvents() {
  const events = await txRequest('schedule', 'readonly', (s) => s.getAll());
  return (events || []).sort((a, b) => (a.startIso || '').localeCompare(b.startIso || ''));
}

export async function replaceScheduleEvents(events) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('schedule', 'readwrite');
    const store = tx.objectStore('schedule');
    store.clear();
    for (const ev of events) {
      store.put(ev);
    }
    tx.oncomplete = () => resolve(events.length);
    tx.onerror = () => reject(tx.error);
  });
}

/* ==================== FULL EXPORT / IMPORT BACKUP ==================== */

export async function countPendingSyncItems() {
  const [mods, recs] = await Promise.all([getAllModules(), getAllRecordings()]);
  let dirty = 0;
  for (const m of mods) if (m.syncDirty) dirty++;
  for (const r of recs) if (r.syncDirty) dirty++;
  return dirty;
}

export async function exportLocalBackupJson() {
  const [config, modules, recordings, schedule] = await Promise.all([
    getConfig(),
    getAllModules(),
    getAllRecordings(),
    getAllScheduleEvents()
  ]);
  const safeConfig = { ...config };
  return JSON.stringify(
    {
      app: 'LectureFlow Cloud',
      exportedAt: new Date().toISOString(),
      config: safeConfig,
      modules,
      recordings,
      schedule
    },
    null,
    2
  );
}

export async function importLocalBackupJson(jsonText) {
  const parsed = JSON.parse(jsonText);
  if (!parsed || (!Array.isArray(parsed.modules) && !Array.isArray(parsed.recordings))) {
    throw new Error('Ungültige LectureFlow-Backup-Datei.');
  }
  if (parsed.config) {
    const current = await getConfig();
    await saveConfig({
      ...current,
      ...parsed.config,
      geminiApiKey: parsed.config.geminiApiKey || current.geminiApiKey,
      googleClientId: parsed.config.googleClientId || current.googleClientId
    });
  }
  if (Array.isArray(parsed.modules)) {
    for (const m of parsed.modules) await putModule(m, true);
  }
  if (Array.isArray(parsed.recordings)) {
    for (const r of parsed.recordings) await putRecording(r, true);
  }
  if (Array.isArray(parsed.schedule)) {
    await replaceScheduleEvents(parsed.schedule);
  }
}
