// Canonical table and TYPE SOURCE: `index.ts` derives `StringKey` from it, so a missing or extra key in any
// other table is a compile error (no sync test needed). Flat keys; placeholders are `{name}`.
export const en = {
  "speaker.label": "Speaker {n}",

  "engine.modelStalled":
    "Model loading is no longer responding — please reload the page and try again.",
  "engine.webgpuUnsupported":
    "This device or browser doesn't support WebGPU — transcription can't run here. A current Chrome or Edge is required.",
  // Two keys: `detail` (`ErrorEvent.message`) is not always present.
  "engine.workerCrashed": "Transcription worker crashed.",
  "engine.workerCrashedDetail": "Transcription worker crashed: {detail}",

  // Device labels, not language: identical in every table.
  "format.hours": "H",
  "format.minutes": "MIN",

  // Brand, split over two JSX nodes (accent on the second); identical in every table.
  "header.brandLocal": "local",
  "header.brandRec": "Rec",
  "header.subtitleTagline": "Transcription that never leaves your device",
  "header.subtitleFlightMode": "Switch on flight mode. It keeps running.",

  "device.micCaption": "Microphone",
  "device.recBadge": "REC",
  "device.status": "WEBGPU · NET 0",

  // Shared by three call sites.
  "error.importFailedDetailFallback": "The audio could not be processed",

  "annotation.unknownErrorFallback": "unknown error",

  // Short retry hints, not blocking errors.
  "meeting.noSystemAudioHint":
    'No system audio received — when sharing, check "Share audio" and start again.',
  "meeting.captureFailedHint": "System audio could not be captured.",

  // The typewriter slices these per character: a translation may differ in length but must NOT be case-normalized.
  "demo.line1": "NO DATA EVER LEAVES YOUR DEVICE.",
  "demo.line2": "LOAD THE MODEL ONCE — ~1.5 GB.",
  "demo.line3": "THEN FLIGHT MODE. IT KEEPS RUNNING.",
  "demo.line4": "PRESS RECORD AND SPEAK",

  "device.lineInLabel": "LINE IN",

  "firstRun.idleMessage":
    "Download ~1.5 GB once. After that everything runs offline on your device — nothing is ever sent.",
  "firstRun.startDownload": "Load model",
  "firstRun.downloadingMessage": "Loading the model. Only once.",
  "firstRun.downloadProgress": "{mb} MB / ~1500 MB · {pct}%",
  "firstRun.decodingLabel": "Decoding file",
  "firstRun.transcribingLabel": "Transcription running",
  "firstRun.elapsedSince": "running for {elapsed}",
  "firstRun.longRunningNote":
    "Long recordings take a few minutes — it keeps running in the background.",

  // Shared by two buttons: keep neutral.
  "common.retry": "Try again",

  "import.needsFolderMessage":
    "Now the storage location — the transcription is written there. Then it starts.",
  "import.message":
    "Load an existing audio file — processed fully on-device. Nothing leaves your device.",
  "import.pickFile": "Choose file",
  "import.selected": "Selected: «{name}» — processing …",
  // Must not imply processing has started (the folder step).
  "import.selectedPending": "Chosen: «{name}»",

  // Shared by two buttons: keep neutral.
  "setup.chooseFolder": "Choose folder",

  // The RECORDING's language, distinct from `localeSwitch.label`.
  "language.label": "Recording language",
  // Only the auto-detect choice is translated; the language names stay BYTE-IDENTICAL in every table.
  "language.de": "Deutsch",
  "language.en": "English",
  "language.it": "Italiano",
  "language.fr": "Français",
  "language.es": "Español",

  // Names what the control selects; must read as distinct from `language.label` (the RECORDING language).
  "localeSwitch.label": "Interface language",

  "transcript.jumpToLive": "↓ LIVE",
  "transcript.rangeGap": "[— this section could not be read; audio is missing here —]",

  "meeting.recordingLabel": "Recording",
  "meeting.recordingHint":
    "Mic + meeting audio are being captured. Transcription & speakers follow after stop.",
  "meeting.needsFolderMessage": "Choose a storage location first — then start the meeting.",
  "meeting.shareInstruction":
    'Press "Record", then in the share dialog choose "Entire screen" and check "Share audio".',
  "meeting.aside": "Headphones recommended — otherwise the mic picks up the speaker twice.",

  "mic.deniedHeadline": "Microphone access denied.",
  "mic.deniedDetail": "Please allow microphone access in the browser, then try again.",

  "mode.ariaLabel": "Input source",
  "mode.record": "Local recording",
  "mode.import": "Load file",
  "mode.meeting": "Online meeting",

  "record.startLabel": "Start recording",
  "record.stopLabel": "Stop recording",

  // `setup.chooseLocation` stays its own key: the literal text differs from the shared `setup.chooseFolder`.
  "setup.micFolderMessage":
    "First choose the storage location and allow the microphone — then start the recording with the red button in the middle.",
  "setup.chooseLocation": "Choose location",
  "setup.writeNote": "Transcript and audio are written continuously into this folder.",
  "setup.readyMessage": "Ready. Start the recording with the red button in the middle.",
  "setup.readyNoteWithFolder": "Storage location: {folder} Microphone allowed.",
  "setup.readyNoteDefault": "Storage location chosen. Microphone allowed.",

  "recovery.headline": "INTERRUPTED RECORDING — {duration}",
  "recovery.resume": "Resume",
  "recovery.discard": "Discard",

  // `{label}` is already-translated `speaker.label` output, so numbering has one source (`align.ts`).
  "speaker.nameForLabel": "Name for {label}",

  "steps.transcriptionDone": "Transcription finished",
  "steps.recordingStopped": "Recording stopped",
  "steps.savedIn": "Saved in {folder}",
  "steps.saved": "Saved",
  "steps.saving": "Saving …",
  "steps.speakersDetected": "Speakers detected",
  "steps.finishedSaved": "Done — transcript saved",
  "steps.modelLoaded": "Model loaded",
  "steps.locationSet": "Location set",
  "steps.locationChooseFolder": "Location — choose folder",
  "steps.locationChooseAtStart": "Location — chosen at start",
  "steps.transcribingFile": "Transcribing file …",
  "steps.pickAndTranscribe": "Choose file & transcribe",
  "steps.meetingTranscribing": "Transcription running …",
  "steps.recordMeeting": "Record meeting",
  "steps.recording": "Recording",

  // No trailing "…": `StoppedScreen` animates dots after it and its test asserts it with `toContain`.
  "annotation.detecting": "Detecting speakers",

  "stopped.retryDetection": "Retry speaker detection",
  "stopped.reDetect": "Re-detect",
  "stopped.detectSpeakers": "Detect speakers",
  "stopped.speakerCountAriaLabel": "Number of speakers",
  "stopped.correctSpeakerCount": "Correct number of speakers:",
  "stopped.speakerCountLabel": "Number of speakers:",
  "stopped.autoChip": "Auto",
  "stopped.detectionUnavailable":
    "Speaker detection not possible: {error} — the transcript is fully saved.",

  "clear.withRefresh": "Clear with refresh",
  // Must spell out what survives: exported files and downloaded models.
  "clear.withRefreshHint":
    "Deletes the locally cached recordings, fetches the app fresh from the server and reloads. The files in your chosen folder and the downloaded models stay.",

  "vu.label": "IN",

  // The 5 "what happens" and 3 guide entries are one key each; `InfoView` renders each as an `<li>` and its test counts them (5/3).
  "info.buttonLabel": "How it works",
  "info.backLabel": "Back",

  "info.whatHeading": "What happens here",
  "info.what1": "localRec transcribes what's said — directly on your device.",
  "info.what2":
    "The first time you start it you download a speech model once; after that the app needs no internet at all.",
  "info.what3":
    "Recording, transcription, and speaker detection all run right here, on this device — nothing is uploaded, there are no accounts, and no analytics.",
  "info.what4": "What matters are the files in the folder you chose: they are the result.",
  "info.what5":
    "Whatever else the browser caches besides that is just a cache — you're free to delete it any time.",

  "info.stepsHeading": "In three steps",
  "info.step1": "Choose a folder — that's where the transcript and audio are written.",
  "info.step2": "Press the red button, speak, press it again. That was the recording.",
  "info.step3":
    '"Detect speakers" splits the transcript across the individual voices. That takes a few minutes.',

  "info.summaryHeading": "Finally: have it summarized",
  "info.summaryIntro":
    "For the summary, your best bet is a large language model of your choice. Here are two ready-made prompts to copy — attach the file, paste the text, done.",
  // KTD10, not negotiable: the one place data can leave the device.
  "info.summaryDeviceLimit": "This last step leaves your device — you decide what you copy where.",

  // The file name is `DEFAULT_BASE_NAME` + `-sprecher.txt` (`writeSpeakerTranscripts.ts`).
  "info.promptSpeakerLabel": "Meeting with speakers (transkript-sprecher.txt)",
  "info.promptSpeakerText":
    "Attached is the transcript of a meeting, generated automatically.\n\nThe speaker labels (Speaker 1, Speaker 2, …) are acoustically estimated and not always correct: at a change of speaker, a single sentence can end up attributed to the wrong speaker. Silently correct such obvious boundary errors when the context makes it clear, and don't ask about it.\n\nSummarize: what it was about · what was decided · what remained open · who is doing what.\n\nStick to what is in the text. Do not make anything up, and if something stays unclear, say so.",

  // `transkript.txt` is `fileSink.ts`'s `DEFAULT_BASE_NAME` + `.txt`.
  "info.promptSimpleLabel": "Simple transcript (transkript.txt)",
  "info.promptSimpleText":
    "Attached is the transcript of a recording, generated automatically — it may contain mishearings.\n\nSummarize: what it was about · what was decided · what remained open · who is doing what, as far as that is clear.\n\nStick to what is in the text. Do not make anything up, and if something stays unclear, say so.",

  "info.copyLabel": "Copy",
  "info.copiedLabel": "Copied.",
  "info.copyFailedLabel": "Copy failed.",

  "info.disclaimerHeading": "No warranty",
  "info.disclaimerText":
    "localRec is a private tool, provided as-is. The transcript and speaker detection are machine-generated and may contain errors — verify what matters to you. No one is liable for damages or anything missed.",

  // Firefox has no File System Access API: these replace the "folder chosen" copy where `sinkIsFallback` is true (App.tsx).
  "setup.readyNoteFallback":
    "No direct folder access in this browser — the files are offered as a download at the end. Microphone allowed.",
  "meeting.fallbackNote":
    "No direct folder access in this browser — the files are offered as a download at the end.",
  "import.fallbackNote":
    "No direct folder access in this browser — the files are offered as a download at the end.",
  "steps.locationFallback": "No folder access — kept in the browser",
  "steps.savedFallback": "Saved in the browser — download below",
  "stopped.downloadsHeading": "Download files",
  "stopped.downloadsNote":
    "This browser has no direct folder access, so nothing was written to disk automatically. The files are ready to download here:",

  // Rendered only in the `ready` state of both recording paths, never by `ImportView`; the sentence is the whole measure (no checkbox).
  "consent.note":
    "By starting, you confirm: everyone taking part knows about the recording and agrees to it.",

  "mobile.runsOnDesktopLabel": "Open it on a computer",
  "mobile.runsOnDesktopBody":
    "Transcription runs on your own device, and that takes a computer with Chrome or Edge. The model downloads once there, about 1.5 GB, and everything runs offline after that.",
  // Do NOT reuse `info.what1`/`info.what3`: those are written from inside the running app.
  "mobile.fact1": "localRec records when you're ready — directly on your own device.",
  "mobile.fact2":
    "Recording, transcription, and speaker detection all run on your own device — nothing is uploaded, there are no accounts, and no analytics.",

  // A problem that does not end the run needs its own channel (R19/R22); the speaker step needs a clock and a fraction (R20).
  "errorBoundary.headline": "The display crashed. The recording on disk is untouched.",
  "runStatus.dismissLabel": "Dismiss message",
  "annotation.rangeProgress": "Section {done} of {total}",
  "annotation.stalled": "Speaker detection has stopped responding.",
  "annotation.workerBusy":
    "Speaker detection is still clearing up an abandoned pass — a new one cannot start yet. Reload the page if this does not clear on its own.",
  "annotation.workerRecreated":
    "Speaker detection was restarted after a stall — this pass was abandoned. Try again.",

  // One `problem.<CODE>` key per `ProblemCode`, enforced by `src/trust/problemKeys.test.ts`.
  "problem.AUDIO_EMPTY_FILE": "The selected file contains no audio.",
  "problem.AUDIO_DECODE_REJECTED":
    "This file could not be opened, or its audio codec is one this browser cannot decode.",
  "problem.AUDIO_NO_AUDIO_TRACK": "This file contains no audio track the reader can use.",
  // No `AUDIO_RANGE_READ_FAILED` key: it folds into the `problem.RANGE_FAILED` count.
  "problem.MODEL_LOAD_FAILED": "The model could not be loaded.",
  "problem.IMPORT_FAILED": "Processing failed.",
  "problem.APP_CRASHED": "The display crashed. The recording on disk is untouched.", // = errorBoundary.headline
  "problem.RECORDING_UNREADABLE":
    "The recorded file could not be read back — the transcript and the audio are saved, but speaker detection is not possible for this recording.",
  "problem.TRANSCRIPT_WRITE_FAILED": "Careful: the transcript is no longer being saved.",
  "problem.AUDIO_WRITE_FAILED": "Careful: audio is no longer being saved.",
  "problem.RANGE_FAILED":
    "{count} of {total} sections could not be read — the run continued, and the gaps are marked in the transcript.",
  "problem.RANGE_EMPTY":
    "{count} of {total} sections held no decodable audio — the transcript is empty there.",
  "problem.DIARIZATION_SKIPPED":
    "Speaker detection was skipped for this run — the transcript itself is unaffected.",
  "problem.MIC_SILENT":
    "No signal from the microphone — only the other side is being recorded. Recording continues. Check your input device (Bluetooth headsets like to switch modes when a call starts), or restart the recording.",
  "problem.ANNOTATION_BUSY":
    "Speaker detection is already running — a second pass cannot run at the same time.",
  "problem.RECOVERY_SCAN_FAILED": "Unexpected background error: {error}",
  "problem.UNEXPECTED_REJECTION": "Unexpected background error: {error}", // deliberate duplicate of problem.RECOVERY_SCAN_FAILED, no invented differentiation
  "problem.UNEXPECTED_ERROR": "Unexpected error: {error}",
  "problem.RECORD_START_FAILED":
    "The recording could not be started — nothing is being recorded. Try again.",
  "problem.MEETING_START_FAILED":
    "The meeting recording could not be started — nothing is being recorded. Try again.",
} satisfies Record<string, string>;
