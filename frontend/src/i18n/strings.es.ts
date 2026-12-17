import type { StringKey } from "./index";

/**
 * Spanish table. `Record<StringKey, string>` — a missing or overtyped key
 * here is a TypeScript error against `en.ts`'s type, the completeness proof.
 *
 * Register: factual, terse, device-like, tú-form (never "usted") — the
 * German original in `strings.de.ts` is the tone template.
 *
 * Fixed terminology: Transkript → transcripción, Sprecher → hablante,
 * Ordner → carpeta, Speicherort → ubicación, Modell → modelo, Aufnahme →
 * grabación.
 */
export const es: Record<StringKey, string> = {
  "speaker.label": "Hablante {n}",

  "engine.modelStalled":
    "La carga del modelo ha dejado de responder — recarga la página y vuelve a intentarlo.",
  "engine.webgpuUnsupported":
    "Este dispositivo o navegador no admite WebGPU — la transcripción no puede ejecutarse aquí. Se necesita una versión actual de Chrome o Edge.",
  "engine.workerCrashed": "El worker de transcripción ha fallado.",
  "engine.workerCrashedDetail": "El worker de transcripción ha fallado: {detail}",

  // Device-label characters, not language — kept byte-identical (see en.ts).
  "format.hours": "H",
  "format.minutes": "MIN",

  "header.brandLocal": "local",
  "header.brandRec": "Rec",
  // Tone, not a literal translation — same terse stance as the German original.
  "header.subtitleTagline": "Transcripción que nunca sale de tu dispositivo",
  "header.subtitleFlightMode": "Activa el modo avión. Sigue funcionando.",

  "device.micCaption": "Micrófono",
  "device.recBadge": "REC",
  "device.status": "WEBGPU · NET 0",

  "error.importFailedDetailFallback": "No se pudo procesar el audio",

  "annotation.unknownErrorFallback": "error desconocido",

  "meeting.noSystemAudioHint":
    "No se recibió audio del sistema — al compartir, marca la casilla «Compartir audio» y empieza de nuevo.",
  "meeting.captureFailedHint": "No se pudo capturar el audio del sistema.",

  // ALL CAPS kept — the typewriter in DemoLoop.tsx counts characters.
  "demo.line1": "NINGÚN DATO SALE JAMÁS DE TU DISPOSITIVO.",
  "demo.line2": "CARGA EL MODELO UNA VEZ — ~1.5 GB.",
  "demo.line3": "LUEGO MODO AVIÓN. SIGUE FUNCIONANDO.",
  "demo.line4": "PULSA GRABAR Y HABLA",

  "device.lineInLabel": "LINE IN",

  "firstRun.idleMessage":
    "Descarga ~1.5 GB una vez. A partir de ahí todo funciona sin conexión en tu dispositivo — nunca se envía nada.",
  "firstRun.startDownload": "Cargar modelo",
  "firstRun.downloadingMessage": "Cargando el modelo. Solo una vez.",
  "firstRun.downloadProgress": "{mb} MB / ~1500 MB · {pct}%",
  "firstRun.decodingLabel": "Decodificando archivo",
  "firstRun.transcribingLabel": "Transcripción en curso",
  "firstRun.elapsedSince": "en curso desde {elapsed}",
  "firstRun.longRunningNote":
    "Las grabaciones largas tardan unos minutos — sigue funcionando en segundo plano.",

  "common.retry": "Reintentar",

  "import.needsFolderMessage":
    "Falta la ubicación — ahí se escribirá la transcripción. Después empieza.",
  "import.message":
    "Carga un archivo de audio existente — se procesa totalmente en el dispositivo. Nada sale de tu dispositivo.",
  "import.pickFile": "Elegir archivo",
  "import.selected": "Seleccionado: «{name}» — procesando …",
  "import.selectedPending": "Elegido: «{name}»",

  "setup.chooseFolder": "Elegir carpeta",

  "language.label": "Idioma de la grabación",
  // Language names — kept byte-identical across all five tables (see en.ts).
  "language.de": "Deutsch",
  "language.en": "English",
  "language.it": "Italiano",
  "language.fr": "Français",
  "language.es": "Español",

  "localeSwitch.label": "Idioma de la interfaz",

  "transcript.jumpToLive": "↓ LIVE",
  "transcript.rangeGap": "[— no se pudo leer esta sección; falta audio aquí —]",

  "meeting.recordingLabel": "Grabación en curso",
  "meeting.recordingHint":
    "Se están grabando el micrófono y el audio de la reunión. La transcripción y los hablantes llegan después de detener.",
  "meeting.needsFolderMessage": "Elige primero una ubicación — luego inicia la reunión.",
  "meeting.shareInstruction":
    "Pulsa «Grabar», luego en el diálogo de compartir elige «Toda la pantalla» y marca «Compartir audio».",
  "meeting.aside": "Auriculares recomendados — si no, el micrófono capta el altavoz dos veces.",

  "mic.deniedHeadline": "Acceso al micrófono denegado.",
  "mic.deniedDetail": "Permite el acceso al micrófono en el navegador y vuelve a intentarlo.",

  "mode.ariaLabel": "Tipo de entrada",
  "mode.record": "Grabación local",
  "mode.import": "Cargar archivo",
  "mode.meeting": "Reunión en línea",

  "record.startLabel": "Iniciar grabación",
  "record.stopLabel": "Detener grabación",

  "setup.micFolderMessage":
    "Elige primero la ubicación y permite el micrófono — luego inicia la grabación con el botón rojo del centro.",
  "setup.chooseLocation": "Elegir ubicación",
  "setup.writeNote": "La transcripción y el audio se escriben continuamente en esta carpeta.",
  "setup.readyMessage": "Listo. Inicia la grabación con el botón rojo del centro.",
  "setup.readyNoteWithFolder": "Ubicación: {folder} Micrófono permitido.",
  "setup.readyNoteDefault": "Ubicación elegida. Micrófono permitido.",

  "recovery.headline": "GRABACIÓN INTERRUMPIDA — {duration}",
  "recovery.resume": "Reanudar",
  "recovery.discard": "Descartar",

  "speaker.nameForLabel": "Nombre para {label}",

  "steps.transcriptionDone": "Transcripción terminada",
  "steps.recordingStopped": "Grabación detenida",
  "steps.savedIn": "Guardado en {folder}",
  "steps.saved": "Guardado",
  "steps.saving": "Guardando …",
  "steps.speakersDetected": "Hablantes detectados",
  "steps.finishedSaved": "Listo — transcripción guardada",
  "steps.modelLoaded": "Modelo cargado",
  "steps.locationSet": "Ubicación definida",
  "steps.locationChooseFolder": "Ubicación — elegir carpeta",
  "steps.locationChooseAtStart": "Ubicación — elegida al iniciar",
  "steps.transcribingFile": "Transcribiendo archivo …",
  "steps.pickAndTranscribe": "Elegir archivo y transcribir",
  "steps.meetingTranscribing": "Transcripción en curso …",
  "steps.recordMeeting": "Grabar reunión",
  "steps.recording": "Grabación",

  "annotation.detecting": "Detectando hablantes",

  "stopped.retryDetection": "Reintentar detección de hablantes",
  "stopped.reDetect": "Detectar de nuevo",
  "stopped.detectSpeakers": "Detectar hablantes",
  "stopped.speakerCountAriaLabel": "Número de hablantes",
  "stopped.correctSpeakerCount": "Corregir número de hablantes:",
  "stopped.speakerCountLabel": "Número de hablantes:",
  // Kept as "Auto" — a shared root with the German original, not a forgotten translation.
  "stopped.autoChip": "Auto",
  "stopped.detectionUnavailable":
    "Detección de hablantes no disponible: {error} — la transcripción está guardada por completo. Detalles en la consola del navegador.",

  "clear.withRefresh": "Borrar y recargar",
  "clear.withRefreshHint":
    "Elimina las grabaciones guardadas localmente, vuelve a descargar la aplicación del servidor y recarga la página. Los archivos de la carpeta elegida y los modelos descargados permanecen.",

  "vu.label": "IN",

  // The speaker labels in the prompt below (`Hablante 1, Hablante 2, …`) follow this table's own
  // UI locale and are literally what `speaker.label` above produces — a Spanish session writes
  // "Hablante 1" into `transkript-sprecher.txt`, and the prompt must describe that exact file.
  // The filenames themselves stay untranslated (real, language-independent names from `src/output/`).
  "info.buttonLabel": "Cómo funciona",
  "info.backLabel": "Atrás",

  "info.whatHeading": "Qué pasa aquí",
  "info.what1": "localRec transcribe lo que se dice — directamente en tu dispositivo.",
  "info.what2":
    "Al primer inicio descargas una sola vez un modelo de voz; a partir de ahí la app ya no necesita internet.",
  "info.what3":
    "La grabación, la transcripción y la detección de hablantes se calculan todas aquí, en este dispositivo — no se sube nada, no hay cuentas ni análisis de datos.",
  "info.what4":
    "Lo que cuenta son los archivos de la carpeta que has elegido: ellos son el resultado.",
  "info.what5":
    "Lo que el navegador guarde además de eso es solo una memoria temporal — puedes borrarla cuando quieras.",

  "info.stepsHeading": "En tres pasos",
  "info.step1": "Elige una carpeta — ahí se escriben la transcripción y el audio.",
  "info.step2": "Pulsa el botón rojo, habla, púlsalo otra vez. Esa fue la grabación.",
  "info.step3":
    "«Detectar hablantes» — reparte la transcripción entre las distintas voces. Eso tarda unos minutos.",

  "info.summaryHeading": "Al final: pedir un resumen",
  "info.summaryIntro":
    "Para el resumen lo mejor es un modelo de lenguaje grande de tu elección. Aquí tienes dos instrucciones listas para copiar — adjunta el archivo, pega el texto, listo.",
  // KTD10, non-negotiable.
  "info.summaryDeviceLimit":
    "Este último paso sale de tu dispositivo — tú decides qué copias y adónde.",

  "info.promptSpeakerLabel": "Reunión con hablantes (transkript-sprecher.txt)",
  "info.promptSpeakerText":
    "Adjunto va la transcripción de una reunión, creada automáticamente.\n\nLas etiquetas de hablante (Hablante 1, Hablante 2, …) están estimadas acústicamente y no siempre son correctas: en los cambios de hablante, una sola frase puede quedar asignada al hablante equivocado. Corrige esos errores de atribución evidentes sin comentarlo, cuando el contexto lo deje claro, y no preguntes.\n\nResume: de qué se trataba · qué se decidió · qué quedó abierto · quién se encarga de qué.\n\nCíñete a lo que dice el texto. No inventes nada y, si algo queda poco claro, escríbelo.",

  "info.promptSimpleLabel": "Transcripción simple (transkript.txt)",
  "info.promptSimpleText":
    "Adjunto va la transcripción de una grabación, creada automáticamente — puede contener errores de audición.\n\nResume: de qué se trataba · qué se decidió · qué quedó abierto · quién se encarga de qué, en la medida en que se reconozca.\n\nCíñete a lo que dice el texto. No inventes nada y, si algo queda poco claro, escríbelo.",

  "info.copyLabel": "Copiar",
  "info.copiedLabel": "Copiado.",
  "info.copyFailedLabel": "La copia ha fallado.",

  "info.disclaimerHeading": "Sin garantía",
  "info.disclaimerText":
    "localRec es una herramienta privada y se ofrece tal como está. La transcripción y la detección de hablantes se generan de forma automática y pueden contener errores — comprueba lo que te importe. Nadie puede responder por daños ni por lo que se haya pasado por alto.",

  // Firefox has no File System Access API, so `createFileSink()` always resolves to the OPFS
  // fallback with no folder picker. These keys replace the "folder chosen" copy wherever
  // `sinkIsFallback` is true (App.tsx).
  "setup.readyNoteFallback":
    "Sin acceso directo a una carpeta en este navegador — los archivos quedan listos para descargar al final. Micrófono permitido.",
  "meeting.fallbackNote":
    "Sin acceso directo a una carpeta en este navegador — los archivos quedan listos para descargar al final.",
  "import.fallbackNote":
    "Sin acceso directo a una carpeta en este navegador — los archivos quedan listos para descargar al final.",
  "steps.locationFallback": "Sin acceso a carpeta — guardado en el navegador",
  "steps.savedFallback": "Guardado en el navegador — descarga abajo",
  "stopped.downloadsHeading": "Descargar archivos",
  "stopped.downloadsNote":
    "Este navegador no permite el acceso directo a una carpeta, así que no se escribió nada automáticamente en el disco. Los archivos están listos para descargar aquí:",

  "consent.note":
    "Al iniciar, confirmas: todos los participantes conocen la grabación y están de acuerdo.",

  "mobile.runsOnDesktopLabel": "Ábrelo en un ordenador",
  "mobile.runsOnDesktopBody":
    "La transcripción se calcula en tu propio dispositivo, y para eso hace falta un ordenador con Chrome o Edge. El modelo se descarga allí una sola vez, unos 1,5 GB, y después todo funciona sin conexión.",
  "mobile.fact1": "localRec graba cuando estás listo — directamente en tu dispositivo.",
  "mobile.fact2":
    "La grabación, la transcripción y la detección de hablantes se calculan todas en tu dispositivo — no se sube nada, no hay cuentas ni análisis de datos.",

  "errorBoundary.headline": "La pantalla ha fallado. La grabación en el disco está intacta.",
  "runStatus.dismissLabel": "Cerrar mensaje",
  "annotation.rangeProgress": "Sección {done} de {total}",
  "annotation.stalled": "La detección de hablantes ha dejado de responder.",
  "annotation.workerBusy":
    "La detección de hablantes aún está limpiando una pasada abandonada — no puede iniciarse una nueva todavía. Recarga la página si no se resuelve solo.",
  "annotation.workerRecreated":
    "La detección de hablantes se reinició tras un bloqueo — esta pasada se abandonó. Inténtalo de nuevo.",

  "problem.AUDIO_EMPTY_FILE": "El archivo seleccionado no contiene audio.",
  "problem.AUDIO_DECODE_REJECTED":
    "Este archivo no se pudo abrir, o su códec de audio no se puede descodificar en este navegador.",
  "problem.AUDIO_NO_AUDIO_TRACK":
    "Este archivo no contiene ninguna pista de audio que el lector pueda usar.",
  // No key for AUDIO_RANGE_READ_FAILED — folds into problem.RANGE_FAILED's count instead.
  "problem.MODEL_LOAD_FAILED": "No se pudo cargar el modelo.",
  "problem.IMPORT_FAILED": "Error en el procesamiento.",
  "problem.APP_CRASHED": "La pantalla ha fallado. La grabación en el disco está intacta.",
  "problem.RECORDING_UNREADABLE":
    "No se pudo volver a leer el archivo grabado — la transcripción y el audio están guardados, pero la detección de hablantes no es posible para esta grabación.",
  "problem.TRANSCRIPT_WRITE_FAILED": "Atención: la transcripción ya no se está guardando.",
  "problem.AUDIO_WRITE_FAILED": "Atención: el audio ya no se está guardando.",
  "problem.RANGE_FAILED":
    "No se pudieron leer {count} de {total} secciones — el proceso continuó y los huecos están marcados en la transcripción.",
  "problem.RANGE_EMPTY":
    "{count} de {total} secciones no contenían audio descodificable — la transcripción está vacía en esos tramos.",
  "problem.DIARIZATION_SKIPPED":
    "La detección de hablantes se omitió para esta sesión — la transcripción en sí no se ve afectada.",
  "problem.MIC_SILENT":
    "Sin señal del micrófono — solo se está grabando a la otra persona. La grabación continúa. Revisa el dispositivo de entrada (los auriculares Bluetooth suelen cambiar de modo al empezar una llamada) o vuelve a iniciar la grabación.",
  "problem.ANNOTATION_BUSY":
    "La detección de hablantes ya está en curso — no puede ejecutarse una segunda pasada al mismo tiempo.",
  "problem.RECOVERY_SCAN_FAILED": "Error inesperado en segundo plano: {error}",
  "problem.UNEXPECTED_REJECTION": "Error inesperado en segundo plano: {error}",
  "problem.UNEXPECTED_ERROR": "Error inesperado: {error}",
  "problem.RECORD_START_FAILED":
    "No se pudo iniciar la grabación — no se está grabando nada. Inténtalo de nuevo.",
  "problem.MEETING_START_FAILED":
    "No se pudo iniciar la grabación de la reunión — no se está grabando nada. Inténtalo de nuevo.",
};
