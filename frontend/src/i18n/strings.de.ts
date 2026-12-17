import type { StringKey } from "./index";

/**
 * German string table. `Record<StringKey, string>` (not `Partial`): a
 * missing or overtyped key here is a TypeScript error — the completeness
 * proof, no separate sync test needed.
 */
export const de: Record<StringKey, string> = {
  "speaker.label": "Sprecher {n}",

  "engine.modelStalled":
    "Modell-Laden reagiert nicht mehr — bitte Seite neu laden und erneut versuchen.",
  "engine.webgpuUnsupported":
    "Dieses Gerät oder dieser Browser unterstützt kein WebGPU — die Transkription kann hier nicht laufen. Aktueller Chrome oder Edge wird benötigt.",
  // `engine.test.ts` pins this exact German literal — changing the text breaks that test.
  "engine.workerCrashed": "Transkriptions-Worker abgestürzt.",
  "engine.workerCrashedDetail": "Transkriptions-Worker abgestürzt: {detail}",

  "format.hours": "H",
  "format.minutes": "MIN",

  "header.brandLocal": "local",
  "header.brandRec": "Rec",
  "header.subtitleTagline": "Transkription, die dein Gerät nie verlässt",
  "header.subtitleFlightMode": "Flugmodus einschalten. Es läuft weiter.",

  "device.micCaption": "Mikrofon",
  "device.recBadge": "REC",
  "device.status": "WEBGPU · NET 0",

  "error.importFailedDetailFallback": "Audio konnte nicht verarbeitet werden",

  "annotation.unknownErrorFallback": "unbekannter Fehler",

  "meeting.noSystemAudioHint":
    'Kein Systemaudio erhalten — beim Teilen das Häkchen „Audio freigeben" setzen und erneut starten.',
  "meeting.captureFailedHint": "Systemaudio konnte nicht erfasst werden.",

  "demo.line1": "KEINE DATEN VERLASSEN DEIN GERÄT.",
  "demo.line2": "MODELL EINMAL LADEN — ~1.5 GB.",
  "demo.line3": "DANN FLUGMODUS. ES LÄUFT WEITER.",
  "demo.line4": "AUFNAHME DRÜCKEN UND SPRECHEN",

  "device.lineInLabel": "LINE IN",

  "firstRun.idleMessage":
    "Einmalig ~1.5 GB laden. Danach läuft alles offline auf deinem Gerät — nichts wird gesendet.",
  "firstRun.startDownload": "Modell laden",
  "firstRun.downloadingMessage": "Modell wird geladen. Kein zweites Mal.",
  "firstRun.downloadProgress": "{mb} MB / ~1500 MB · {pct}%",
  "firstRun.decodingLabel": "Datei wird dekodiert",
  "firstRun.transcribingLabel": "Transkription läuft",
  "firstRun.elapsedSince": "läuft seit {elapsed}",
  "firstRun.longRunningNote":
    "Lange Aufnahmen brauchen ein paar Minuten — es läuft weiter, im Hintergrund.",

  "common.retry": "Erneut versuchen",

  "import.needsFolderMessage":
    "Noch der Speicherort — dorthin wird die Transkription geschrieben. Danach läuft es los.",
  "import.message":
    "Vorhandene Audiodatei laden — wird vollständig on-device verarbeitet. Nichts verlässt dein Gerät.",
  "import.pickFile": "Datei wählen",
  "import.selected": "Ausgewählt: «{name}» — wird verarbeitet …",
  "import.selectedPending": "Gewählt: «{name}»",

  "setup.chooseFolder": "Ordner wählen",

  "language.label": "Sprache der Aufnahme",
  "language.de": "Deutsch",
  "language.en": "English",
  "language.it": "Italiano",
  "language.fr": "Français",
  "language.es": "Español",

  "localeSwitch.label": "Sprache der Oberfläche",

  "transcript.jumpToLive": "↓ LIVE",
  "transcript.rangeGap": "[— Abschnitt konnte nicht gelesen werden; hier fehlt Ton —]",

  "meeting.recordingLabel": "Aufnahme läuft",
  "meeting.recordingHint":
    "Mikro + Meeting-Ton werden mitgeschnitten. Transkription & Sprecher folgen nach dem Stopp.",
  "meeting.needsFolderMessage": "Zuerst einen Speicherort wählen — dann das Meeting starten.",
  "meeting.shareInstruction":
    '„Aufnahme" drücken, dann im Teilen-Dialog „Ganzer Bildschirm" wählen und „Audio freigeben" ankreuzen.',
  "meeting.aside": "Kopfhörer empfohlen — sonst nimmt das Mikro den Lautsprecher doppelt auf.",

  "mic.deniedHeadline": "Mikrofon-Zugriff abgelehnt.",
  "mic.deniedDetail": "Bitte den Mikrofonzugriff im Browser erlauben, dann erneut versuchen.",

  "mode.ariaLabel": "Eingangsart",
  "mode.record": "Lokale Aufnahme",
  "mode.import": "Datei laden",
  "mode.meeting": "Online Meeting",

  "record.startLabel": "Aufnahme starten",
  "record.stopLabel": "Aufnahme stoppen",

  "setup.micFolderMessage":
    "Zuerst den Speicherort wählen und das Mikrofon freigeben — dann mittels rotem Knopf in der Mitte die Aufnahme starten.",
  "setup.chooseLocation": "Speicherort wählen",
  "setup.writeNote": "Transkript und Audio werden fortlaufend in diesen Ordner geschrieben.",
  "setup.readyMessage": "Bereit. Mit dem roten Knopf in der Mitte die Aufnahme starten.",
  "setup.readyNoteWithFolder": "Speicherort: {folder} Mikrofon freigegeben.",
  "setup.readyNoteDefault": "Speicherort gewählt. Mikrofon freigegeben.",

  "recovery.headline": "UNTERBROCHENE AUFNAHME — {duration}",
  "recovery.resume": "Fortsetzen",
  "recovery.discard": "Verwerfen",

  "speaker.nameForLabel": "Name für {label}",

  "steps.transcriptionDone": "Transkription fertig",
  "steps.recordingStopped": "Aufnahme gestoppt",
  "steps.savedIn": "Gespeichert in {folder}",
  "steps.saved": "Gespeichert",
  "steps.saving": "Wird gespeichert …",
  "steps.speakersDetected": "Sprecher erkannt",
  "steps.finishedSaved": "Fertig — Transkript gespeichert",
  "steps.modelLoaded": "Modell geladen",
  "steps.locationSet": "Speicherort gesetzt",
  "steps.locationChooseFolder": "Speicherort — Ordner wählen",
  "steps.locationChooseAtStart": "Speicherort — beim Start wählen",
  "steps.transcribingFile": "Datei wird transkribiert …",
  "steps.pickAndTranscribe": "Datei wählen & transkribieren",
  "steps.meetingTranscribing": "Transkription läuft …",
  "steps.recordMeeting": "Meeting aufnehmen",
  "steps.recording": "Aufnahme",

  "annotation.detecting": "Sprecher werden erkannt",

  "stopped.retryDetection": "Sprecher-Erkennung erneut versuchen",
  "stopped.reDetect": "Neu erkennen",
  "stopped.detectSpeakers": "Sprecher erkennen",
  "stopped.speakerCountAriaLabel": "Anzahl Sprecher",
  "stopped.correctSpeakerCount": "Anzahl Sprecher korrigieren:",
  "stopped.speakerCountLabel": "Anzahl Sprecher:",
  "stopped.autoChip": "Auto",
  "stopped.detectionUnavailable":
    "Sprecher-Erkennung nicht möglich: {error} — das Transkript ist vollständig gespeichert. Details in der Browser-Konsole.",

  "clear.withRefresh": "Löschen & neu laden",
  "clear.withRefreshHint":
    "Löscht die lokal zwischengespeicherten Aufnahmen, holt die App frisch vom Server und lädt neu. Die Dateien im gewählten Ordner und die geladenen Modelle bleiben.",

  "vu.label": "IN",

  "info.buttonLabel": "So funktioniert es",
  "info.backLabel": "Zurück",

  "info.whatHeading": "Was hier passiert",
  "info.what1": "localRec schreibt mit, was gesprochen wird — direkt auf deinem Gerät.",
  "info.what2":
    "Beim ersten Start lädst du einmal ein Sprachmodell herunter; danach braucht die App kein Internet mehr.",
  "info.what3":
    "Aufnahme, Transkription und Sprecher-Erkennung rechnen alle hier, auf diesem Gerät — nichts wird hochgeladen, es gibt keine Konten und keine Auswertung.",
  "info.what4":
    "Was zählt, sind die Dateien im Ordner, den du gewählt hast: sie sind das Ergebnis.",
  "info.what5":
    "Was der Browser sonst noch zwischenspeichert, ist nur ein Zwischenspeicher — du darfst ihn jederzeit löschen.",

  "info.stepsHeading": "In drei Schritten",
  "info.step1": "Ordner wählen — dorthin werden Transkript und Audio geschrieben.",
  "info.step2": "Roten Knopf drücken, sprechen, wieder drücken. Das war die Aufnahme.",
  "info.step3":
    '„Sprecher erkennen" — teilt das Transkript auf die einzelnen Stimmen auf. Das dauert ein paar Minuten.',

  "info.summaryHeading": "Am Schluss: zusammenfassen lassen",
  "info.summaryIntro":
    "Für die Zusammenfassung nimmst du am besten ein grosses Sprachmodell deiner Wahl. Hier sind zwei fertige Anweisungen zum Kopieren — Datei anhängen, Text einfügen, fertig.",
  // KTD10, non-negotiable.
  "info.summaryDeviceLimit":
    "Dieser letzte Schritt verlässt dein Gerät — du entscheidest, was du wohin kopierst.",

  "info.promptSpeakerLabel": "Besprechung mit Sprechern (transkript-sprecher.txt)",
  "info.promptSpeakerText":
    "Im Anhang das Transkript einer Besprechung, automatisch erstellt.\n\nDie Sprecherlabels (Sprecher 1, Sprecher 2, …) sind akustisch geschätzt und nicht immer richtig: An Sprecherwechseln kann ein einzelner Satz dem falschen Sprecher zugeordnet sein. Korrigiere solche offensichtlichen Grenzfehler stillschweigend, wenn der Zusammenhang es eindeutig macht, und frag nicht nach.\n\nFasse zusammen: worum es ging · was entschieden wurde · was offen blieb · wer was übernimmt.\n\nHalte dich an das, was im Text steht. Erfinde nichts, und wenn etwas unklar bleibt, schreib das hin.",

  "info.promptSimpleLabel": "Einfaches Transkript (transkript.txt)",
  "info.promptSimpleText":
    "Im Anhang das Transkript einer Aufnahme, automatisch erstellt — es kann Hörfehler enthalten.\n\nFasse zusammen: worum es ging · was entschieden wurde · was offen blieb · wer was übernimmt, soweit erkennbar.\n\nHalte dich an das, was im Text steht. Erfinde nichts, und wenn etwas unklar bleibt, schreib das hin.",

  "info.copyLabel": "Kopieren",
  "info.copiedLabel": "Kopiert.",
  "info.copyFailedLabel": "Kopieren fehlgeschlagen.",

  "info.disclaimerHeading": "Ohne Gewähr",
  "info.disclaimerText":
    "localRec ist ein privates Werkzeug und wird so bereitgestellt, wie es ist. Transkript und Sprecher-Erkennung entstehen maschinell und können Fehler enthalten — prüf nach, was dir wichtig ist. Für Schäden oder Verpasstes kann niemand geradestehen.",

  // Used wherever `sinkIsFallback` applies (App.tsx) — Firefox/Safari have no
  // File System Access API, so no folder was actually chosen.
  "setup.readyNoteFallback":
    "Kein direkter Ordner-Zugriff in diesem Browser — die Dateien gibt es am Ende als Download. Mikrofon freigegeben.",
  "meeting.fallbackNote":
    "Kein direkter Ordner-Zugriff in diesem Browser — die Dateien gibt es am Ende als Download.",
  "import.fallbackNote":
    "Kein direkter Ordner-Zugriff in diesem Browser — die Dateien gibt es am Ende als Download.",
  "steps.locationFallback": "Kein Ordner-Zugriff — im Browser gespeichert",
  "steps.savedFallback": "Im Browser gespeichert — Download unten",
  "stopped.downloadsHeading": "Dateien herunterladen",
  // Longer than the three above on purpose — `StoppedScreen` shares the
  // larger `.screen` height, so there's room.
  "stopped.downloadsNote":
    "Dieser Browser erlaubt keinen direkten Ordner-Zugriff, darum wurde nichts automatisch auf die Festplatte geschrieben. Die Dateien liegen stattdessen hier zum Download bereit:",

  "consent.note":
    "Mit dem Start bestätigst du: Alle Teilnehmenden wissen von der Aufnahme und sind einverstanden.",

  "mobile.runsOnDesktopLabel": "Am Computer öffnen",
  "mobile.runsOnDesktopBody":
    "Die Transkription rechnet auf deinem Gerät und braucht dafür einen Computer mit Chrome oder Edge. Das Modell lädt dort einmalig ~1.5 GB, danach läuft alles offline.",
  // Deliberately NOT reusing `info.what1`/`info.what3` — those are written from inside the running app.
  "mobile.fact1": "localRec nimmt auf, wenn du bereit bist — direkt auf deinem Gerät.",
  "mobile.fact2":
    "Aufnahme, Transkription und Sprecher-Erkennung rechnen alle auf deinem Gerät — nichts wird hochgeladen, es gibt keine Konten und keine Auswertung.",

  // A problem that does NOT end the run needs a channel of its own
  // (R19/R22); the speaker step needs a clock and a fraction instead of
  // dots that never end (R20).
  "errorBoundary.headline":
    "Die Anzeige ist abgestürzt. Die Aufnahme auf der Platte bleibt unversehrt.",
  "runStatus.dismissLabel": "Meldung schliessen",
  "annotation.rangeProgress": "Abschnitt {done} von {total}",
  "annotation.stalled": "Die Sprechererkennung antwortet nicht mehr.",
  "annotation.workerBusy":
    "Die Sprechererkennung räumt noch einen abgebrochenen Durchgang auf — ein neuer kann noch nicht starten. Wenn das nicht von selbst vergeht, die Seite neu laden.",
  "annotation.workerRecreated":
    "Die Sprechererkennung wurde nach einem Hänger neu gestartet — dieser Durchgang ist abgebrochen. Nochmals versuchen.",

  "problem.AUDIO_EMPTY_FILE": "Die ausgewählte Datei enthält kein Audio.",
  "problem.AUDIO_DECODE_REJECTED":
    "Diese Datei konnte nicht geöffnet werden, oder ihr Audio-Codec lässt sich in diesem Browser nicht dekodieren.",
  "problem.AUDIO_NO_AUDIO_TRACK": "Diese Datei enthält keine Audiospur, die sich lesen lässt.",
  // No key for AUDIO_RANGE_READ_FAILED — folds into problem.RANGE_FAILED's count instead.
  "problem.MODEL_LOAD_FAILED": "Modell konnte nicht geladen werden.",
  "problem.IMPORT_FAILED": "Verarbeitung fehlgeschlagen.",
  "problem.APP_CRASHED":
    "Die Anzeige ist abgestürzt. Die Aufnahme auf der Platte bleibt unversehrt.",
  "problem.RECORDING_UNREADABLE":
    "Die aufgezeichnete Datei konnte nicht zurückgelesen werden — Transkript und Ton sind gespeichert, aber die Sprechererkennung ist für diese Aufnahme nicht möglich.",
  "problem.TRANSCRIPT_WRITE_FAILED": "Achtung: Transkript wird gerade nicht mehr gespeichert.",
  "problem.AUDIO_WRITE_FAILED": "Achtung: Audio wird gerade nicht mehr gespeichert.",
  "problem.RANGE_FAILED":
    "{count} von {total} Abschnitten konnten nicht gelesen werden — der Lauf ist weitergelaufen, die Lücken sind im Transkript markiert.",
  "problem.RANGE_EMPTY":
    "{count} von {total} Abschnitten enthielten keine dekodierbaren Daten — das Transkript ist an diesen Stellen leer.",
  "problem.DIARIZATION_SKIPPED":
    "Die Sprechererkennung wurde für diesen Lauf übersprungen — das Transkript selbst ist davon nicht betroffen.",
  "problem.MIC_SILENT":
    "Kein Signal vom Mikrofon — nur die Gegenseite wird aufgezeichnet. Aufnahme läuft weiter. Prüfe das Eingabegerät (Bluetooth-Headsets schalten beim Call gern um) und starte sonst neu.",
  "problem.ANNOTATION_BUSY":
    "Die Sprechererkennung läuft bereits — ein zweiter Durchgang gleichzeitig ist nicht möglich.",
  "problem.RECOVERY_SCAN_FAILED": "Unerwarteter Fehler im Hintergrund: {error}",
  "problem.UNEXPECTED_REJECTION": "Unerwarteter Fehler im Hintergrund: {error}",
  "problem.UNEXPECTED_ERROR": "Unerwarteter Fehler: {error}",
  "problem.RECORD_START_FAILED":
    "Die Aufnahme konnte nicht gestartet werden — es wird nichts aufgezeichnet. Nochmals versuchen.",
  "problem.MEETING_START_FAILED":
    "Die Meeting-Aufnahme konnte nicht gestartet werden — es wird nichts aufgezeichnet. Nochmals versuchen.",
};
