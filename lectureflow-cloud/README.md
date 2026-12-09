# LectureFlow Cloud — Hörsaal-Studio, Skript-KI & Klausur-Coach (PWA)

**100 % Client-Side Web-App (Vanilla HTML/CSS/JS, kein Build-Step, kein lokaler Server)** — optimiert für das **Samsung Galaxy Tab S8** (Touch, S-Pen, Split-Screen neben Samsung Notes, Wake Lock) und den **Windows-PC**, sofort deploybar auf **GitHub Pages**.

---

## Architektur-Highlights

1. **Google Drive Sync (`LectureFlow_Data/`) + Offline-Puffer (`IndexedDB`)**
   - Direkter Browser-Login über **Google Identity Services (OAuth 2.0)** + **Google Drive REST API v3** (`drive.file`).
   - Legt automatisch `LectureFlow_Data/` inklusive Unterordnern pro Studienmodul an und synchronisiert Skript-PDFs, Audio-Aufnahmen, Transkripte, Master-Zusammenfassungen, Formelsammlungen, `.ics`-Stundenplan und Lernfortschritt zwischen **Galaxy Tab S8** und **Windows-PC**.
   - **Hörsaal-Offline-Schutz:** Während einer Aufnahme sichert `MediaRecorder` alle **3 Sekunden** Audio-Chunks samt Live-Notizen und S-Pen-Skizzen direkt in `IndexedDB` (inkl. automatischer Crash-Recovery beim nächsten App-Start und Auto-Sync bei wiederkehrendem WLAN).

2. **Direkte Gemini File API im Browser (`gemini-2.5-flash` / `gemini-2.5-pro`)**
   - **Vorlesungs-Modus:** Filtert Nebengespräche & Füllwörter heraus, gleicht das Audio direkt mit dem hinterlegten **Modul-Skript (`.pdf`)** ab, erkennt die behandelten Seiten (*Status Quo*, z. B. *„Seite 30 von 140“*) und pflegt die neue Sitzung chronologisch in das wachsende **Semester-Gesamtdokument (Master-Zusammenfassung)** ein.
   - **Speaking Trainer:** Misst WPM (Zielkorridor 120–150 WPM), erkennt Füllwörter (*„ähm“, „quasi“, „halt“, „sozusagen“…*) mit **klickbaren Audio-Zeitstempeln** sowie akustische Sprechpausen $\ge 1{,}5\,\text{s}$ und erstellt Rhetorik-Coaching.

3. **Stundenplan (`.ics`), Vor-/Nacharbeitung, Klausur-Trainer & KaTeX-Formelsammlung**
   - **`.ics`-Import:** Liest Einzel- und Wochentags-Serientermine (`RRULE:FREQ=WEEKLY`) aus Samsung Kalender / DHBW-Stundenplan ein und verknüpft sie mit deinen Modul-Ordnern.
   - **2-Minuten-Briefing (Vorarbeitung):** Liest ab deinem aktuellen Status Quo die **nächsten 10–15 Seiten** im Skript-PDF und liefert Kernthemen + Leitfragen für den Hörsaal.
   - **3-Fragen-Quiz (Nacharbeitung):** Generiert Verständnis- & Rechenfragen zu jeder Vorlesung und bewertet deine Antworten mit Schritt-für-Schritt-Herleitung.
   - **Klausur-Trainer + S-Pen-Rechenweg-Korrektur:** Generiert Übungsaufgaben oder 90-Min.-Probeklausuren (*„Bis Status Quo“* oder *„Gesamtes Skript“*). Lade deinen gerechneten Lösungsweg als **PDF oder Foto aus Samsung Notes** hoch — Gemini prüft Schritt für Schritt auf Vorzeichen-, Einheiten- und Formelfehler.
   - **Automatische Formelsammlung:** Extrahiert alle Gleichungen aus Skript & Transkripten, rendert sie mit **KaTeX** und erklärt Variablen, SI-Einheiten und typische Klausur-Fallen.

---

## Schnellstart & Deployment auf GitHub Pages

Da kein Build-Step existiert, kann der komplette Ordner `lectureflow-cloud/` direkt als GitHub-Repository veröffentlicht werden:

1. Neues GitHub-Repository erstellen und den Inhalt von `lectureflow-cloud/` (inkl. `.nojekyll`) pushen.
2. Auf GitHub unter **Settings → Pages → Build and deployment** den Branch `main` (Root `/`) auswählen.
3. Nach ca. 30 Sekunden läuft die PWA unter `https://<dein-username>.github.io/<repo-name>/`.

### Lokaler Test am Windows-PC
Starte einen beliebigen statischen HTTP-Server im Ordner `lectureflow-cloud/`, z. B.:
```powershell
npx serve . -l 8080
# oder: python -m http.server 8080
```

---

## Einmalige Einrichtung in der App (Einstellungen)

1. **Gemini API-Key:** Erstelle kostenlos einen API-Key im [Google AI Studio](https://aistudio.google.com/) und trage ihn unter **Einstellungen → Google Gemini API-Engine** ein.
2. **Google Drive OAuth Client-ID (für Tab S8 ↔ PC Sync):**
   - Aktiviere in der [Google Cloud Console](https://console.cloud.google.com/) die **Google Drive API**.
   - Erstelle unter *Anmeldedaten* eine **OAuth 2.0-Client-ID (Typ: Webanwendung)**.
   - Füge unter **Autorisierte JavaScript-Quellen** deine GitHub-Pages-Domain (`https://<dein-username>.github.io`) hinzu.
   - Kopiere die Client-ID in **Einstellungen → Google Drive Geräte-Sync** und klicke auf **„Mit Google Drive verbinden“**.
3. **Auf dem Samsung Galaxy Tab S8 als App installieren:**
   - Öffne deine GitHub-Pages-URL in Chrome oder Samsung Internet.
   - Tippe auf **„App installieren“ / „Zum Startbildschirm hinzufügen“** — LectureFlow startet fortan im Vollbild- oder **Split-Screen-Modus** direkt neben **Samsung Notes**.
