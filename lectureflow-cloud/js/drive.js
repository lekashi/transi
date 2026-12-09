/*
 * LectureFlow Cloud — Google Drive Sync Engine (OAuth2 GIS + Drive REST API v3)
 * Scope: https://www.googleapis.com/auth/drive.file
 * Legt automatisch LectureFlow_Data/ inkl. Modul-Unterordnern an und synchronisiert
 * Skript-PDFs, Audio-Aufnahmen, Transkripte, Master-Skripte, Formelsammlungen,
 * Stundenplan (.ics) und Lernfortschritt zwischen Samsung Galaxy Tab S8 und Windows-PC.
 */

import {
  getConfig,
  saveConfig,
  getAllModules,
  putModule,
  getAllRecordings,
  putRecording,
  getFile,
  putFile,
  getAllScheduleEvents,
  replaceScheduleEvents,
  deleteModule,
  deleteRecording,
  countPendingSyncItems
} from './db.js';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ROOT_FOLDER_NAME = 'LectureFlow_Data';
const TOKEN_STORAGE_KEY = 'lf_gdrive_token_v1';

let tokenClient = null;
let accessToken = null;
let tokenExpiresAt = 0;
let isSyncing = false;
let syncQueued = false;
let statusListeners = [];

/* ==================== STATUS EVENTS ==================== */

export function onDriveStatusChange(cb) {
  statusListeners.push(cb);
}

function emitStatus(state, label, detail = '') {
  for (const cb of statusListeners) {
    try {
      cb({ state, label, detail, connected: isDriveConnected(), online: navigator.onLine });
    } catch (_) {}
  }
}

export function isDriveConnected() {
  return Boolean(accessToken && Date.now() < tokenExpiresAt - 15_000);
}

export async function refreshStatusBadge() {
  const pending = await countPendingSyncItems();
  if (!navigator.onLine) {
    emitStatus(
      'offline',
      'Offline-Puffer bereit',
      pending > 0 ? `${pending} Änderung(en) lokal gepuffert` : 'IndexedDB aktiv'
    );
    return;
  }
  if (isSyncing) {
    emitStatus('syncing', 'Synchronisiere Drive…', 'Datenabgleich läuft');
    return;
  }
  if (isDriveConnected()) {
    emitStatus(
      'connected',
      'Google Drive verbunden',
      pending > 0 ? `${pending} ausstehend` : 'LectureFlow_Data synchron'
    );
  } else {
    emitStatus(
      'local',
      'Offline-Puffer bereit',
      pending > 0 ? `${pending} lokal gespeichert` : 'Lokal in IndexedDB gesichert'
    );
  }
}

/* ==================== TOKEN PERSISTENCE & GIS INIT ==================== */

export function restoreCachedDriveSession() {
  try {
    const raw = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed.accessToken && parsed.expiresAt && Date.now() < parsed.expiresAt - 30_000) {
      accessToken = parsed.accessToken;
      tokenExpiresAt = parsed.expiresAt;
      refreshStatusBadge();
      return true;
    }
  } catch (_) {}
  return false;
}

function persistToken(token, expiresInSec) {
  accessToken = token;
  tokenExpiresAt = Date.now() + Number(expiresInSec || 3599) * 1000;
  try {
    localStorage.setItem(
      TOKEN_STORAGE_KEY,
      JSON.stringify({ accessToken, expiresAt: tokenExpiresAt })
    );
  } catch (_) {}
}

export function disconnectGoogleDrive() {
  const tok = accessToken;
  accessToken = null;
  tokenExpiresAt = 0;
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch (_) {}
  if (tok && window.google?.accounts?.oauth2?.revoke) {
    window.google.accounts.oauth2.revoke(tok, () => {});
  }
  refreshStatusBadge();
}

function loadGisScript() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-gis-client]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Google Login-Skript konnte nicht geladen werden.')), { once: true });
      return;
    }
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.defer = true;
    s.dataset.gisClient = '1';
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Google Identity Services konnte nicht geladen werden (Internetverbindung prüfen).'));
    document.head.appendChild(s);
  });
}

export async function connectGoogleDrive(interactive = true) {
  const cfg = await getConfig();
  const clientId = (cfg.googleClientId || '').trim();
  if (!clientId) {
    throw new Error('Bitte hinterlege zuerst deine Google OAuth Client-ID in den Einstellungen.');
  }
  if (!navigator.onLine) {
    throw new Error('Kein Internet — deine Daten werden sicher im lokalen IndexedDB-Puffer gespeichert.');
  }

  await loadGisScript();

  return new Promise((resolve, reject) => {
    tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (resp) => {
        if (resp.error) {
          reject(new Error(`Google OAuth Fehler: ${resp.error_description || resp.error}`));
          return;
        }
        persistToken(resp.access_token, resp.expires_in);
        refreshStatusBadge();
        resolve(resp.access_token);
      },
      error_callback: (err) => {
        reject(new Error(`Google Login abgebrochen (${err?.type || 'Popup geschlossen'}).`));
      }
    });

    tokenClient.requestAccessToken({ prompt: interactive ? '' : 'none' });
  });
}

/* ==================== LOW-LEVEL DRIVE REST v3 HELPERS ==================== */

async function driveFetch(url, options = {}) {
  if (!isDriveConnected()) {
    throw new Error('Google Drive Sitzung abgelaufen oder nicht verbunden.');
  }
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${accessToken}`);

  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    accessToken = null;
    tokenExpiresAt = 0;
    try { localStorage.removeItem(TOKEN_STORAGE_KEY); } catch (_) {}
    refreshStatusBadge();
    throw new Error('Google Drive Token abgelaufen — bitte neu verbinden.');
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Google Drive API (${res.status}): ${errText.slice(0, 220)}`);
  }
  return res;
}

function escapeDriveQuery(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function findDriveItem(name, parentId = null, mimeType = null) {
  const clauses = [
    `name = '${escapeDriveQuery(name)}'`,
    'trashed = false'
  ];
  if (parentId) clauses.push(`'${escapeDriveQuery(parentId)}' in parents`);
  if (mimeType) clauses.push(`mimeType = '${escapeDriveQuery(mimeType)}'`);

  const q = encodeURIComponent(clauses.join(' and '));
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType,modifiedTime,size)&pageSize=5`
  );
  const data = await res.json();
  return data.files?.[0] || null;
}

async function ensureFolder(name, parentId = null) {
  const safeName = sanitizeFolderName(name);
  const existing = await findDriveItem(safeName, parentId, 'application/vnd.google-apps.folder');
  if (existing) return existing.id;

  const metadata = {
    name: safeName,
    mimeType: 'application/vnd.google-apps.folder'
  };
  if (parentId) metadata.parents = [parentId];

  const res = await driveFetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(metadata)
  });
  const created = await res.json();
  return created.id;
}

function sanitizeFolderName(name) {
  return String(name || 'Unbenannt').replace(/[\\/:*?"<>|]/g, '_').trim() || 'Modul';
}

async function uploadOrUpdateJson(name, parentId, obj, knownFileId = null) {
  const jsonBlob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  return uploadOrUpdateBlob(name, parentId, jsonBlob, 'application/json', knownFileId);
}

async function uploadOrUpdateBlob(name, parentId, blob, mimeType, knownFileId = null) {
  let targetId = knownFileId;
  if (!targetId) {
    const found = await findDriveItem(name, parentId);
    if (found) targetId = found.id;
  }

  // Für größere Dateien (> 4.5 MB, z. B. Skript-PDFs & Vorlesungs-Audios): Resumable Upload
  if (blob.size > 4.5 * 1024 * 1024) {
    return uploadBlobResumable(name, parentId, blob, mimeType, targetId);
  }

  const metadata = targetId ? { name } : { name, parents: parentId ? [parentId] : undefined };
  const boundary = 'lf_drive_boundary_' + Math.random().toString(36).slice(2);
  const metaPart =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType || 'application/octet-stream'}\r\n\r\n`;
  const closePart = `\r\n--${boundary}--`;

  const body = new Blob([metaPart, blob, closePart], {
    type: `multipart/related; boundary=${boundary}`
  });

  const url = targetId
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(targetId)}?uploadType=multipart&fields=id,name`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name';

  const res = await driveFetch(url, {
    method: targetId ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  const data = await res.json();
  return data.id;
}

async function uploadBlobResumable(name, parentId, blob, mimeType, targetId = null) {
  const metadata = targetId ? { name } : { name, parents: parentId ? [parentId] : undefined };
  const initUrl = targetId
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(targetId)}?uploadType=resumable&fields=id,name`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name';

  const initRes = await driveFetch(initUrl, {
    method: targetId ? 'PATCH' : 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType || 'application/octet-stream',
      'X-Upload-Content-Length': String(blob.size)
    },
    body: JSON.stringify(metadata)
  });

  const uploadLocation = initRes.headers.get('Location');
  if (!uploadLocation) {
    throw new Error('Google Drive Resumable-Upload-URL fehlt.');
  }

  const putRes = await fetch(uploadLocation, {
    method: 'PUT',
    headers: {
      'Content-Type': mimeType || 'application/octet-stream'
    },
    body: blob
  });
  if (!putRes.ok) {
    const t = await putRes.text().catch(() => '');
    throw new Error(`Drive Datei-Upload fehlgeschlagen (${putRes.status}): ${t.slice(0, 180)}`);
  }
  const uploaded = await putRes.json();
  return uploaded.id;
}

async function downloadJsonById(fileId) {
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
  );
  return res.json();
}

export async function downloadBlobFromDrive(driveFileId) {
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`
  );
  return res.blob();
}

/* ==================== LAZY BINARY CACHE (TABLET <-> PC) ==================== */

export async function ensureLocalFileBlob(localFileId, driveFileId, mimeType, fileName, kind, parentId) {
  if (localFileId) {
    const existing = await getFile(localFileId);
    if (existing?.blob) return existing;
  }
  if (!driveFileId) return null;
  if (!isDriveConnected() || !navigator.onLine) return null;

  emitStatus('syncing', 'Lade Datei aus Drive…', fileName || 'Medien-Download');
  try {
    const blob = await downloadBlobFromDrive(driveFileId);
    const id = localFileId || `file_drive_${driveFileId}`;
    const saved = await putFile({
      id,
      blob,
      mimeType: mimeType || blob.type || 'application/octet-stream',
      fileName: fileName || id,
      kind: kind || 'generic',
      parentId: parentId || null,
      driveFileId
    });
    await refreshStatusBadge();
    return saved;
  } catch (err) {
    await refreshStatusBadge();
    throw err;
  }
}

/* ==================== FULL BI-DIRECTIONAL SYNC (LectureFlow_Data/) ==================== */

export async function syncWithGoogleDrive() {
  if (!navigator.onLine || !isDriveConnected()) {
    await refreshStatusBadge();
    return { skipped: true };
  }

  if (isSyncing) {
    syncQueued = true;
    return { queued: true };
  }

  isSyncing = true;
  emitStatus('syncing', 'Synchronisiere Drive…', 'Prüfe LectureFlow_Data/');

  try {
    const rootId = await ensureFolder(ROOT_FOLDER_NAME, null);

    // 1. Remote config.json & app_state.json laden (falls bereits vorhanden)
    const [remoteConfigItem, remoteStateItem] = await Promise.all([
      findDriveItem('config.json', rootId),
      findDriveItem('app_state.json', rootId)
    ]);

    const [remoteConfig, remoteState] = await Promise.all([
      remoteConfigItem ? downloadJsonById(remoteConfigItem.id).catch(() => null) : Promise.resolve(null),
      remoteStateItem ? downloadJsonById(remoteStateItem.id).catch(() => null) : Promise.resolve(null)
    ]);

    let localConfig = await getConfig();

    // Tombstones zusammenführen (Löschanweisungen beider Geräte respektieren)
    const mergedTombstones = {
      modules: {
        ...(remoteConfig?.tombstones?.modules || {}),
        ...(localConfig.tombstones?.modules || {})
      },
      recordings: {
        ...(remoteConfig?.tombstones?.recordings || {}),
        ...(localConfig.tombstones?.recordings || {})
      }
    };

    // Config abgleichen (inkl. optionalem Gemini API-Key aus Drive-Config!)
    const remoteCfgTime = remoteConfig?.configUpdatedAt || 0;
    const localCfgTime = localConfig.configUpdatedAt || 0;
    if (remoteConfig && remoteCfgTime > localCfgTime) {
      localConfig = await saveConfig(
        {
          geminiModel: remoteConfig.geminiModel || localConfig.geminiModel,
          voiceFilter: remoteConfig.voiceFilter || localConfig.voiceFilter,
          theme: remoteConfig.theme || localConfig.theme,
          icsMeta: remoteConfig.icsMeta || localConfig.icsMeta,
          geminiApiKey: localConfig.geminiApiKey || remoteConfig.geminiApiKey || '',
          tombstones: mergedTombstones,
          configUpdatedAt: remoteCfgTime
        },
        false
      );
    } else {
      if (!localConfig.geminiApiKey && remoteConfig?.geminiApiKey) {
        localConfig = await saveConfig({ geminiApiKey: remoteConfig.geminiApiKey }, false);
      }
      localConfig = await saveConfig({ tombstones: mergedTombstones }, false);
    }

    // 2. Module zusammenführen
    const localModules = await getAllModules();
    const remoteModules = Array.isArray(remoteState?.modules) ? remoteState.modules : [];

    // Falls Remote echte Module enthält und lokal nur unberührte Starter-Seeds liegen -> Seeds ersetzen
    const hasOnlyUntouchedSeeds =
      localModules.length > 0 &&
      localModules.every((m) => m.isStarterSeed && !m.syncDirty && !m.scriptFileId);
    if (remoteModules.length > 0 && hasOnlyUntouchedSeeds) {
      for (const seed of localModules) {
        if (!remoteModules.some((rm) => rm.id === seed.id)) {
          await deleteModule(seed.id);
          delete mergedTombstones.modules[seed.id];
        }
      }
    }

    const freshLocalModules = await getAllModules();
    const modMap = new Map();
    for (const lm of freshLocalModules) modMap.set(lm.id, lm);

    for (const rm of remoteModules) {
      const deletedAt = mergedTombstones.modules[rm.id];
      if (deletedAt && deletedAt >= (rm.updatedAt || 0)) continue;

      const lm = modMap.get(rm.id);
      if (!lm || (rm.updatedAt || 0) > (lm.updatedAt || 0)) {
        const mergedMod = {
          ...rm,
          // Lokale Datei-IDs behalten, falls schon gecacht
          scriptFileId: lm?.scriptFileId || rm.scriptFileId || (rm.scriptDriveFileId ? `file_drive_${rm.scriptDriveFileId}` : null),
          geminiScriptUri: lm?.geminiScriptUri || rm.geminiScriptUri || null,
          geminiScriptExpiry: lm?.geminiScriptExpiry || rm.geminiScriptExpiry || 0,
          syncDirty: false
        };
        await putModule(mergedMod, false);
        modMap.set(rm.id, mergedMod);
      }
    }

    // Lokal gelöschte Module entfernen, falls Remote Tombstone neuer ist
    for (const [id, lm] of modMap.entries()) {
      const deletedAt = mergedTombstones.modules[id];
      if (deletedAt && deletedAt >= (lm.updatedAt || 0)) {
        await deleteModule(id);
        modMap.delete(id);
      }
    }

    // 3. Aufnahmen zusammenführen
    const localRecs = await getAllRecordings();
    const remoteRecs = Array.isArray(remoteState?.recordings) ? remoteState.recordings : [];
    const recMap = new Map();
    for (const lr of localRecs) recMap.set(lr.id, lr);

    for (const rr of remoteRecs) {
      const deletedAt = mergedTombstones.recordings[rr.id];
      if (deletedAt && deletedAt >= (rr.updatedAt || 0)) continue;

      const lr = recMap.get(rr.id);
      if (!lr || (rr.updatedAt || 0) > (lr.updatedAt || 0)) {
        const mergedRec = {
          ...rr,
          audioFileId: lr?.audioFileId || rr.audioFileId || (rr.audioDriveFileId ? `file_drive_${rr.audioDriveFileId}` : null),
          syncDirty: false
        };
        await putRecording(mergedRec, false);
        recMap.set(rr.id, mergedRec);
      }
    }

    for (const [id, lr] of recMap.entries()) {
      const deletedAt = mergedTombstones.recordings[id];
      if (deletedAt && deletedAt >= (lr.updatedAt || 0)) {
        await deleteRecording(id);
        recMap.delete(id);
      }
    }

    // 4. Stundenplan (.ics Events) abgleichen
    const localSchedule = await getAllScheduleEvents();
    const remoteSchedule = Array.isArray(remoteState?.schedule) ? remoteState.schedule : [];
    if (localSchedule.length === 0 && remoteSchedule.length > 0) {
      await replaceScheduleEvents(remoteSchedule);
    }

    // 5. Modul-Unterordner & Binärdateien (Skript-PDFs + Audio-Aufnahmen) nach Google Drive hochladen
    const finalModules = await getAllModules();
    const moduleFolderCache = new Map();

    for (const mod of finalModules) {
      emitStatus('syncing', 'Synchronisiere Modul…', mod.name);
      const folderId = mod.driveFolderId || (await ensureFolder(mod.name, rootId));
      moduleFolderCache.set(mod.id, folderId);

      let scriptDriveFileId = mod.scriptDriveFileId || null;
      if (mod.scriptFileId && !scriptDriveFileId) {
        const scriptFile = await getFile(mod.scriptFileId);
        if (scriptFile?.blob) {
          emitStatus('syncing', 'Lade Skript-PDF hoch…', mod.scriptFileName || mod.name);
          scriptDriveFileId = await uploadOrUpdateBlob(
            mod.scriptFileName || `Skript_${sanitizeFolderName(mod.name)}.pdf`,
            folderId,
            scriptFile.blob,
            mod.scriptMimeType || 'application/pdf',
            null
          );
          await putFile({ ...scriptFile, driveFileId: scriptDriveFileId });
        }
      }

      if (mod.syncDirty || mod.driveFolderId !== folderId || mod.scriptDriveFileId !== scriptDriveFileId) {
        const updatedMod = {
          ...mod,
          isStarterSeed: false,
          driveFolderId: folderId,
          scriptDriveFileId,
          syncDirty: false
        };
        await putModule(updatedMod, false);

        // Strukturierte Modul-JSON (Master-Zusammenfassung, Formelsammlung, Klausuren & Status Quo) im Modul-Ordner ablegen
        await uploadOrUpdateJson('modul_daten.json', folderId, {
          id: updatedMod.id,
          name: updatedMod.name,
          statusQuo: {
            currentPage: updatedMod.currentPage,
            totalPages: updatedMod.totalPages,
            topic: updatedMod.statusQuoTopic
          },
          masterSummary: updatedMod.masterSummary || [],
          formulas: updatedMod.formulas || [],
          examSets: updatedMod.examSets || [],
          briefing: updatedMod.briefing || null,
          updatedAt: updatedMod.updatedAt
        });
      }
    }

    // Unzugeordnete Aufnahmen kommen in LectureFlow_Data/Allgemein/
    let generalFolderId = null;
    const finalRecs = await getAllRecordings();

    for (const rec of finalRecs) {
      let folderId = moduleFolderCache.get(rec.moduleId);
      if (!folderId) {
        if (!generalFolderId) generalFolderId = await ensureFolder('Allgemein', rootId);
        folderId = generalFolderId;
      }

      let audioDriveFileId = rec.audioDriveFileId || null;
      if (rec.audioFileId && !audioDriveFileId) {
        const audioFile = await getFile(rec.audioFileId);
        if (audioFile?.blob) {
          emitStatus('syncing', 'Sichere Audio in Drive…', rec.title);
          audioDriveFileId = await uploadOrUpdateBlob(
            rec.audioFileName || `${rec.id}.webm`,
            folderId,
            audioFile.blob,
            rec.audioMimeType || 'audio/webm',
            null
          );
          await putFile({ ...audioFile, driveFileId: audioDriveFileId });
        }
      }

      if (rec.syncDirty || rec.audioDriveFileId !== audioDriveFileId) {
        const cleanRec = {
          ...rec,
          audioDriveFileId,
          syncDirty: false
        };
        const jsonId = await uploadOrUpdateJson(
          `${rec.id}.json`,
          folderId,
          cleanRec,
          rec.driveJsonFileId || null
        );
        cleanRec.driveJsonFileId = jsonId;
        await putRecording(cleanRec, false);
      }
    }

    // 6. .ics-Datei in Root sichern (falls lokal hinterlegt)
    const icsRawFile = await getFile('file_schedule_ics');
    if (icsRawFile?.blob && !icsRawFile.driveFileId) {
      const icsDriveId = await uploadOrUpdateBlob(
        icsRawFile.fileName || 'stundenplan.ics',
        rootId,
        icsRawFile.blob,
        'text/calendar',
        null
      );
      await putFile({ ...icsRawFile, driveFileId: icsDriveId });
    }

    // 7. Zentralen Index (app_state.json) & Config (config.json) in LectureFlow_Data/ schreiben
    const [syncedModules, syncedRecs, syncedSchedule, latestCfg] = await Promise.all([
      getAllModules(),
      getAllRecordings(),
      getAllScheduleEvents(),
      getConfig()
    ]);

    await uploadOrUpdateJson(
      'app_state.json',
      rootId,
      {
        version: 1,
        updatedAt: Date.now(),
        modules: syncedModules,
        recordings: syncedRecs,
        schedule: syncedSchedule
      },
      remoteStateItem?.id || null
    );

    await uploadOrUpdateJson(
      'config.json',
      rootId,
      {
        configUpdatedAt: latestCfg.configUpdatedAt || Date.now(),
        geminiModel: latestCfg.geminiModel,
        voiceFilter: latestCfg.voiceFilter,
        theme: latestCfg.theme,
        icsMeta: latestCfg.icsMeta,
        geminiApiKey: latestCfg.syncApiKeyToDrive ? latestCfg.geminiApiKey : '',
        tombstones: latestCfg.tombstones
      },
      remoteConfigItem?.id || null
    );

    await saveConfig({ lastDriveSyncAt: Date.now() }, false);
    isSyncing = false;
    await refreshStatusBadge();

    if (syncQueued) {
      syncQueued = false;
      setTimeout(() => syncWithGoogleDrive().catch(() => {}), 400);
    }

    return { ok: true, syncedAt: Date.now() };
  } catch (err) {
    isSyncing = false;
    emitStatus('error', 'Sync-Hinweis', err.message || 'Drive-Fehler');
    setTimeout(() => refreshStatusBadge(), 4500);
    throw err;
  }
}

export function scheduleBackgroundSync(delayMs = 1500) {
  if (!navigator.onLine || !isDriveConnected()) {
    refreshStatusBadge();
    return;
  }
  setTimeout(() => {
    syncWithGoogleDrive().catch((err) => {
      console.warn('[LectureFlow Drive Sync]', err.message);
    });
  }, delayMs);
}
