import type { StringKey } from "./index";

/**
 * French table. `Record<StringKey, string>` — a missing or overtyped key
 * here is a TypeScript error against `en.ts`'s type, the completeness proof.
 *
 * Register: factual, terse, device-like, tu-form (never "vous") — the
 * German original in `strings.de.ts` is the tone template.
 *
 * Fixed terminology: Transkript → transcription, Sprecher → locuteur
 * (follows the UI locale: "Locuteur 1" in `speakerLabel()`), Ordner →
 * dossier, Speicherort → emplacement, Modell → modèle, Aufnahme →
 * enregistrement.
 */
export const fr: Record<StringKey, string> = {
  "speaker.label": "Locuteur {n}",

  "engine.modelStalled": "Le chargement du modèle ne répond plus — recharge la page et réessaie.",
  "engine.webgpuUnsupported":
    "Cet appareil ou ce navigateur ne prend pas en charge WebGPU — la transcription ne peut pas fonctionner ici. Une version récente de Chrome ou Edge est nécessaire.",
  "engine.workerCrashed": "Le worker de transcription a planté.",
  "engine.workerCrashedDetail": "Le worker de transcription a planté : {detail}",

  // Device-label characters, not language — kept byte-identical (see en.ts).
  "format.hours": "H",
  "format.minutes": "MIN",

  "header.brandLocal": "local",
  "header.brandRec": "Rec",
  // Tone, not a literal translation — same terse stance as the German original.
  "header.subtitleTagline": "La transcription qui ne quitte jamais ton appareil",
  "header.subtitleFlightMode": "Active le mode avion. Ça continue de tourner.",

  "device.micCaption": "Microphone",
  "device.recBadge": "REC",
  "device.status": "WEBGPU · NET 0",

  "error.importFailedDetailFallback": "L'audio n'a pas pu être traité",

  "annotation.unknownErrorFallback": "erreur inconnue",

  "meeting.noSystemAudioHint":
    "Aucun audio système reçu — lors du partage, coche « Partager l'audio » et recommence.",
  "meeting.captureFailedHint": "L'audio système n'a pas pu être capturé.",

  // ALL CAPS kept — the typewriter in DemoLoop.tsx counts characters.
  "demo.line1": "AUCUNE DONNÉE NE QUITTE JAMAIS TON APPAREIL.",
  "demo.line2": "CHARGE LE MODÈLE UNE FOIS — ~1.5 GB.",
  "demo.line3": "PUIS MODE AVION. ÇA CONTINUE DE TOURNER.",
  "demo.line4": "APPUIE SUR ENREGISTRER ET PARLE",

  "device.lineInLabel": "LINE IN",

  "firstRun.idleMessage":
    "Télécharge ~1.5 GB une fois. Ensuite, tout fonctionne hors ligne sur ton appareil — rien n'est jamais envoyé.",
  "firstRun.startDownload": "Charger le modèle",
  "firstRun.downloadingMessage": "Chargement du modèle en cours. Une seule fois.",
  "firstRun.downloadProgress": "{mb} MB / ~1500 MB · {pct}%",
  "firstRun.decodingLabel": "Décodage du fichier",
  "firstRun.transcribingLabel": "Transcription en cours",
  "firstRun.elapsedSince": "en cours depuis {elapsed}",
  "firstRun.longRunningNote":
    "Les enregistrements longs prennent quelques minutes — ça continue en arrière-plan.",

  "common.retry": "Réessayer",

  "import.needsFolderMessage":
    "Reste l'emplacement — la transcription y sera écrite. Ensuite, ça démarre.",
  "import.message":
    "Charge un fichier audio existant — traité entièrement sur l'appareil. Rien ne quitte ton appareil.",
  "import.pickFile": "Choisir un fichier",
  "import.selected": "Sélectionné : « {name} » — traitement en cours …",
  "import.selectedPending": "Choisi : « {name} »",

  "setup.chooseFolder": "Choisir un dossier",

  "language.label": "Langue de l'enregistrement",
  // Language names — kept byte-identical across all five tables (see en.ts).
  "language.de": "Deutsch",
  "language.en": "English",
  "language.it": "Italiano",
  "language.fr": "Français",
  "language.es": "Español",

  "localeSwitch.label": "Langue de l'interface",

  "transcript.jumpToLive": "↓ LIVE",
  "transcript.rangeGap": "[— section illisible ; de l’audio manque ici —]",

  "meeting.recordingLabel": "Enregistrement en cours",
  "meeting.recordingHint":
    "Le micro et l'audio de la réunion sont enregistrés. La transcription et les locuteurs suivent après l'arrêt.",
  "meeting.needsFolderMessage": "Choisis d'abord un emplacement — puis démarre la réunion.",
  "meeting.shareInstruction":
    "Appuie sur « Enregistrer », puis dans la fenêtre de partage choisis « Écran entier » et coche « Partager l'audio ».",
  "meeting.aside": "Casque recommandé — sinon le micro capte deux fois le haut-parleur.",

  "mic.deniedHeadline": "Accès au microphone refusé.",
  "mic.deniedDetail": "Autorise l'accès au microphone dans le navigateur, puis réessaie.",

  "mode.ariaLabel": "Type d'entrée",
  "mode.record": "Enregistrement local",
  "mode.import": "Charger un fichier",
  "mode.meeting": "Réunion en ligne",

  "record.startLabel": "Démarrer l'enregistrement",
  "record.stopLabel": "Arrêter l'enregistrement",

  "setup.micFolderMessage":
    "Choisis d'abord l'emplacement et autorise le microphone — puis démarre l'enregistrement avec le bouton rouge au centre.",
  "setup.chooseLocation": "Choisir l'emplacement",
  "setup.writeNote": "La transcription et l'audio sont écrits en continu dans ce dossier.",
  "setup.readyMessage": "Prêt. Démarre l'enregistrement avec le bouton rouge au centre.",
  "setup.readyNoteWithFolder": "Emplacement : {folder} Microphone autorisé.",
  "setup.readyNoteDefault": "Emplacement choisi. Microphone autorisé.",

  "recovery.headline": "ENREGISTREMENT INTERROMPU — {duration}",
  "recovery.resume": "Reprendre",
  "recovery.discard": "Abandonner",

  "speaker.nameForLabel": "Nom pour {label}",

  "steps.transcriptionDone": "Transcription terminée",
  "steps.recordingStopped": "Enregistrement arrêté",
  // "sauvegarder", not "enregistrer", for the *saving* steps: French
  // "enregistrement" already carries the *recording* meaning here
  // (`steps.recording`, `meeting.recordingLabel`), and the two would
  // otherwise render as the same word in the same status list.
  "steps.savedIn": "Sauvegardé dans {folder}",
  "steps.saved": "Sauvegardé",
  "steps.saving": "Sauvegarde …",
  "steps.speakersDetected": "Locuteurs détectés",
  "steps.finishedSaved": "Terminé — transcription sauvegardée",
  "steps.modelLoaded": "Modèle chargé",
  "steps.locationSet": "Emplacement défini",
  "steps.locationChooseFolder": "Emplacement — choisir un dossier",
  "steps.locationChooseAtStart": "Emplacement — choisi au démarrage",
  "steps.transcribingFile": "Transcription du fichier …",
  "steps.pickAndTranscribe": "Choisir un fichier et transcrire",
  "steps.meetingTranscribing": "Transcription en cours …",
  "steps.recordMeeting": "Enregistrer la réunion",
  "steps.recording": "Enregistrement",

  "annotation.detecting": "Détection des locuteurs",

  "stopped.retryDetection": "Relancer la détection des locuteurs",
  "stopped.reDetect": "Redétecter",
  "stopped.detectSpeakers": "Détecter les locuteurs",
  "stopped.speakerCountAriaLabel": "Nombre de locuteurs",
  "stopped.correctSpeakerCount": "Corriger le nombre de locuteurs :",
  "stopped.speakerCountLabel": "Nombre de locuteurs :",
  // Kept as "Auto" — a shared root with the German original, not a forgotten translation.
  "stopped.autoChip": "Auto",
  "stopped.detectionUnavailable":
    "Détection des locuteurs impossible : {error} — la transcription est entièrement enregistrée. Détails dans la console du navigateur.",

  "clear.withRefresh": "Effacer et recharger",
  "clear.withRefreshHint":
    "Supprime les enregistrements mis en cache localement, récupère une version fraîche de l’application et recharge la page. Les fichiers du dossier choisi et les modèles téléchargés restent.",

  "vu.label": "IN",

  // The speaker labels in the prompt below (`Locuteur 1, Locuteur 2, …`) follow this table's own
  // UI locale and are literally what `speaker.label` above produces — a French session writes
  // "Locuteur 1" into `transkript-sprecher.txt`, and the prompt must describe that exact file.
  // The filenames themselves stay untranslated (real, language-independent names from `src/output/`).
  "info.buttonLabel": "Comment ça marche",
  "info.backLabel": "Retour",

  "info.whatHeading": "Ce qui se passe ici",
  "info.what1": "localRec transcrit ce qui se dit — directement sur ton appareil.",
  "info.what2":
    "Au premier démarrage, tu télécharges un modèle vocal une seule fois ; ensuite, l'app n'a plus besoin d'internet.",
  "info.what3":
    "Enregistrement, transcription et détection des locuteurs sont calculés ici, sur cet appareil — rien n'est envoyé sur internet, il n'y a pas de comptes et aucune analyse.",
  "info.what4":
    "Ce qui compte, ce sont les fichiers dans le dossier que tu as choisi : ce sont eux, le résultat.",
  "info.what5":
    "Tout ce que le navigateur garde en plus n'est qu'une mémoire temporaire — tu peux l'effacer quand tu veux.",

  "info.stepsHeading": "En trois étapes",
  "info.step1": "Choisis un dossier — c'est là que la transcription et l'audio sont écrits.",
  "info.step2": "Appuie sur le bouton rouge, parle, appuie de nouveau. C'était l'enregistrement.",
  "info.step3":
    "« Détecter les locuteurs » — répartit la transcription entre les différentes voix. Ça prend quelques minutes.",

  "info.summaryHeading": "Pour finir : faire résumer",
  "info.summaryIntro":
    "Pour le résumé, le mieux est un grand modèle de langage de ton choix. Voici deux instructions prêtes à copier — joins le fichier, colle le texte, c'est fait.",
  // KTD10, non-negotiable.
  "info.summaryDeviceLimit":
    "Cette dernière étape quitte ton appareil — c'est toi qui décides ce que tu copies et où.",

  "info.promptSpeakerLabel": "Réunion avec locuteurs (transkript-sprecher.txt)",
  "info.promptSpeakerText":
    "Ci-joint la transcription d'une réunion, générée automatiquement.\n\nLes étiquettes de locuteurs (Locuteur 1, Locuteur 2, …) sont estimées acoustiquement et ne sont pas toujours justes : aux changements de locuteur, une phrase isolée peut se retrouver attribuée au mauvais locuteur. Corrige ces erreurs d'attribution évidentes sans le signaler, quand le contexte le rend clair, et ne pose pas de question.\n\nRésume : de quoi il s'agissait · ce qui a été décidé · ce qui est resté ouvert · qui se charge de quoi.\n\nTiens-toi à ce qui est dans le texte. N'invente rien, et si quelque chose reste flou, écris-le.",

  "info.promptSimpleLabel": "Transcription simple (transkript.txt)",
  "info.promptSimpleText":
    "Ci-joint la transcription d'un enregistrement, générée automatiquement — elle peut contenir des erreurs d'écoute.\n\nRésume : de quoi il s'agissait · ce qui a été décidé · ce qui est resté ouvert · qui se charge de quoi, dans la mesure où c'est identifiable.\n\nTiens-toi à ce qui est dans le texte. N'invente rien, et si quelque chose reste flou, écris-le.",

  "info.copyLabel": "Copier",
  "info.copiedLabel": "Copié.",
  "info.copyFailedLabel": "La copie a échoué.",

  "info.disclaimerHeading": "Sans garantie",
  "info.disclaimerText":
    "localRec est un outil privé, fourni tel quel. La transcription et la détection des locuteurs sont produites par une machine et peuvent contenir des erreurs — vérifie ce qui compte pour toi. Personne ne peut répondre des dommages ni de ce qui aurait été manqué.",

  // Firefox has no File System Access API, so `createFileSink()` always resolves to the OPFS
  // fallback with no folder picker. These keys replace the "folder chosen" copy wherever
  // `sinkIsFallback` is true (App.tsx).
  "setup.readyNoteFallback":
    "Pas d'accès direct à un dossier dans ce navigateur — les fichiers seront proposés au téléchargement à la fin. Microphone autorisé.",
  "meeting.fallbackNote":
    "Pas d'accès direct à un dossier dans ce navigateur — les fichiers seront proposés au téléchargement à la fin.",
  "import.fallbackNote":
    "Pas d'accès direct à un dossier dans ce navigateur — les fichiers seront proposés au téléchargement à la fin.",
  "steps.locationFallback": "Pas d'accès au dossier — conservé dans le navigateur",
  "steps.savedFallback": "Enregistré dans le navigateur — téléchargement ci-dessous",
  "stopped.downloadsHeading": "Télécharger les fichiers",
  "stopped.downloadsNote":
    "Ce navigateur n'autorise pas l'accès direct à un dossier, rien n'a donc été écrit automatiquement sur le disque. Les fichiers sont prêts au téléchargement ici :",

  "consent.note":
    "En démarrant, tu confirmes : tous les participants sont au courant de l'enregistrement et sont d'accord.",

  "mobile.runsOnDesktopLabel": "À ouvrir sur ordinateur",
  "mobile.runsOnDesktopBody":
    "La transcription est calculée sur ton appareil, et cela demande un ordinateur avec Chrome ou Edge. Le modèle s'y télécharge une seule fois, environ 1,5 Go, puis tout fonctionne hors ligne.",
  "mobile.fact1": "localRec enregistre quand tu es prêt — directement sur ton appareil.",
  "mobile.fact2":
    "Enregistrement, transcription et détection des locuteurs sont calculés sur ton appareil — rien n'est envoyé sur internet, il n'y a pas de comptes et aucune analyse.",

  "errorBoundary.headline": "L'affichage a planté. L'enregistrement sur le disque est intact.",
  "runStatus.dismissLabel": "Fermer le message",
  "annotation.rangeProgress": "Section {done} sur {total}",
  "annotation.stalled": "La détection des locuteurs ne répond plus.",
  "annotation.workerBusy":
    "La détection des locuteurs termine encore une passe abandonnée — une nouvelle ne peut pas démarrer. Recharge la page si cela ne se résout pas tout seul.",
  "annotation.workerRecreated":
    "La détection des locuteurs a été redémarrée après un blocage — cette passe est abandonnée. Réessaie.",

  "problem.AUDIO_EMPTY_FILE": "Le fichier sélectionné ne contient aucun audio.",
  "problem.AUDIO_DECODE_REJECTED":
    "Ce fichier n'a pas pu être ouvert, ou son codec audio est un codec que ce navigateur ne sait pas décoder.",
  "problem.AUDIO_NO_AUDIO_TRACK":
    "Ce fichier ne contient aucune piste audio utilisable par le lecteur.",
  // No key for AUDIO_RANGE_READ_FAILED — folds into problem.RANGE_FAILED's count instead.
  "problem.MODEL_LOAD_FAILED": "Le modèle n'a pas pu être chargé.",
  "problem.IMPORT_FAILED": "Le traitement a échoué.",
  "problem.APP_CRASHED": "L'affichage a planté. L'enregistrement sur le disque est intact.",
  "problem.RECORDING_UNREADABLE":
    "Le fichier enregistré n’a pas pu être relu — la transcription et l’audio sont enregistrés, mais la détection des locuteurs est impossible pour cet enregistrement.",
  "problem.TRANSCRIPT_WRITE_FAILED": "Attention : la transcription n'est plus enregistrée.",
  "problem.AUDIO_WRITE_FAILED": "Attention : l'audio n'est plus enregistré.",
  "problem.RANGE_FAILED":
    "{count} sections sur {total} sont illisibles — le traitement a continué et les lacunes sont signalées dans la transcription.",
  "problem.RANGE_EMPTY":
    "{count} sections sur {total} ne contenaient aucun audio décodable — la transcription est vide à ces endroits.",
  "problem.DIARIZATION_SKIPPED":
    "La détection des locuteurs a été ignorée pour cette session — la transcription elle-même n'est pas affectée.",
  "problem.MIC_SILENT":
    "Aucun signal du microphone — seul votre interlocuteur est enregistré. L'enregistrement continue. Vérifiez le périphérique d'entrée (les casques Bluetooth changent souvent de mode au début d'un appel) ou relancez l'enregistrement.",
  "problem.ANNOTATION_BUSY":
    "La détection des locuteurs est déjà en cours — une seconde passe ne peut pas tourner en même temps.",
  "problem.RECOVERY_SCAN_FAILED": "Erreur inattendue en arrière-plan : {error}",
  "problem.UNEXPECTED_REJECTION": "Erreur inattendue en arrière-plan : {error}",
  "problem.UNEXPECTED_ERROR": "Erreur inattendue : {error}",
  "problem.RECORD_START_FAILED":
    "L'enregistrement n'a pas pu démarrer — rien n'est enregistré. Réessaie.",
  "problem.MEETING_START_FAILED":
    "L'enregistrement de la réunion n'a pas pu démarrer — rien n'est enregistré. Réessaie.",
};
