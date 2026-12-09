/*
 * LectureFlow Cloud — Google Gemini API & File API Engine (100 % Browser-Client)
 * Kommuniziert direkt aus dem Browser mit gemini-2.5-flash / gemini-2.5-pro.
 * Unterstützt Audio-Uploads via Gemini File API, 48h-Caching für Vorlesungsskripte (.pdf),
 * Status-Quo-Seitenabgleich, Speaking-Coaching, 2-Min-Briefing, 3-Fragen-Quiz,
 * Kontext-Chat, Klausur-Generator, S-Pen-Rechenweg-Korrektur & KaTeX-Formelsammlung.
 */

import { getConfig, putModule } from './db.js';
import { ensureLocalFileBlob } from './drive.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com';

async function requireApiConfig(overrideModel = null) {
  const cfg = await getConfig();
  const apiKey = (cfg.geminiApiKey || '').trim();
  if (!apiKey) {
    throw new Error('Kein Gemini API-Key hinterlegt. Bitte trage deinen Key unter „Einstellungen“ ein.');
  }
  const model = overrideModel || cfg.geminiModel || 'gemini-2.5-flash';
  return { apiKey, model, cfg };
}

/* ==================== GEMINI FILE API UPLOAD (RESUMABLE + MULTIPART FALLBACK) ==================== */

export async function uploadBlobToGeminiFileApi(blob, mimeType, displayName, onProgress = null) {
  const { apiKey } = await requireApiConfig();
  const cleanMime = normalizeGeminiMime(mimeType, displayName);

  if (onProgress) onProgress(`Lade ${displayName || 'Datei'} zur Gemini File API hoch…`);

  // 1. Primär: Resumable Upload Protocol
  try {
    const startRes = await fetch(`${GEMINI_BASE}/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(blob.size),
        'X-Goog-Upload-Header-Content-Type': cleanMime,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        file: { display_name: displayName || `lf_${Date.now()}` }
      })
    });

    const uploadUrl = startRes.headers.get('x-goog-upload-url');
    if (startRes.ok && uploadUrl) {
      const uploadRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Length': String(blob.size),
          'X-Goog-Upload-Offset': '0',
          'X-Goog-Upload-Command': 'upload, finalize'
        },
        body: blob
      });

      if (uploadRes.ok) {
        const data = await uploadRes.json();
        const activeFile = await waitForGeminiFileActive(data.file, apiKey, onProgress);
        return {
          fileData: {
            mimeType: activeFile.mimeType || cleanMime,
            fileUri: activeFile.uri
          },
          meta: activeFile
        };
      }
    }
  } catch (err) {
    console.warn('[Gemini Resumable Upload Fallback]', err.message);
  }

  // 2. Fallback: Multipart Upload (benötigt keine Custom-Response-Header)
  try {
    const boundary = 'lf_gemini_' + Math.random().toString(36).slice(2);
    const metaJson = JSON.stringify({ file: { display_name: displayName || `lf_${Date.now()}` } });
    const headerPart =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${metaJson}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${cleanMime}\r\n\r\n`;
    const footerPart = `\r\n--${boundary}--`;

    const mpBody = new Blob([headerPart, blob, footerPart], {
      type: `multipart/related; boundary=${boundary}`
    });

    const mpRes = await fetch(
      `${GEMINI_BASE}/upload/v1beta/files?uploadType=multipart&key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: mpBody
      }
    );

    if (mpRes.ok) {
      const data = await mpRes.json();
      const fileObj = data.file || data;
      const activeFile = await waitForGeminiFileActive(fileObj, apiKey, onProgress);
      return {
        fileData: {
          mimeType: activeFile.mimeType || cleanMime,
          fileUri: activeFile.uri
        },
        meta: activeFile
      };
    } else if (blob.size > 18 * 1024 * 1024) {
      const errTxt = await mpRes.text().catch(() => '');
      throw new Error(`Gemini File API Upload fehlgeschlagen (${mpRes.status}): ${errTxt.slice(0, 200)}`);
    }
  } catch (err) {
    if (blob.size > 18 * 1024 * 1024) throw err;
    console.warn('[Gemini Multipart Fallback -> InlineData]', err.message);
  }

  // 3. Notfall-Fallback für kompakte Dateien (<= 18 MB): Direktes inlineData Base64
  const base64 = await blobToBase64(blob);
  return {
    inlineData: {
      mimeType: cleanMime,
      data: base64
    },
    meta: null
  };
}

async function waitForGeminiFileActive(fileObj, apiKey, onProgress = null) {
  if (!fileObj || !fileObj.name) return fileObj;
  let current = fileObj;
  let attempts = 0;

  while (current.state === 'PROCESSING' && attempts < 50) {
    if (onProgress) onProgress('Gemini bereitet Medien-Stream auf…');
    await new Promise((r) => setTimeout(r, 1800));
    const checkRes = await fetch(
      `${GEMINI_BASE}/v1beta/${current.name}?key=${encodeURIComponent(apiKey)}`
    );
    if (!checkRes.ok) break;
    current = await checkRes.json();
    attempts++;
  }

  if (current.state === 'FAILED') {
    throw new Error('Gemini konnte die Mediendatei nicht verarbeiten (Status: FAILED).');
  }
  return current;
}

function normalizeGeminiMime(mimeType, fileName = '') {
  const raw = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (raw && raw !== 'application/octet-stream') {
    if (raw === 'audio/x-m4a') return 'audio/mp4';
    if (raw === 'audio/x-wav') return 'audio/wav';
    if (raw === 'video/webm') return 'audio/webm';
    return raw;
  }
  const lower = (fileName || '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4') || lower.endsWith('.aac')) return 'audio/mp4';
  if (lower.endsWith('.ogg') || lower.endsWith('.opus')) return 'audio/ogg';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'audio/webm';
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const str = String(reader.result || '');
      const comma = str.indexOf(',');
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/* ==================== 48-STUNDEN CACHE FÜR MODUL-SKRIPT-PDF ==================== */

export async function getModuleScriptGeminiPart(mod, forceReupload = false, onProgress = null) {
  if (!mod || (!mod.scriptFileId && !mod.scriptDriveFileId)) return null;

  const now = Date.now();
  if (
    !forceReupload &&
    mod.geminiScriptUri &&
    mod.geminiScriptExpiry &&
    now < mod.geminiScriptExpiry - 15 * 60 * 1000
  ) {
    return {
      fileData: {
        mimeType: 'application/pdf',
        fileUri: mod.geminiScriptUri
      }
    };
  }

  const fileRec = await ensureLocalFileBlob(
    mod.scriptFileId,
    mod.scriptDriveFileId,
    'application/pdf',
    mod.scriptFileName || `${mod.name}_Skript.pdf`,
    'script_pdf',
    mod.id
  );
  if (!fileRec?.blob) return null;

  const uploaded = await uploadBlobToGeminiFileApi(
    fileRec.blob,
    'application/pdf',
    mod.scriptFileName || `${mod.name}_Skript.pdf`,
    onProgress
  );

  if (uploaded.fileData?.fileUri) {
    const expiryMs = uploaded.meta?.expirationTime
      ? new Date(uploaded.meta.expirationTime).getTime()
      : now + 46 * 3600 * 1000;
    mod.geminiScriptUri = uploaded.fileData.fileUri;
    mod.geminiScriptExpiry = expiryMs;
    mod.scriptFileId = fileRec.id;
    await putModule(mod, false);
    return { fileData: uploaded.fileData };
  }

  if (uploaded.inlineData) {
    return { inlineData: uploaded.inlineData };
  }
  return null;
}

/* ==================== CORE GENERATE-CONTENT CALL ==================== */

async function callGemini({
  parts,
  systemInstruction = '',
  responseSchema = null,
  temperature = 0.25,
  overrideModel = null,
  moduleForScriptRetry = null
}) {
  const { apiKey, model } = await requireApiConfig(overrideModel);

  const generationConfig = {
    temperature
  };
  if (responseSchema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = responseSchema;
  }

  const payload = {
    contents: [{ role: 'user', parts }],
    generationConfig
  };
  if (systemInstruction) {
    payload.systemInstruction = {
      parts: [{ text: systemInstruction }]
    };
  }

  const res = await fetch(
    `${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  );

  // Falls gecachte 48h-Skript-URI abgelaufen ist -> einmal frisch hochladen und wiederholen
  if ((res.status === 403 || res.status === 404) && moduleForScriptRetry?.geminiScriptUri) {
    const freshPart = await getModuleScriptGeminiPart(moduleForScriptRetry, true);
    if (freshPart) {
      const replacedParts = parts.map((p) =>
        p.fileData?.fileUri === moduleForScriptRetry.geminiScriptUri || p._isModuleScript
          ? { ...freshPart }
          : p
      );
      return callGemini({
        parts: replacedParts,
        systemInstruction,
        responseSchema,
        temperature,
        overrideModel,
        moduleForScriptRetry: null
      });
    }
  }

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = errBody?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Gemini API Fehler: ${msg}`);
  }

  const data = await res.json();
  const text = (data.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || '')
    .join('')
    .trim();

  if (!text) {
    const blockReason = data.promptFeedback?.blockReason || data.candidates?.[0]?.finishReason || 'Leere Antwort';
    throw new Error(`Gemini lieferte keinen Text zurück (${blockReason}).`);
  }

  return responseSchema ? parseSafeJson(text) : text;
}

function parseSafeJson(rawText) {
  let cleaned = rawText.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    // Fallback für ungeschützte LaTeX-Backslashes in JSON-Strings
    const repaired = cleaned.replace(/\\(?!["\\/bfnrtu])/g, '\\\\');
    return JSON.parse(repaired);
  }
}

/* ==================== 1. PIPELINE A: VORLESUNGS-MODUS + SKRIPT-ABGLEICH ==================== */

export async function analyzeLectureRecording({
  audioBlob,
  audioMimeType,
  audioFileName,
  moduleObj,
  recordingTitle,
  voiceFilter = 'smart',
  liveNotes = '',
  onProgress = null
}) {
  const parts = [];

  // 1. Audio über Gemini File API hochladen
  const audioUploaded = await uploadBlobToGeminiFileApi(
    audioBlob,
    audioMimeType,
    audioFileName || 'vorlesung_audio.webm',
    onProgress
  );
  parts.push(audioUploaded.fileData ? { fileData: audioUploaded.fileData } : { inlineData: audioUploaded.inlineData });

  // 2. Hinterlegtes Modul-Skript (.pdf) mit anhängen, falls vorhanden
  let hasScript = false;
  if (moduleObj && (moduleObj.scriptFileId || moduleObj.scriptDriveFileId)) {
    if (onProgress) onProgress('Binde offizielles Vorlesungsskript (.pdf) zum Seitenabgleich ein…');
    const scriptPart = await getModuleScriptGeminiPart(moduleObj, false, onProgress);
    if (scriptPart) {
      parts.push(scriptPart);
      hasScript = true;
    }
  }

  const filterHint =
    voiceFilter === 'strict'
      ? 'Behalte ausschließlich die Hauptstimme des Dozenten. Streiche sämtliche Zwischenrufe, Nachbargespräche und Hörerstimmen.'
      : voiceFilter === 'all_voices'
      ? 'Entferne private Nebengespräche/Smalltalk komplett, kennzeichne aber fachliche Hörsaal-Fragen als [Frage aus dem Hörsaal].'
      : 'Entferne private Nebengespräche/Smalltalk mit Sitznachbarn komplett. Behalte fachliche Fragen & Dozenten-Antworten.';

  const statusQuoHint = moduleObj
    ? `Modul: "${moduleObj.name}". Bisheriger Status Quo im Skript: Seite ${moduleObj.currentPage || 0} von ${moduleObj.totalPages || 'unbekannt'}.`
    : 'Allgemeine Vorlesung.';

  const notesHint = liveNotes?.trim()
    ? `\nEigene Live-Notizen des Studierenden während der Vorlesung (bitte in die Zusammenfassung integrieren):\n${liveNotes.trim()}`
    : '';

  if (onProgress) onProgress('Gemini transkribiert, filtert Nebengespräche & gleicht Skript-Seiten ab…');

  const prompt = `Analysiere diese Vorlesungs-Audioaufnahme ("${recordingTitle || 'Vorlesung'}").
${statusQuoHint}
${filterHint}
${notesHint}

Aufgaben:
1. Erstelle ein vollständiges Rohtranskript (raw_transcript).
2. Erstelle das bereinigte Fachtranskript (clean_transcript): Private Nebengespräche, Störgeräusche und Füllwörter ("ähm", "quasi", "halt", Stottern) komplett herausfiltern, aber KEINEN Fachinhalt kürzen. Zähle geschätzt die herausgefilterten Nebengespräche (filtered_side_talks) und Füllwörter (filtered_fillers).
3. Erstelle eine strukturierte Vorlesungs-Zusammenfassung:
   - key_takeaways: Exakt 3 präzise Kernaussagen.
   - structured_summary: Markdown mit klaren Abschnitts-Überschriften (###), hierarchischen Bullet Points, Kausalitäten explizit mit "->" verknüpft und mathematischen Formeln in LaTeX ($...$ oder $$...$$ für KaTeX).
4. ${
    hasScript
      ? 'SKRIPT-VERGLEICH: Vergleiche den gehörten Vorlesungsinhalt exakt mit dem beigefügten Vorlesungsskript-PDF! Bestimme die behandelten Seiten (pages_from, pages_to), die Gesamtseitenzahl des PDFs (total_pages) und das Kernthema (z. B. "Statik / Drei-Kräfte-Verfahren"). Übernimm passende Formeln & Beispiele aus dem Skript in die Zusammenfassung und liste unter oral_additions explizit mündliche Herleitungen, Klausur-Tipps oder Zusatzbeispiele des Dozenten auf, die so nicht im Skript stehen.'
      : 'Da noch kein Skript-PDF hochgeladen wurde, setze script_match.matched = false, pages_from = 0, pages_to = 0 und fasse das Hauptthema in topic_title zusammen.'
  }
5. Generiere direkt 3 gezielte Verständnis- & Rechenfragen (quiz) zur Nacharbeitung dieser Vorlesung inkl. Musterlösung und Schritt-für-Schritt-Herleitung (mit LaTeX-Formeln).`;

  parts.push({ text: prompt });

  const schema = {
    type: 'OBJECT',
    properties: {
      raw_transcript: { type: 'STRING' },
      clean_transcript: { type: 'STRING' },
      filtered_side_talks: { type: 'INTEGER' },
      filtered_fillers: { type: 'INTEGER' },
      estimated_wpm: { type: 'INTEGER' },
      key_takeaways: {
        type: 'ARRAY',
        items: { type: 'STRING' }
      },
      structured_summary: { type: 'STRING' },
      script_match: {
        type: 'OBJECT',
        properties: {
          matched: { type: 'BOOLEAN' },
          pages_from: { type: 'INTEGER' },
          pages_to: { type: 'INTEGER' },
          total_pages: { type: 'INTEGER' },
          topic_title: { type: 'STRING' },
          badge_text: { type: 'STRING' },
          oral_additions: {
            type: 'ARRAY',
            items: { type: 'STRING' }
          }
        },
        required: ['matched', 'pages_from', 'pages_to', 'topic_title', 'badge_text', 'oral_additions']
      },
      quiz: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            question: { type: 'STRING' },
            question_type: { type: 'STRING' },
            hint: { type: 'STRING' },
            model_solution: { type: 'STRING' }
          },
          required: ['question', 'model_solution']
        }
      }
    },
    required: [
      'raw_transcript',
      'clean_transcript',
      'filtered_side_talks',
      'filtered_fillers',
      'key_takeaways',
      'structured_summary',
      'script_match',
      'quiz'
    ]
  };

  return callGemini({
    parts,
    systemInstruction:
      'Du bist ein präziser akademischer Hörsaal-Assistent für Ingenieur-, Mathe- und Hochschulstudiengänge auf Deutsch. Schreibe Formeln in sauberem KaTeX-kompatiblem LaTeX ($...$ inline, $$...$$ Block) und verknüpfe Kausalitäten mit ->.',
    responseSchema: schema,
    temperature: 0.2,
    moduleForScriptRetry: hasScript ? moduleObj : null
  });
}

/* ==================== 2. PIPELINE B: SPEAKING TRAINER ==================== */

export async function analyzeSpeakingRecording({
  audioBlob,
  audioMimeType,
  audioFileName,
  durationSec,
  detectedPauses = [],
  onProgress = null
}) {
  const uploaded = await uploadBlobToGeminiFileApi(
    audioBlob,
    audioMimeType,
    audioFileName || 'speaking_training.webm',
    onProgress
  );

  if (onProgress) onProgress('Gemini analysiert Sprechtempo, Füllwörter (mit Zeitstempeln) & Rhetorik…');

  const acousticPauseText =
    detectedPauses.length > 0
      ? `Akustisch gemessene Sprechpausen >= 1,5 s aus der Web-Audio-Hüllkurve: ${JSON.stringify(detectedPauses)}.`
      : 'Erkenne außerdem alle deutlichen Sprechpausen >= 1,5 Sekunden mit Startzeitpunkt und Dauer.';

  const prompt = `Analysiere dieses Rhetorik-/Präsentations-Training (Gesamtdauer: ${Math.max(1, Math.round(durationSec || 0))} Sekunden).
WICHTIG: Glätte KEINE Füllwörter! Transkribiere jedes einzelne "ähm", "äh", "öh", "hm", "quasi", "halt", "sozusagen", "irgendwie", "eigentlich", "genau", "also", "sag ich mal" wortgetreu im Rohtranskript!

${acousticPauseText}

Liefere:
1. raw_transcript: Unbereinigtes Wort-für-Wort-Transkript inklusive aller Füllwörter und Denkpausen-Markierungen.
2. clean_transcript: Geglättete Referenzversion zum Vergleich, wie derselbe Vortrag ohne Füllwörter klingt.
3. total_words: Gesamtzahl gesprochener Wörter.
4. wpm: Wörter pro Minute (Zielkorridor für überzeugende Vorträge: 120–150 WPM).
5. filler_events: Jedes erkannte Füllwort mit genauem Zeitstempel in Sekunden (time_sec vom Audio-Start) und kurzem Kontextsatz, damit der Nutzer im Audio-Player per Klick direkt dorthin springen kann!
6. pauses: Liste aller Pausen >= 1.5 Sekunden ({ start_sec, duration_sec, context }).
7. coach_feedback: Ausführliches, motivierendes Rhetorik-Coaching in Markdown mit 4 Abschnitten:
   - ### 1. Sprechtempo & Pausenwirkung (Einordnung vs. Idealbereich 120–150 WPM)
   - ### 2. Füllwort-Muster & typische Auslöser
   - ### 3. Roter Faden, Struktur & Verständlichkeit
   - ### 4. Drei konkrete Übungen für den nächsten Durchlauf`;

  const schema = {
    type: 'OBJECT',
    properties: {
      raw_transcript: { type: 'STRING' },
      clean_transcript: { type: 'STRING' },
      total_words: { type: 'INTEGER' },
      wpm: { type: 'INTEGER' },
      filler_events: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            word: { type: 'STRING' },
            time_sec: { type: 'NUMBER' },
            context: { type: 'STRING' }
          },
          required: ['word', 'time_sec']
        }
      },
      pauses: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            start_sec: { type: 'NUMBER' },
            duration_sec: { type: 'NUMBER' },
            context: { type: 'STRING' }
          },
          required: ['start_sec', 'duration_sec']
        }
      },
      coach_feedback: { type: 'STRING' }
    },
    required: ['raw_transcript', 'clean_transcript', 'total_words', 'wpm', 'filler_events', 'pauses', 'coach_feedback']
  };

  const parts = [
    uploaded.fileData ? { fileData: uploaded.fileData } : { inlineData: uploaded.inlineData },
    { text: prompt }
  ];

  const result = await callGemini({
    parts,
    systemInstruction:
      'Du bist ein präziser deutschsprachiger Rhetorik- und Präsentations-Coach. Erfasse Füllwörter sekundengenau ohne Glättung.',
    responseSchema: schema,
    temperature: 0.2
  });

  // Füllwort-Zähler aggregieren
  const counts = {};
  for (const ev of result.filler_events || []) {
    const key = String(ev.word || '').toLowerCase().trim();
    if (!key) continue;
    counts[key] = (counts[key] || 0) + 1;
  }
  const totalFillers = (result.filler_events || []).length;
  const mins = Math.max(durationSec / 60, 0.25);
  const totalWords = result.total_words || countWords(result.raw_transcript);
  const computedWpm = result.wpm || Math.round(totalWords / mins);

  return {
    ...result,
    speaking_stats: {
      total_words: totalWords,
      wpm: computedWpm,
      total_fillers: totalFillers,
      fillers_per_min: Number((totalFillers / mins).toFixed(1)),
      filler_ratio_pct: totalWords > 0 ? Number(((totalFillers / totalWords) * 100).toFixed(1)) : 0,
      filler_counts: counts,
      filler_events: (result.filler_events || []).sort((a, b) => a.time_sec - b.time_sec),
      pauses: (result.pauses?.length ? result.pauses : detectedPauses).filter((p) => p.duration_sec >= 1.5)
    }
  };
}

function countWords(txt) {
  return String(txt || '').trim().split(/\s+/).filter(Boolean).length;
}

/* ==================== 3. VORARBEITUNG: 2-MINUTEN-BRIEFING (NÄCHSTE 10–15 SEITEN) ==================== */

export async function generatePreLectureBriefing(moduleObj, upcomingEvent = null, onProgress = null) {
  const parts = [];
  let hasScript = false;

  if (moduleObj.scriptFileId || moduleObj.scriptDriveFileId) {
    const scriptPart = await getModuleScriptGeminiPart(moduleObj, false, onProgress);
    if (scriptPart) {
      parts.push(scriptPart);
      hasScript = true;
    }
  }

  const startPage = (moduleObj.currentPage || 0) + 1;
  const endPage = moduleObj.totalPages
    ? Math.min(moduleObj.totalPages, startPage + 13)
    : startPage + 13;

  const eventInfo = upcomingEvent
    ? `Anstehender Vorlesungstermin laut Stundenplan: "${upcomingEvent.summary}" am ${new Date(upcomingEvent.startIso).toLocaleString('de-DE')}.`
    : `Nächste Vorlesung im Modul "${moduleObj.name}".`;

  const lastSummarySnippet =
    moduleObj.masterSummary?.length > 0
      ? `Letzter behandelter Stoff: ${JSON.stringify(moduleObj.masterSummary[moduleObj.masterSummary.length - 1]).slice(0, 1200)}`
      : 'Dies ist der Einstieg bzw. es liegt noch keine vorherige Zusammenfassung vor.';

  const prompt = `${eventInfo}
Aktueller Status Quo im Modul "${moduleObj.name}": Seite ${moduleObj.currentPage || 0} von ${moduleObj.totalPages || '?'}.
${lastSummarySnippet}

${
    hasScript
      ? `Lies im beigefügten Vorlesungsskript-PDF gezielt die nächsten 10–15 Seiten (ca. Seite ${startPage} bis Seite ${endPage}) und erstelle ein kompaktes **2-Minuten-Briefing** zur optimalen Vorarbeitung vor dem Hörsaal!`
      : `Erstelle basierend auf dem Modul "${moduleObj.name}" und dem bisherigen Stand ein kompaktes **2-Minuten-Briefing** für die kommende Vorlesung (Hinweis: Noch kein Skript-PDF hinterlegt).`
  }

Liefere:
- page_range_label: z. B. "Skript S. ${startPage}–${endPage}"
- title: Prägnanter Titel des kommenden Themenblocks
- summary_markdown: Kompakte 2-Minuten-Übersicht der kommenden Kernthemen, Grundbegriffe und Schlüsselformeln (mit LaTeX $...$ / $$...$$).
- guiding_questions: 3 konkrete Leitfragen für den Hörsaal, auf die man während der Vorlesung besonders achten sollte.`;

  parts.push({ text: prompt });

  const schema = {
    type: 'OBJECT',
    properties: {
      page_range_label: { type: 'STRING' },
      title: { type: 'STRING' },
      summary_markdown: { type: 'STRING' },
      guiding_questions: {
        type: 'ARRAY',
        items: { type: 'STRING' }
      }
    },
    required: ['page_range_label', 'title', 'summary_markdown', 'guiding_questions']
  };

  if (onProgress) onProgress(`Gemini liest Skript S. ${startPage}–${endPage} für das 2-Min-Briefing…`);

  const res = await callGemini({
    parts,
    systemInstruction: 'Du bist ein präziser Hochschul-Tutor. Halte das Briefing prägnant für 2 Minuten Lesezeit.',
    responseSchema: schema,
    temperature: 0.25,
    moduleForScriptRetry: hasScript ? moduleObj : null
  });

  return {
    ...res,
    generatedAt: Date.now(),
    basedOnPage: moduleObj.currentPage || 0
  };
}

/* ==================== 4. NACHARBEITUNG: 3-FRAGEN-QUIZ GENERIEREN & BEWERTEN ==================== */

export async function generateQuizForRecording(recording, moduleObj = null) {
  const parts = [];
  let hasScript = false;
  if (moduleObj && (moduleObj.scriptFileId || moduleObj.scriptDriveFileId)) {
    const sp = await getModuleScriptGeminiPart(moduleObj);
    if (sp) {
      parts.push(sp);
      hasScript = true;
    }
  }

  parts.push({
    text: `Generiere exakt 3 gezielte Verständnis- und Rechenfragen zur Nacharbeitung der folgenden Vorlesung ("${recording.title}", ${recording.scriptMatch?.badge_text || ''}).
Nutze für Formeln KaTeX-kompatibles LaTeX ($...$ / $$...$$).

Zusammenfassung:
${recording.structuredSummary || ''}

Transkript-Auszug:
${(recording.cleanTranscript || recording.rawTranscript || '').slice(0, 12000)}`
  });

  const schema = {
    type: 'OBJECT',
    properties: {
      questions: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            question: { type: 'STRING' },
            question_type: { type: 'STRING' },
            hint: { type: 'STRING' },
            model_solution: { type: 'STRING' }
          },
          required: ['question', 'model_solution']
        }
      }
    },
    required: ['questions']
  };

  const out = await callGemini({
    parts,
    responseSchema: schema,
    temperature: 0.3,
    moduleForScriptRetry: hasScript ? moduleObj : null
  });
  return out.questions || [];
}

export async function evaluateQuizAnswers(recording, quizItemsWithUserAnswers, moduleObj = null) {
  const parts = [];
  let hasScript = false;
  if (moduleObj && (moduleObj.scriptFileId || moduleObj.scriptDriveFileId)) {
    const sp = await getModuleScriptGeminiPart(moduleObj);
    if (sp) {
      parts.push(sp);
      hasScript = true;
    }
  }

  const qaPayload = quizItemsWithUserAnswers.map((q, idx) => ({
    index: idx + 1,
    question: q.question,
    reference_solution: q.model_solution,
    student_answer: q.userAnswer || '(keine Antwort eingegeben)'
  }));

  parts.push({
    text: `Bewerte die Antworten des Studierenden zum 3-Fragen-Nacharbeitungs-Quiz der Vorlesung "${recording.title}".
Sei fair, fachlich exakt und erkläre zu jeder Aufgabe die vollständige Musterlösung inklusive Schritt-für-Schritt-Herleitung (mit LaTeX $...$ und $$...$$ für KaTeX).

Eingereichte Antworten:
${JSON.stringify(qaPayload, null, 2)}`
  });

  const schema = {
    type: 'OBJECT',
    properties: {
      overall_score_pct: { type: 'INTEGER' },
      overall_comment: { type: 'STRING' },
      evaluations: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            score_pct: { type: 'INTEGER' },
            verdict: { type: 'STRING' },
            feedback_markdown: { type: 'STRING' },
            step_by_step_solution: { type: 'STRING' }
          },
          required: ['score_pct', 'verdict', 'feedback_markdown', 'step_by_step_solution']
        }
      }
    },
    required: ['overall_score_pct', 'overall_comment', 'evaluations']
  };

  return callGemini({
    parts,
    systemInstruction: 'Du bist ein konstruktiver Hochschul-Prüfer. Nutze sauberes LaTeX ($...$ / $$...$$) für Rechenwege.',
    responseSchema: schema,
    temperature: 0.2,
    moduleForScriptRetry: hasScript ? moduleObj : null
  });
}

/* ==================== 5. KONTEXT-CHAT (VORLESUNGS- & MODUL-EBENE MIT SEITENANGABEN) ==================== */

export async function askContextChat({
  question,
  chatHistory = [],
  moduleObj = null,
  recordingObj = null,
  allModuleRecordings = [],
  onProgress = null
}) {
  const parts = [];
  let hasScript = false;

  if (moduleObj && (moduleObj.scriptFileId || moduleObj.scriptDriveFileId)) {
    const sp = await getModuleScriptGeminiPart(moduleObj, false, onProgress);
    if (sp) {
      parts.push(sp);
      hasScript = true;
    }
  }

  let contextBlock = '';
  if (recordingObj) {
    contextBlock += `AKTUELLE VORLESUNG: "${recordingObj.title}" (${recordingObj.date})\n`;
    if (recordingObj.scriptMatch?.badge_text) {
      contextBlock += `Skript-Zuordnung: ${recordingObj.scriptMatch.badge_text}\n`;
    }
    contextBlock += `\nZUSAMMENFASSUNG:\n${recordingObj.structuredSummary || ''}\n`;
    contextBlock += `\nBEREINIGTES TRANSKRIPT:\n${(recordingObj.cleanTranscript || recordingObj.rawTranscript || '').slice(0, 18000)}\n`;
  } else if (moduleObj) {
    contextBlock += `MODUL-GESAMTKONTEXT: "${moduleObj.name}" (Status Quo: Seite ${moduleObj.currentPage || 0} von ${moduleObj.totalPages || '?'})\n`;
    const masterText = (moduleObj.masterSummary || [])
      .map((entry) => `### ${entry.date} — ${entry.title} (${entry.pageBadge || ''})\n${entry.summary}`)
      .join('\n\n')
      .slice(0, 16000);
    if (masterText) contextBlock += `\nMASTER-ZUSAMMENFASSUNG DES SEMESTERS:\n${masterText}\n`;

    const recentTranscripts = allModuleRecordings
      .slice(0, 3)
      .map((r) => `[Vorlesung ${r.date} - ${r.title}]:\n${(r.cleanTranscript || '').slice(0, 4000)}`)
      .join('\n\n');
    if (recentTranscripts) contextBlock += `\nAUSZÜGE LETZTER TRANSKRIPTE:\n${recentTranscripts}\n`;
  }

  const historyText = chatHistory
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'Studierender' : 'Tutor'}: ${m.content}`)
    .join('\n\n');

  parts.push({
    text: `${contextBlock}
${historyText ? `\nBISHERIGER CHATVERLAUF:\n${historyText}\n` : ''}
AKTUELLE RÜCKFRAGE DES STUDIERENDEN:
${question}

Antworte präzise, verständlich und auf Deutsch. Beziehe dich explizit mit **Seitenangaben** auf das hinterlegte Skript-PDF (z. B. **[Skript S. 24]**) sowie auf mündliche Erklärungen des Dozenten aus dem Transkript. Rendere alle Formeln in sauberem KaTeX-LaTeX ($...$ inline, $$...$$ als abgesetzte Gleichung).`
  });

  return callGemini({
    parts,
    systemInstruction:
      'Du bist der persönliche Fach-Tutor für dieses Hochschulmodul. Zitiere immer konkrete Seitenzahlen aus dem Skript-PDF, sofern vorhanden.',
    responseSchema: null,
    temperature: 0.3,
    moduleForScriptRetry: hasScript ? moduleObj : null
  });
}

/* ==================== 6. KLAUSUR- & ÜBUNGSAUFGABEN-GENERATOR + S-PEN RECHENWEG-KORREKTUR ==================== */

export async function generateExamTasks({
  moduleObj,
  moduleRecordings = [],
  scope = 'status_quo', // 'status_quo' | 'full_script'
  examType = 'practice', // 'practice' | 'mock_exam'
  focusTopic = '',
  onProgress = null
}) {
  const parts = [];
  let hasScript = false;

  if (moduleObj && (moduleObj.scriptFileId || moduleObj.scriptDriveFileId)) {
    const sp = await getModuleScriptGeminiPart(moduleObj, false, onProgress);
    if (sp) {
      parts.push(sp);
      hasScript = true;
    }
  }

  const maxPage = moduleObj?.currentPage || 30;
  const totalPages = moduleObj?.totalPages || '?';
  const scopeInstruction =
    scope === 'status_quo'
      ? `STOFF-EINGRENZUNG: Verwende AUSSCHLIESSLICH den Stoff bis zum aktuellen Status Quo (Skript Seite 1 bis Seite ${maxPage} sowie die bisherigen Vorlesungen). Greife NICHT auf spätere Kapitel vor!`
      : `STOFF-UMFANG: Gesamtes Vorlesungsskript (Seite 1 bis ${totalPages}) inkl. aller Semester-Themen.`;

  const formatInstruction =
    examType === 'mock_exam'
      ? 'Erstelle eine realistische 90-Minuten-Probeklausur mit 4–5 mehrteiligen Klausuraufgaben (a, b, c), realistischer Punkteverteilung (Summe 90 Punkte) und konkreten Zahlenwerten + Einheiten.'
      : 'Erstelle 3 gezielte, klausurtypische Übungs- und Rechenaufgaben (mit Teilaufgaben, Zahlenwerten, Einheiten und Punkteangabe).';

  const masterContext = (moduleObj?.masterSummary || [])
    .map((m) => `${m.title} (${m.pageBadge || ''}): ${(m.takeaways || []).join(' | ')}`)
    .join('\n')
    .slice(0, 6000);

  const oralHints = moduleRecordings
    .flatMap((r) => r.scriptMatch?.oral_additions || [])
    .slice(0, 15)
    .join('\n- ');

  if (onProgress) onProgress('Gemini entwirft realistische Aufgaben & vollständige Musterlösungen…');

  parts.push({
    text: `Modul: "${moduleObj?.name || 'Studienmodul'}"
${scopeInstruction}
${formatInstruction}
${focusTopic ? `Gewünschter Themenschwerpunkt: "${focusTopic}".` : ''}

Bisher behandelte Vorlesungsthemen:
${masterContext || '(nutze das beigefügte Skript-PDF)'}
${oralHints ? `\nMündliche Klausur-Hinweise des Dozenten:\n- ${oralHints}` : ''}

Formatiere sämtliche Gleichungen, gegebenen Größen und Einheiten sauber mit LaTeX ($...$ und $$...$$ für KaTeX). Gib zu jeder Aufgabe die Skript-Seitenreferenz und eine lückenlose Schritt-für-Schritt-Musterlösung an.`
  });

  const schema = {
    type: 'OBJECT',
    properties: {
      exam_title: { type: 'STRING' },
      scope_label: { type: 'STRING' },
      total_points: { type: 'INTEGER' },
      duration_min: { type: 'INTEGER' },
      tasks: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            task_number: { type: 'INTEGER' },
            title: { type: 'STRING' },
            points: { type: 'INTEGER' },
            script_reference: { type: 'STRING' },
            problem_markdown: { type: 'STRING' },
            solution_markdown: { type: 'STRING' }
          },
          required: ['task_number', 'title', 'points', 'problem_markdown', 'solution_markdown']
        }
      }
    },
    required: ['exam_title', 'scope_label', 'total_points', 'tasks']
  };

  return callGemini({
    parts,
    systemInstruction:
      'Du bist ein erfahrener Hochschulprofessor für Klausurerstellung. Stelle präzise, eindeutig lösbare Rechen- und Verständnisaufgaben mit KaTeX-LaTeX.',
    responseSchema: schema,
    temperature: 0.35,
    moduleForScriptRetry: hasScript ? moduleObj : null
  });
}

export async function gradeHandwrittenSolution({
  solutionBlob,
  solutionMimeType,
  solutionFileName,
  examSet,
  selectedTaskNumber = null,
  moduleObj = null,
  onProgress = null
}) {
  const parts = [];

  if (onProgress) onProgress('Lade handschriftlichen S-Pen-Rechenweg (Foto/PDF) hoch…');
  const uploadedSolution = await uploadBlobToGeminiFileApi(
    solutionBlob,
    solutionMimeType,
    solutionFileName || 'spen_loesung',
    onProgress
  );
  parts.push(
    uploadedSolution.fileData
      ? { fileData: uploadedSolution.fileData }
      : { inlineData: uploadedSolution.inlineData }
  );

  let hasScript = false;
  if (moduleObj && (moduleObj.scriptFileId || moduleObj.scriptDriveFileId)) {
    const sp = await getModuleScriptGeminiPart(moduleObj, false);
    if (sp) {
      parts.push(sp);
      hasScript = true;
    }
  }

  const relevantTasks = selectedTaskNumber
    ? (examSet.tasks || []).filter((t) => Number(t.task_number) === Number(selectedTaskNumber))
    : examSet.tasks || [];

  if (onProgress) onProgress('Gemini prüft deinen Rechenweg Schritt für Schritt auf Vorzeichen- & Formelfehler…');

  parts.push({
    text: `Prüfe die hochgeladene handschriftliche Lösung (z. B. Samsung Notes S-Pen Export / Foto) Schritt für Schritt gegen die gestellten Aufgaben!

AUFGABENSTELLUNG & MUSTERLÖSUNG:
${JSON.stringify(relevantTasks, null, 2)}

Anforderungen an deine Korrektur:
1. Lies jede Zeile des handschriftlichen Rechenwegs sorgfältig (Ansatz, Freikörperbild/Skizze, Formel, Umformung, Zahlenwerte, Einheiten, Endergebnis).
2. Markiere exakt, WO ein Fehler passiert ist (z. B. **Vorzeichenfehler** in Gleichung 2, **Formelfehler**, **Einheitenfehler** kN vs. N, **Folgefehler** -> vergib fair Teilpunkte für richtige Folge-Schritte!).
3. Erkläre den optimalen, klausursicheren Lösungsweg sauber mit KaTeX-LaTeX ($...$ und $$...$$).`
  });

  const schema = {
    type: 'OBJECT',
    properties: {
      awarded_points: { type: 'NUMBER' },
      max_points: { type: 'NUMBER' },
      summary_verdict: { type: 'STRING' },
      detected_errors: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            error_type: { type: 'STRING' },
            step_location: { type: 'STRING' },
            explanation: { type: 'STRING' }
          },
          required: ['error_type', 'step_location', 'explanation']
        }
      },
      step_by_step_review_markdown: { type: 'STRING' },
      optimal_solution_markdown: { type: 'STRING' }
    },
    required: [
      'awarded_points',
      'max_points',
      'summary_verdict',
      'detected_errors',
      'step_by_step_review_markdown',
      'optimal_solution_markdown'
    ]
  };

  return callGemini({
    parts,
    systemInstruction:
      'Du bist ein genauer, wohlwollender Klausur-Korrektor an einer deutschen Hochschule. Erkenne Handschrift, Indizes, Vorzeichen und Einheiten präzise und nutze KaTeX-LaTeX.',
    responseSchema: schema,
    temperature: 0.15,
    moduleForScriptRetry: hasScript ? moduleObj : null
  });
}

/* ==================== 7. AUTOMATISCHE FORMELSAMMLUNG (MIT KATEX, EINHEITEN & FALLEN) ==================== */

export async function extractModuleFormulas({
  moduleObj,
  moduleRecordings = [],
  scope = 'full_script', // 'status_quo' | 'full_script'
  onProgress = null
}) {
  const parts = [];
  let hasScript = false;

  if (moduleObj && (moduleObj.scriptFileId || moduleObj.scriptDriveFileId)) {
    const sp = await getModuleScriptGeminiPart(moduleObj, false, onProgress);
    if (sp) {
      parts.push(sp);
      hasScript = true;
    }
  }

  const transcriptContext = moduleRecordings
    .map(
      (r) =>
        `Vorlesung "${r.title}" (${r.scriptMatch?.badge_text || r.date}):\n${r.structuredSummary || ''}\nMündliche Ergänzungen: ${(r.scriptMatch?.oral_additions || []).join('; ')}`
    )
    .join('\n\n')
    .slice(0, 14000);

  if (!hasScript && !transcriptContext.trim()) {
    throw new Error(
      'Für dieses Modul liegt weder ein Skript-PDF noch ein Vorlesungs-Transkript vor. Bitte lade zuerst das Skript hoch oder nimm eine Vorlesung auf.'
    );
  }

  const scopeHint =
    scope === 'status_quo' && moduleObj?.currentPage > 0
      ? `Extrahiere alle relevanten Formeln bis zum aktuellen Status Quo (Skript Seite 1 bis Seite ${moduleObj.currentPage}) sowie aus den bisherigen Vorlesungstranskripten.`
      : 'Extrahiere vollständig alle wichtigen Formeln, Grundgleichungen und Gesetze aus dem gesamten Modul-Skript und den Vorlesungstranskripten.';

  if (onProgress) onProgress('Gemini extrahiert Formeln, Variablen, SI-Einheiten & typische Klausur-Fallen…');

  parts.push({
    text: `Modul: "${moduleObj.name}"
${scopeHint}

Zusätzlicher Kontext aus Vorlesungs-Transkripten & mündlichen Dozenten-Hinweisen:
${transcriptContext || '(noch keine Transkripte vorhanden)'}

Gib für jede Formel an:
- category: Themenkapitel (z. B. "Zentrales Kräftesystem", "Biegung", "Kinematik")
- name: Name der Formel / des Gesetzes
- latex: Reine LaTeX-Gleichung OHNE umschließende $$-Zeichen (wird direkt an katex.render(..., { displayMode: true }) übergeben, z. B. "\\sigma_b = \\frac{M_b}{W_{ax}}")
- script_page: Seitenangabe im Skript (z. B. "S. 24")
- variables: Liste aller Variablen mit Symbol (reines LaTeX ohne $, z. B. "M_b"), Bedeutung und SI-Einheit (z. B. "\\text{N}\\cdot\\text{m}")
- exam_trap: Typische Klausur-Falle, Vorzeichenkonvention oder Gültigkeitsbedingung!`
  });

  const schema = {
    type: 'OBJECT',
    properties: {
      formulas: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            category: { type: 'STRING' },
            name: { type: 'STRING' },
            latex: { type: 'STRING' },
            script_page: { type: 'STRING' },
            variables: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  symbol: { type: 'STRING' },
                  meaning: { type: 'STRING' },
                  unit: { type: 'STRING' }
                },
                required: ['symbol', 'meaning', 'unit']
              }
            },
            exam_trap: { type: 'STRING' }
          },
          required: ['category', 'name', 'latex', 'variables', 'exam_trap']
        }
      }
    },
    required: ['formulas']
  };

  const res = await callGemini({
    parts,
    systemInstruction:
      'Du bist ein wissenschaftlicher Autor für technische und mathematische Formelsammlungen. Liefere absolut valides KaTeX-LaTeX.',
    responseSchema: schema,
    temperature: 0.2,
    moduleForScriptRetry: hasScript ? moduleObj : null
  });

  return res.formulas || [];
}
