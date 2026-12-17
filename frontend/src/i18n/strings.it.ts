import type { StringKey } from "./index";

/**
 * Italian table. `Record<StringKey, string>` — a missing or overtyped key
 * here is a TypeScript error against `en.ts`'s type, the completeness proof.
 *
 * Register: factual, terse, device-like, tu-form (never "Lei") — the German
 * original in `strings.de.ts` is the tone template.
 *
 * Fixed terminology: Transkript → trascrizione, Sprecher → parlante,
 * Ordner → cartella, Speicherort → posizione, Modell → modello, Aufnahme →
 * registrazione.
 */
export const it: Record<StringKey, string> = {
  "speaker.label": "Parlante {n}",

  "engine.modelStalled":
    "Il caricamento del modello non risponde più — ricarica la pagina e riprova.",
  "engine.webgpuUnsupported":
    "Questo dispositivo o browser non supporta WebGPU — la trascrizione non può funzionare qui. È necessario un Chrome o Edge aggiornato.",
  "engine.workerCrashed": "Il worker di trascrizione è andato in crash.",
  "engine.workerCrashedDetail": "Il worker di trascrizione è andato in crash: {detail}",

  // Device-label characters, not language — kept byte-identical (see en.ts).
  "format.hours": "H",
  "format.minutes": "MIN",

  "header.brandLocal": "local",
  "header.brandRec": "Rec",
  // Tone, not a literal translation — same terse stance as the German original.
  "header.subtitleTagline": "Trascrizione che non lascia mai il tuo dispositivo",
  "header.subtitleFlightMode": "Attiva la modalità aereo. Continua a funzionare.",

  "device.micCaption": "Microfono",
  "device.recBadge": "REC",
  "device.status": "WEBGPU · NET 0",

  "error.importFailedDetailFallback": "Impossibile elaborare l'audio",

  "annotation.unknownErrorFallback": "errore sconosciuto",

  "meeting.noSystemAudioHint":
    "Nessun audio di sistema ricevuto — nella condivisione attiva la casella «Condividi audio» e riavvia.",
  "meeting.captureFailedHint": "Impossibile catturare l'audio di sistema.",

  // ALL CAPS kept — the typewriter in DemoLoop.tsx counts characters.
  "demo.line1": "NESSUN DATO LASCIA MAI IL TUO DISPOSITIVO.",
  "demo.line2": "CARICA IL MODELLO UNA VOLTA — ~1.5 GB.",
  "demo.line3": "POI MODALITÀ AEREO. CONTINUA A FUNZIONARE.",
  "demo.line4": "PREMI REGISTRAZIONE E PARLA",

  "device.lineInLabel": "LINE IN",

  "firstRun.idleMessage":
    "Scarica una volta ~1.5 GB. Da quel momento tutto funziona offline sul tuo dispositivo — non viene mai inviato nulla.",
  "firstRun.startDownload": "Carica modello",
  "firstRun.downloadingMessage": "Il modello è in caricamento. Solo una volta.",
  "firstRun.downloadProgress": "{mb} MB / ~1500 MB · {pct}%",
  "firstRun.decodingLabel": "File in decodifica",
  "firstRun.transcribingLabel": "Trascrizione in corso",
  "firstRun.elapsedSince": "in corso da {elapsed}",
  "firstRun.longRunningNote":
    "Le registrazioni lunghe richiedono qualche minuto — continua in background.",

  "common.retry": "Riprova",

  "import.needsFolderMessage":
    "Manca la posizione — lì verrà scritta la trascrizione. Poi si parte.",
  "import.message":
    "Carica un file audio esistente — elaborato interamente sul dispositivo. Niente lascia il tuo dispositivo.",
  "import.pickFile": "Scegli file",
  "import.selected": "Selezionato: «{name}» — elaborazione in corso …",
  "import.selectedPending": "Scelto: «{name}»",

  "setup.chooseFolder": "Scegli cartella",

  "language.label": "Lingua della registrazione",
  // Language names — kept byte-identical across all five tables (see en.ts).
  "language.de": "Deutsch",
  "language.en": "English",
  "language.it": "Italiano",
  "language.fr": "Français",
  "language.es": "Español",

  "localeSwitch.label": "Lingua dell'interfaccia",

  "transcript.jumpToLive": "↓ LIVE",
  "transcript.rangeGap": "[— sezione illeggibile; qui manca dell’audio —]",

  "meeting.recordingLabel": "Registrazione in corso",
  "meeting.recordingHint":
    "Microfono e audio della riunione vengono registrati. Trascrizione e parlanti seguono dopo lo stop.",
  "meeting.needsFolderMessage": "Scegli prima una posizione — poi avvia la riunione.",
  "meeting.shareInstruction":
    "Premi «Registra», poi nella finestra di condivisione scegli «Schermo intero» e attiva «Condividi audio».",
  "meeting.aside": "Cuffie consigliate — altrimenti il microfono capta due volte l'altoparlante.",

  "mic.deniedHeadline": "Accesso al microfono negato.",
  "mic.deniedDetail": "Consenti l'accesso al microfono nel browser, poi riprova.",

  "mode.ariaLabel": "Tipo di ingresso",
  "mode.record": "Registrazione locale",
  "mode.import": "Carica file",
  "mode.meeting": "Riunione online",

  "record.startLabel": "Avvia registrazione",
  "record.stopLabel": "Ferma registrazione",

  "setup.micFolderMessage":
    "Scegli prima la posizione e consenti il microfono — poi avvia la registrazione con il pulsante rosso al centro.",
  "setup.chooseLocation": "Scegli posizione",
  "setup.writeNote": "Trascrizione e audio vengono scritti continuamente in questa cartella.",
  "setup.readyMessage": "Pronto. Avvia la registrazione con il pulsante rosso al centro.",
  "setup.readyNoteWithFolder": "Posizione: {folder} Microfono consentito.",
  "setup.readyNoteDefault": "Posizione scelta. Microfono consentito.",

  "recovery.headline": "REGISTRAZIONE INTERROTTA — {duration}",
  "recovery.resume": "Riprendi",
  "recovery.discard": "Scarta",

  "speaker.nameForLabel": "Nome per {label}",

  "steps.transcriptionDone": "Trascrizione completata",
  "steps.recordingStopped": "Registrazione fermata",
  "steps.savedIn": "Salvato in {folder}",
  "steps.saved": "Salvato",
  "steps.saving": "Salvataggio …",
  "steps.speakersDetected": "Parlanti rilevati",
  "steps.finishedSaved": "Fatto — trascrizione salvata",
  "steps.modelLoaded": "Modello caricato",
  "steps.locationSet": "Posizione impostata",
  "steps.locationChooseFolder": "Posizione — scegli cartella",
  "steps.locationChooseAtStart": "Posizione — scelta all'avvio",
  "steps.transcribingFile": "File in trascrizione …",
  "steps.pickAndTranscribe": "Scegli file e trascrivi",
  "steps.meetingTranscribing": "Trascrizione in corso …",
  "steps.recordMeeting": "Registra riunione",
  "steps.recording": "Registrazione",

  "annotation.detecting": "Rilevamento parlanti",

  "stopped.retryDetection": "Ripeti rilevamento parlanti",
  "stopped.reDetect": "Rileva di nuovo",
  "stopped.detectSpeakers": "Rileva parlanti",
  "stopped.speakerCountAriaLabel": "Numero di parlanti",
  "stopped.correctSpeakerCount": "Correggi numero di parlanti:",
  "stopped.speakerCountLabel": "Numero di parlanti:",
  // Kept as "Auto" — a shared root with the German original, not a forgotten translation.
  "stopped.autoChip": "Auto",
  "stopped.detectionUnavailable":
    "Rilevamento parlanti non possibile: {error} — la trascrizione è salvata per intero. Dettagli nella console del browser.",

  "clear.withRefresh": "Cancella e ricarica",
  "clear.withRefreshHint":
    "Elimina le registrazioni memorizzate localmente, scarica di nuovo l’app dal server e ricarica la pagina. I file nella cartella scelta e i modelli scaricati restano.",

  "vu.label": "IN",

  // The speaker labels in the prompt below (`Parlante 1, Parlante 2, …`) follow this table's own
  // UI locale and are literally what `speaker.label` above produces — an Italian session writes
  // "Parlante 1" into `transkript-sprecher.txt`, and the prompt must describe that exact file.
  // The filenames themselves stay untranslated (real, language-independent names from `src/output/`).
  "info.buttonLabel": "Come funziona",
  "info.backLabel": "Indietro",

  "info.whatHeading": "Cosa succede qui",
  "info.what1": "localRec trascrive ciò che viene detto — direttamente sul tuo dispositivo.",
  "info.what2":
    "Al primo avvio scarichi una volta sola un modello vocale; dopo di che l'app non ha più bisogno di internet.",
  "info.what3":
    "Registrazione, trascrizione e rilevamento dei parlanti vengono elaborati tutti qui, su questo dispositivo — niente viene caricato, non ci sono account e non c'è nessuna analisi dei dati.",
  "info.what4":
    "Quello che conta sono i file nella cartella che hai scelto: sono loro il risultato.",
  "info.what5":
    "Quello che il browser conserva oltre a questo è solo una memoria temporanea — puoi cancellarla quando vuoi.",

  "info.stepsHeading": "In tre passi",
  "info.step1": "Scegli una cartella — lì verranno scritti trascrizione e audio.",
  "info.step2": "Premi il pulsante rosso, parla, premilo di nuovo. Questa era la registrazione.",
  "info.step3":
    "«Rileva parlanti» — divide la trascrizione tra le singole voci. Ci vogliono alcuni minuti.",

  "info.summaryHeading": "Alla fine: fatti fare un riassunto",
  "info.summaryIntro":
    "Per il riassunto conviene usare un grande modello linguistico a tua scelta. Qui trovi due istruzioni già pronte da copiare — allega il file, incolla il testo, fatto.",
  // KTD10, non-negotiable.
  "info.summaryDeviceLimit":
    "Quest'ultimo passo lascia il tuo dispositivo — decidi tu cosa copi e dove.",

  "info.promptSpeakerLabel": "Riunione con parlanti (transkript-sprecher.txt)",
  "info.promptSpeakerText":
    "In allegato la trascrizione di una riunione, creata automaticamente.\n\nLe etichette dei parlanti (Parlante 1, Parlante 2, …) sono stimate acusticamente e non sono sempre giuste: ai cambi di parlante una singola frase può finire attribuita al parlante sbagliato. Correggi tacitamente questi evidenti errori di attribuzione, quando il contesto lo rende inequivocabile, e non fare domande.\n\nRiassumi: di cosa si è parlato · cosa è stato deciso · cosa è rimasto in sospeso · chi si occupa di cosa.\n\nAttieniti a ciò che c'è nel testo. Non inventare nulla e, se qualcosa resta poco chiaro, scrivilo.",

  "info.promptSimpleLabel": "Trascrizione semplice (transkript.txt)",
  "info.promptSimpleText":
    "In allegato la trascrizione di una registrazione, creata automaticamente — può contenere errori di ascolto.\n\nRiassumi: di cosa si è parlato · cosa è stato deciso · cosa è rimasto in sospeso · chi si occupa di cosa, per quanto è riconoscibile.\n\nAttieniti a ciò che c'è nel testo. Non inventare nulla e, se qualcosa resta poco chiaro, scrivilo.",

  "info.copyLabel": "Copia",
  "info.copiedLabel": "Copiato.",
  "info.copyFailedLabel": "Copia non riuscita.",

  "info.disclaimerHeading": "Senza garanzia",
  "info.disclaimerText":
    "localRec è uno strumento privato e viene fornito così com'è. Trascrizione e rilevamento dei parlanti nascono in modo automatico e possono contenere errori — verifica ciò che per te è importante. Nessuno può rispondere di danni o di cose sfuggite.",

  // Firefox has no File System Access API, so `createFileSink()` always resolves to the OPFS
  // fallback with no folder picker. These keys replace the "folder chosen" copy wherever
  // `sinkIsFallback` is true (App.tsx).
  "setup.readyNoteFallback":
    "Nessun accesso diretto a una cartella in questo browser — i file sono pronti per il download alla fine. Microfono consentito.",
  "meeting.fallbackNote":
    "Nessun accesso diretto a una cartella in questo browser — i file sono pronti per il download alla fine.",
  "import.fallbackNote":
    "Nessun accesso diretto a una cartella in questo browser — i file sono pronti per il download alla fine.",
  "steps.locationFallback": "Nessun accesso alla cartella — salvato nel browser",
  "steps.savedFallback": "Salvato nel browser — download qui sotto",
  "stopped.downloadsHeading": "Scarica i file",
  "stopped.downloadsNote":
    "Questo browser non consente l'accesso diretto a una cartella, quindi non è stato scritto nulla automaticamente su disco. I file sono pronti per il download qui:",

  "consent.note":
    "Con l'avvio confermi: tutti i partecipanti sono al corrente della registrazione e sono d'accordo.",

  "mobile.runsOnDesktopLabel": "Da aprire sul computer",
  "mobile.runsOnDesktopBody":
    "La trascrizione viene calcolata sul tuo dispositivo, e per questo serve un computer con Chrome o Edge. Il modello si scarica lì una volta sola, circa 1,5 GB, poi tutto funziona offline.",
  "mobile.fact1": "localRec registra quando sei pronto — direttamente sul tuo dispositivo.",
  "mobile.fact2":
    "Registrazione, trascrizione e rilevamento dei parlanti vengono elaborati tutti sul tuo dispositivo — niente viene caricato, non ci sono account e non c'è nessuna analisi dei dati.",

  "errorBoundary.headline": "La schermata è andata in crash. La registrazione su disco è intatta.",
  "runStatus.dismissLabel": "Chiudi messaggio",
  "annotation.rangeProgress": "Sezione {done} di {total}",
  "annotation.stalled": "Il riconoscimento dei parlanti non risponde più.",
  "annotation.workerBusy":
    "Il riconoscimento dei parlanti sta ancora chiudendo una passata abbandonata — non può ancora partirne una nuova. Ricarica la pagina se non si risolve da solo.",
  "annotation.workerRecreated":
    "Il riconoscimento dei parlanti è stato riavviato dopo un blocco — questa passata è stata abbandonata. Riprova.",

  "problem.AUDIO_EMPTY_FILE": "Il file selezionato non contiene audio.",
  "problem.AUDIO_DECODE_REJECTED":
    "Non è stato possibile aprire questo file, oppure il suo codec audio non è decodificabile da questo browser.",
  "problem.AUDIO_NO_AUDIO_TRACK":
    "Questo file non contiene una traccia audio utilizzabile dal lettore.",
  // No key for AUDIO_RANGE_READ_FAILED — folds into problem.RANGE_FAILED's count instead.
  "problem.MODEL_LOAD_FAILED": "Impossibile caricare il modello.",
  "problem.IMPORT_FAILED": "Elaborazione non riuscita.",
  "problem.APP_CRASHED": "La schermata è andata in crash. La registrazione su disco è intatta.",
  "problem.RECORDING_UNREADABLE":
    "Non è stato possibile rileggere il file registrato — la trascrizione e l’audio sono salvati, ma il riconoscimento dei parlanti non è possibile per questa registrazione.",
  "problem.TRANSCRIPT_WRITE_FAILED": "Attenzione: la trascrizione non viene più salvata.",
  "problem.AUDIO_WRITE_FAILED": "Attenzione: l'audio non viene più salvato.",
  "problem.RANGE_FAILED":
    "{count} sezioni su {total} sono illeggibili — l’elaborazione è proseguita e le lacune sono segnalate nella trascrizione.",
  "problem.RANGE_EMPTY":
    "{count} sezioni su {total} non contenevano audio decodificabile — la trascrizione è vuota in quei punti.",
  "problem.DIARIZATION_SKIPPED":
    "Il riconoscimento dei parlanti è stato saltato per questa elaborazione — la trascrizione in sé non ne risente.",
  "problem.MIC_SILENT":
    "Nessun segnale dal microfono — viene registrata solo la controparte. La registrazione prosegue. Controlla il dispositivo di ingresso (le cuffie Bluetooth cambiano spesso modalità all'inizio di una chiamata) oppure riavvia la registrazione.",
  "problem.ANNOTATION_BUSY":
    "Il riconoscimento dei parlanti è già in corso — una seconda passata non può essere eseguita contemporaneamente.",
  "problem.RECOVERY_SCAN_FAILED": "Errore imprevisto in background: {error}",
  "problem.UNEXPECTED_REJECTION": "Errore imprevisto in background: {error}",
  "problem.UNEXPECTED_ERROR": "Errore imprevisto: {error}",
  "problem.RECORD_START_FAILED":
    "Non è stato possibile avviare la registrazione — non viene registrato nulla. Riprova.",
  "problem.MEETING_START_FAILED":
    "Non è stato possibile avviare la registrazione della riunione — non viene registrato nulla. Riprova.",
};
