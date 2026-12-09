/*
 * LectureFlow Cloud — KaTeX + Editorial Markdown Renderer, PDF-Seitenzähler & Insights-SVGs
 * Schützt LaTeX-Ausdrücke ($...$, $$...$$, \(...\), \[...\]) vor Markdown-Parser-Kollisionen,
 * hebt Kausalitäts-Pfeile (->) & Skript-Seitenverweise hervor und rendert WPM-Gauge & Heatmap.
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderLatexToHtml(latex, displayMode = false) {
  const clean = String(latex || '').trim();
  if (!clean) return '';
  if (window.katex && typeof window.katex.renderToString === 'function') {
    try {
      return window.katex.renderToString(clean, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        trust: false
      });
    } catch (_) {}
  }
  return `<code class="math-fallback ${displayMode ? 'math-block' : ''}">${escapeHtml(clean)}</code>`;
}

export function renderRichMarkdown(markdown) {
  if (!markdown) return '';

  const mathTokens = [];
  const stashMath = (expr, displayMode) => {
    const id = `@@LF_MATH_${mathTokens.length}@@`;
    mathTokens.push({ id, html: renderLatexToHtml(expr, displayMode) });
    return id;
  };

  let text = String(markdown);

  // 1. Block-Mathe ($$...$$ und \[...\]) sichern
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, m) => `\n${stashMath(m, true)}\n`);
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `\n${stashMath(m, true)}\n`);

  // 2. Inline-Mathe (\( ... \) und $ ... $) sichern
  text = text.replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => stashMath(m, false));
  text = text.replace(/(^|[^\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$/g, (full, prefix, m) => {
    return `${prefix}${stashMath(m, false)}`;
  });

  // 3. HTML escapen
  const lines = text.split(/\r?\n/);
  const out = [];
  let listStack = 0;
  let inCodeBlock = false;
  let codeLines = [];

  const closeListsTo = (targetLevel) => {
    while (listStack > targetLevel) {
      out.push('</ul>');
      listStack--;
    }
  };

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith('```')) {
      closeListsTo(0);
      if (!inCodeBlock) {
        inCodeBlock = true;
        codeLines = [];
      } else {
        out.push(`<pre class="md-code"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        inCodeBlock = false;
      }
      continue;
    }

    if (inCodeBlock) {
      codeLines.push(rawLine);
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed) {
      closeListsTo(0);
      continue;
    }

    // Überschriften
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      closeListsTo(0);
      const level = Math.min(4, hMatch[1].length + 1);
      out.push(`<h${level} class="md-h">${formatInlineMarkdown(hMatch[2])}</h${level}>`);
      continue;
    }

    // Hierarchische Bullet- & Nummerierte Listen
    const ulMatch = rawLine.match(/^(\s*)([-*•]|\d+\.)\s+(.+)$/);
    if (ulMatch) {
      const indentSpaces = ulMatch[1].replace(/\t/g, '  ').length;
      const desiredDepth = Math.min(3, Math.floor(indentSpaces / 2) + 1);
      while (listStack < desiredDepth) {
        out.push('<ul class="md-list">');
        listStack++;
      }
      closeListsTo(desiredDepth);
      out.push(`<li>${formatInlineMarkdown(ulMatch[3])}</li>`);
      continue;
    }

    closeListsTo(0);

    // Blockquote
    if (trimmed.startsWith('>')) {
      out.push(`<blockquote class="md-quote">${formatInlineMarkdown(trimmed.replace(/^>\s*/, ''))}</blockquote>`);
      continue;
    }

    // Alleinstehender Mathe-Block
    if (/^@@LF_MATH_\d+@@$/.test(trimmed)) {
      out.push(`<div class="md-math-display">${trimmed}</div>`);
      continue;
    }

    out.push(`<p class="md-p">${formatInlineMarkdown(trimmed)}</p>`);
  }

  closeListsTo(0);
  if (inCodeBlock && codeLines.length) {
    out.push(`<pre class="md-code"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }

  let html = out.join('\n');

  // 4. Gesicherte KaTeX-Blöcke zurücksetzen
  for (const tok of mathTokens) {
    html = html.split(tok.id).join(tok.html);
  }

  return html;
}

function formatInlineMarkdown(line) {
  let s = escapeHtml(line);

  // Inline-Code `...`
  s = s.replace(/`([^`]+)`/g, '<code class="md-inline-code">$1</code>');

  // Fett & Kursiv
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');

  // Skript-Seitenangaben hervorheben: [Skript S. 20-30] oder (Skript S. 24)
  s = s.replace(
    /\[((?:Skript|Seite|S\.)[^\]]{1,36})\]/gi,
    '<span class="script-ref-pill">$1</span>'
  );

  // Kausalitäts-Pfeile (-> oder =&gt;) editorial hervorheben
  s = s.replace(/\s*-&gt;\s*/g, ' <span class="causal-arrow" title="Kausalität / Folgerung">→</span> ');
  s = s.replace(/\s*=&gt;\s*/g, ' <span class="causal-arrow" title="Implikation">⇒</span> ');

  return s;
}

/* ==================== PDF SEITENZAHL IM BROWSER AUSLESEN ==================== */

export async function countPdfPages(pdfBlob) {
  if (!pdfBlob) return 0;

  // 1. Exakt über PDF.js (falls geladen)
  if (window.pdfjsLib && typeof window.pdfjsLib.getDocument === 'function') {
    try {
      const buf = await pdfBlob.arrayBuffer();
      const loadingTask = window.pdfjsLib.getDocument({ data: buf });
      const pdf = await loadingTask.promise;
      const num = pdf.numPages;
      pdf.destroy?.();
      if (num > 0) return num;
    } catch (_) {}
  }

  // 2. Reiner Offline-Binär-Fallback (/Type /Page Zählung im PDF-Stream)
  try {
    const buf = await pdfBlob.arrayBuffer();
    const latin = new TextDecoder('latin1').decode(buf);
    const matches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
    if (matches && matches.length > 0) return matches.length;

    const countMatches = [...latin.matchAll(/\/Count\s+(\d+)/g)].map((m) => Number(m[1]));
    if (countMatches.length > 0) return Math.max(...countMatches);
  } catch (_) {}

  return 0;
}

/* ==================== SPEAKING INSIGHTS: SVG WPM GAUGE & 12-WOCHEN HEATMAP ==================== */

export function renderWpmGaugeSvg(wpm = 0) {
  const clamped = Math.max(0, Math.min(220, Number(wpm || 0)));
  const minW = 60;
  const maxW = 210;
  const norm = Math.max(0, Math.min(1, (clamped - minW) / (maxW - minW)));

  // Halbkreis von 180° (links) bis 0° (rechts)
  const cx = 130;
  const cy = 122;
  const r = 92;

  const angleForWpm = (val) => {
    const t = Math.max(0, Math.min(1, (val - minW) / (maxW - minW)));
    return Math.PI * (1 - t);
  };

  const ptAt = (ang) => ({
    x: (cx + r * Math.cos(ang)).toFixed(1),
    y: (cy - r * Math.sin(ang)).toFixed(1)
  });

  const pStart = ptAt(Math.PI);
  const pEnd = ptAt(0);
  const pIdealStart = ptAt(angleForWpm(120));
  const pIdealEnd = ptAt(angleForWpm(150));
  const needleAng = Math.PI * (1 - norm);
  const needleTip = {
    x: (cx + (r - 14) * Math.cos(needleAng)).toFixed(1),
    y: (cy - (r - 14) * Math.sin(needleAng)).toFixed(1)
  };

  let zoneLabel = 'Noch keine Messung';
  let zoneClass = 'muted';
  if (wpm > 0) {
    if (wpm >= 120 && wpm <= 150) {
      zoneLabel = 'Optimaler Vortragsbereich (120–150 WPM)';
      zoneClass = 'optimal';
    } else if (wpm < 120) {
      zoneLabel = 'Etwas ruhig / bedächtig (< 120 WPM)';
      zoneClass = 'slow';
    } else {
      zoneLabel = 'Etwas schnell (> 150 WPM)';
      zoneClass = 'fast';
    }
  }

  return `
    <div class="wpm-gauge-box">
      <svg viewBox="0 0 260 152" class="wpm-gauge-svg" aria-label="WPM Tacho">
        <!-- Hintergrundbogen -->
        <path d="M ${pStart.x} ${pStart.y} A ${r} ${r} 0 0 1 ${pEnd.x} ${pEnd.y}"
              fill="none" stroke="var(--border)" stroke-width="16" stroke-linecap="round"/>
        <!-- Zielkorridor 120-150 WPM in Teal -->
        <path d="M ${pIdealStart.x} ${pIdealStart.y} A ${r} ${r} 0 0 1 ${pIdealEnd.x} ${pIdealEnd.y}"
              fill="none" stroke="var(--teal)" stroke-width="16" stroke-linecap="butt"/>
        <!-- Tachonadel -->
        ${
          wpm > 0
            ? `<line x1="${cx}" y1="${cy}" x2="${needleTip.x}" y2="${needleTip.y}"
                     stroke="var(--amber)" stroke-width="3.5" stroke-linecap="round"/>`
            : ''
        }
        <circle cx="${cx}" cy="${cy}" r="6.5" fill="var(--text-main)"/>
        <text x="${cx}" y="${cy - 22}" text-anchor="middle" class="gauge-value">${wpm > 0 ? Math.round(wpm) : '—'}</text>
        <text x="${cx}" y="${cy + 18}" text-anchor="middle" class="gauge-sub">WPM (Ziel: 120–150)</text>
        <text x="34" y="142" text-anchor="middle" class="gauge-tick">60</text>
        <text x="${pIdealStart.x}" y="${Number(pIdealStart.y) - 12}" text-anchor="middle" class="gauge-tick teal">120</text>
        <text x="${pIdealEnd.x}" y="${Number(pIdealEnd.y) - 12}" text-anchor="middle" class="gauge-tick teal">150</text>
        <text x="226" y="142" text-anchor="middle" class="gauge-tick">210</text>
      </svg>
      <div class="gauge-caption ${zoneClass}">${escapeHtml(zoneLabel)}</div>
    </div>
  `;
}

export function render12WeekHeatmapHtml(recordings = []) {
  const countsByDate = {};
  for (const r of recordings) {
    const d = (r.date || '').slice(0, 10);
    if (!d) continue;
    countsByDate[d] = (countsByDate[d] || 0) + 1;
  }

  const today = new Date();
  today.setHours(12, 0, 0, 0);
  // Auf Sonntag/Montag-Raster für 12 Wochen (84 Tage) ausrichten
  const dow = (today.getDay() + 6) % 7; // Montag = 0
  const endMonday = new Date(today.getTime());
  endMonday.setDate(today.getDate() - dow);

  const startMonday = new Date(endMonday.getTime());
  startMonday.setDate(endMonday.getDate() - 11 * 7);

  const weeksHtml = [];
  for (let w = 0; w < 12; w++) {
    const cells = [];
    for (let d = 0; d < 7; d++) {
      const cellDate = new Date(startMonday.getTime());
      cellDate.setDate(startMonday.getDate() + w * 7 + d);
      const iso = cellDate.toISOString().slice(0, 10);
      const cnt = countsByDate[iso] || 0;
      const lvl = cnt === 0 ? 0 : cnt === 1 ? 1 : cnt === 2 ? 2 : 3;
      const isFuture = cellDate > today;
      cells.push(
        `<div class="heat-cell lvl-${lvl} ${isFuture ? 'future' : ''}" title="${iso}: ${cnt} Sitzung(en)"></div>`
      );
    }
    weeksHtml.push(`<div class="heat-col">${cells.join('')}</div>`);
  }

  return `
    <div class="heatmap-wrap">
      <div class="heatmap-days">
        <span>Mo</span><span>Mi</span><span>Fr</span><span>So</span>
      </div>
      <div class="heatmap-grid">${weeksHtml.join('')}</div>
    </div>
  `;
}

export function formatDuration(sec) {
  const total = Math.max(0, Math.round(Number(sec || 0)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatClockTimer(sec) {
  const total = Math.max(0, Math.floor(Number(sec || 0)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
