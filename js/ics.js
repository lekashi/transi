/*
 * LectureFlow Cloud — RFC-5545 .ics Stundenplan-Parser (Samsung Kalender / DHBW / Rapla)
 * Unterstützt Einzeltermine, Serienregeln (RRULE:FREQ=WEEKLY), EXDATE-Ausnahmen
 * und automatische Verknüpfung mit den Modul-Ordnern.
 */

export function parseIcsCalendar(icsText, modules = []) {
  const unfolded = String(icsText || '')
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '');

  const lines = unfolded.split(/\r?\n/);
  const rawEvents = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line === 'BEGIN:VEVENT') {
      current = { exdates: [] };
      continue;
    }
    if (line === 'END:VEVENT') {
      if (current && current.dtstart) {
        rawEvents.push(current);
      }
      current = null;
      continue;
    }
    if (!current) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx < 0) continue;

    const propFull = line.slice(0, colonIdx);
    const val = unescapeIcsText(line.slice(colonIdx + 1));
    const propName = propFull.split(';')[0].toUpperCase();

    switch (propName) {
      case 'UID':
        current.uid = val;
        break;
      case 'SUMMARY':
        current.summary = val;
        break;
      case 'LOCATION':
        current.location = val;
        break;
      case 'DESCRIPTION':
        current.description = val;
        break;
      case 'DTSTART':
        current.dtstart = parseIcsDate(val, propFull);
        break;
      case 'DTEND':
        current.dtend = parseIcsDate(val, propFull);
        break;
      case 'RRULE':
        current.rrule = parseRrule(val);
        break;
      case 'EXDATE':
        for (const token of val.split(',')) {
          const d = parseIcsDate(token.trim(), propFull);
          if (d) current.exdates.push(d.toISOString().slice(0, 10));
        }
        break;
    }
  }

  // Zeitfenster für Serien-Expansion: -14 Tage bis +90 Tage ab heute
  const now = new Date();
  const windowStart = new Date(now.getTime() - 14 * 86400 * 1000);
  const windowEnd = new Date(now.getTime() + 90 * 86400 * 1000);

  const expanded = [];

  for (let idx = 0; idx < rawEvents.length; idx++) {
    const ev = rawEvents[idx];
    const summary = (ev.summary || 'Vorlesung').trim();
    const durationMs =
      ev.dtend && ev.dtend > ev.dtstart
        ? ev.dtend.getTime() - ev.dtstart.getTime()
        : 90 * 60 * 1000;

    const matchedMod = matchEventToModule(summary, ev.description || '', modules);

    if (ev.rrule && (ev.rrule.FREQ === 'WEEKLY' || ev.rrule.FREQ === 'DAILY')) {
      const occurrences = expandRecurringEvent(ev, durationMs, windowStart, windowEnd);
      for (const occ of occurrences) {
        expanded.push({
          id: `ics_${idx}_${occ.start.getTime()}`,
          uid: ev.uid || `uid_${idx}`,
          summary,
          location: ev.location || '',
          description: ev.description || '',
          startIso: occ.start.toISOString(),
          endIso: occ.end.toISOString(),
          moduleId: matchedMod ? matchedMod.id : ''
        });
      }
    } else {
      expanded.push({
        id: `ics_${idx}_${ev.dtstart.getTime()}`,
        uid: ev.uid || `uid_${idx}`,
        summary,
        location: ev.location || '',
        description: ev.description || '',
        startIso: ev.dtstart.toISOString(),
        endIso: new Date(ev.dtstart.getTime() + durationMs).toISOString(),
        moduleId: matchedMod ? matchedMod.id : ''
      });
    }
  }

  expanded.sort((a, b) => a.startIso.localeCompare(b.startIso));
  return expanded;
}

function unescapeIcsText(str) {
  return String(str || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function parseIcsDate(val, propFull = '') {
  const clean = String(val || '').trim();
  if (!clean) return null;

  // Ganztags-Datum YYYYMMDD
  if (/^\d{8}$/.test(clean)) {
    const y = Number(clean.slice(0, 4));
    const m = Number(clean.slice(4, 6)) - 1;
    const d = Number(clean.slice(6, 8));
    return new Date(y, m, d, 8, 0, 0);
  }

  // Datum + Uhrzeit YYYYMMDDTHHMMSS(Z)
  const match = clean.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
  if (!match) {
    const parsed = new Date(clean);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  const [, y, mo, da, h, mi, se = '00', isUtc] = match;
  if (isUtc === 'Z' && !propFull.includes('TZID=')) {
    return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(da), Number(h), Number(mi), Number(se)));
  }
  return new Date(Number(y), Number(mo) - 1, Number(da), Number(h), Number(mi), Number(se));
}

function parseRrule(rruleStr) {
  const map = {};
  for (const part of String(rruleStr || '').split(';')) {
    const [k, v] = part.split('=');
    if (k && v) map[k.toUpperCase()] = v;
  }
  return map;
}

const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function expandRecurringEvent(ev, durationMs, windowStart, windowEnd) {
  const rrule = ev.rrule;
  const interval = Math.max(1, Number(rrule.INTERVAL || 1));
  const maxCount = rrule.COUNT ? Number(rrule.COUNT) : 200;
  const untilDate = rrule.UNTIL ? parseIcsDate(rrule.UNTIL) : windowEnd;
  const effectiveEnd = untilDate && untilDate < windowEnd ? untilDate : windowEnd;

  const byDays = rrule.BYDAY
    ? rrule.BYDAY.split(',').map((d) => d.replace(/[^A-Z]/g, '').slice(-2))
    : [DAY_CODES[ev.dtstart.getDay()]];

  const results = [];
  let emitted = 0;

  if (rrule.FREQ === 'DAILY') {
    const cursor = new Date(ev.dtstart.getTime());
    while (cursor <= effectiveEnd && emitted < maxCount) {
      const dateKey = cursor.toISOString().slice(0, 10);
      if (!ev.exdates.includes(dateKey) && cursor >= windowStart) {
        results.push({
          start: new Date(cursor.getTime()),
          end: new Date(cursor.getTime() + durationMs)
        });
      }
      emitted++;
      cursor.setDate(cursor.getDate() + interval);
    }
    return results;
  }

  // FREQ=WEEKLY
  const weekAnchor = new Date(ev.dtstart.getTime());
  let weekIndex = 0;

  while (weekIndex < 150 && emitted < maxCount) {
    const baseWeekStart = new Date(weekAnchor.getTime());
    baseWeekStart.setDate(weekAnchor.getDate() + weekIndex * 7 * interval);
    if (baseWeekStart > new Date(effectiveEnd.getTime() + 7 * 86400 * 1000)) break;

    for (const dayCode of byDays) {
      const targetDow = DAY_CODES.indexOf(dayCode);
      if (targetDow < 0) continue;

      const diff = targetDow - weekAnchor.getDay();
      const candidate = new Date(baseWeekStart.getTime());
      candidate.setDate(baseWeekStart.getDate() + diff);
      candidate.setHours(
        ev.dtstart.getHours(),
        ev.dtstart.getMinutes(),
        ev.dtstart.getSeconds(),
        0
      );

      if (candidate < ev.dtstart || candidate > effectiveEnd) continue;
      emitted++;
      if (emitted > maxCount) break;

      const dateKey = candidate.toISOString().slice(0, 10);
      if (!ev.exdates.includes(dateKey) && candidate >= windowStart) {
        results.push({
          start: candidate,
          end: new Date(candidate.getTime() + durationMs)
        });
      }
    }
    weekIndex++;
  }

  return results;
}

export function matchEventToModule(summary = '', description = '', modules = []) {
  const haystack = `${summary} ${description}`.toLowerCase();
  let bestMod = null;
  let bestScore = 0;

  for (const mod of modules) {
    let score = 0;
    const modName = (mod.name || '').toLowerCase().trim();
    const shortCode = (mod.shortCode || '').toLowerCase().trim();

    if (modName && haystack.includes(modName)) score += 10;
    if (shortCode && shortCode.length >= 2) {
      const codeRegex = new RegExp(`\\b${escapeRegExp(shortCode)}\\b`, 'i');
      if (codeRegex.test(haystack)) score += 8;
    }

    const words = modName.split(/\s+/).filter((w) => w.length >= 4);
    for (const w of words) {
      if (haystack.includes(w)) score += 4;
    }

    const kws = String(mod.keywords || '')
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    for (const kw of kws) {
      if (haystack.includes(kw)) score += 5;
    }

    if (score > bestScore) {
      bestScore = score;
      bestMod = mod;
    }
  }

  return bestScore >= 4 ? bestMod : null;
}

export function relinkScheduleToModules(events, modules) {
  return (events || []).map((ev) => {
    if (ev.manualLock && ev.moduleId && modules.some((m) => m.id === ev.moduleId)) {
      return ev;
    }
    const matched = matchEventToModule(ev.summary, ev.description, modules);
    return {
      ...ev,
      moduleId: matched ? matched.id : (modules.some((m) => m.id === ev.moduleId) ? ev.moduleId : '')
    };
  });
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
