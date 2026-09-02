---
title: Bereichsweises Audio-Decoding für lange Aufnahmen
date: 2026-08-10
category: architecture-patterns
module: audio/session-ranged-pipeline
problem_type: architecture_pattern
component: service_object
severity: high
applies_when:
  - "Ein neuer Verbraucher braucht bereichsweise dekodiertes PCM"
  - "Speicherwachstum, Hänger oder stiller Datenverlust bei 2h+ Aufnahmen"
  - "Frage, warum der Ganzdatei-Decode über AudioContext nicht mehr existiert"
  - "Eine neue vendorierte Abhängigkeit muss durch den Offline-Integritätsguard"
  - "Entscheidung, ob ein Fehler im Lauf abbricht oder nur eine Scheibe kostet"
tags:
  - ranged-decoder
  - pcm-range-source
  - webcodecs
  - mediabunny
  - long-recordings
  - offline-integrity-guard
  - flaky-tests
related_components:
  - audio-pcmRangeSource
  - audio-fileRangeReader
  - session-postHocRun
  - session-rangeWindowing
  - diarization-clustering
  - trust-dependencyIntegrity
  - output-fileSink
---

# Bereichsweises Audio-Decoding für lange Aufnahmen

Stand: Branch `feat/ranged-audio-decoder`, HEAD `5f7497f2a`, 2026-08-10.
Was hier steht, ist gegen den Baum geprüft — nicht gegen die Erinnerung an die Sitzungen.

## Context

Der Auslöser war ein Supportfall, kein Architekturwunsch: eine 2 h 40 lange Teams-`.mp4`
(95 MB, AAC-LC) liess sich nicht importieren. Die Ursache war **die Länge, nicht die Grösse**.
Der alte Pfad rief `decodeAudioData` einmal über die ganze Datei; bei 48 kHz Stereo sind das
rund 5,5 GB Spitzenspeicher. Chromium meldet diese Allokationsniederlage als
`EncodingError: Unable to decode audio data` — dieselbe Meldung wie bei einem fehlenden Codec.
Genau das dokumentiert `src/diarization/audioDecode.ts`s Kopfkommentar heute noch als Begründung.

Die Dateigrösse sagt dabei nichts über die Dauer: die Teams-Bitrate schwankt zehnfach.

### Welche Wege wir genommen und wieder verlassen haben

| Weg | Was er war | Warum er wegfiel |
|---|---|---|
| Runde 1 — Diagnose | Fehlercodes statt Sammel-`catch`, `audioDiagnostics.ts`, „Copy error details" im `ErrorScreen` | **Geblieben.** Kein Pflaster, sondern das Messgerät — es fand die echte Ursache, nachdem drei Hypothesen danebenlagen. Die Kundin hatte gesperrte DevTools; die Diagnose musste über die Zwischenablage vom Gerät kommen. |
| Runde 2 — `OfflineAudioContext` @ 16 kHz + `AUDIO_TOO_LONG` | Drittelt den Speicher auf ~1,84 GB, weist zu lange Dateien vorab ab | Verworfen. Machte 2 h 40 ehrlich abgewiesen statt langsam abgewiesen — löste nichts. |
| Plan 010 — eigener mp4-Demuxer | Bereichsweise, aber nur mp4/m4a | Vom Owner verworfen: „kein Pflästerli". webm — also localRecs **eigene** Aufnahmen — wäre auf dem alten Pfad geblieben, und die auslösende Kundendatei wäre weiterhin am Guard gescheitert. |
| libav.js | FFmpeg-WASM als Decoderbasis | Kein AAC. Die modularen Per-Codec-Varianten sind seit 6.7.7.1.1 (Juni 2025) nicht mehr im Release, `@libav.js/variant-aac` gibt 404 (MPEG-Patente). Die ursprüngliche Aussage stammte aus einer README, nicht aus geprüftem Code. |
| `audio-file-decoder` | Zum Lesen geholt und geprüft | Wieder verworfen. Echtes Seeking bestätigt, aber eigenes WASM nötig, tot seit 2021, kein matroska — die README versprach Codecs, die das `makefile` nicht aktivierte. |
| **Mediabunny** | Reines TypeScript, **kein WebAssembly**, demuxt selbst, dekodiert über die WebCodecs des Browsers | **Genommen.** Deckt mp4/AAC *und* webm/Opus ab — ein Leser für alle Eingänge. Kein Binary zu holen, also wird das Offline-Versprechen stärker, nicht schwächer. Kommt als npm-Pin `1.52.3`; gelesen wurde die Quelle bei `eceb35080` (siehe `docs/VENDORED.md`). |

Beide Bibliotheken wurden zum **Lesen** geholt, nie importiert. Der Quellcode dafür liegt lokal
unter `repos/` und ist bewusst nicht versioniert — er war einmal 95 % aller Dateien im Repo.

**Wichtig für die Erwartung:** Der eigentliche Beweistest, ein echter 2-h-40-Import auf Gerät
mit Speicher-Plateau statt -Wachstum im Chrome-Taskmanager, **ist noch nicht gefahren.**
Alles unten ist gegen Quelle und Testsuite belegt, nicht gegen einen gemessenen Lauf der
Datei, wegen der der ganze Plan existiert.

## Guidance

### Die Naht

`src/audio/pcmRangeSource.ts` ist die reine Hälfte, `src/audio/fileRangeReader.ts` der
Mediabunny-Adapter. Die Trennung existiert, weil es unter Vitest keine WebCodecs gibt
(`fileRangeReader.ts`, Kopfkommentar) — Bereichsarithmetik, Downmix und Platzierung bleiben so testbar.

```ts
// pcmRangeSource.ts — interface PcmRangeSource
export interface PcmRangeSource {
  readonly durationMs: number;
  readonly rangeCount: number;
  ranges(): AsyncIterable<PcmRange>;
  dispose(): Promise<void>;
}
```

Jeder `PcmRange` (`pcmRangeSource.ts`, `interface PcmRange`) trägt `index`, `startMs`, `endMs`,
`pcm: Float32Array` (bereits 16 kHz mono) und optional `error`.

Feste Grössen, alle im Baum nachlesbar:

| Konstante | Wert | Ort |
|---|---|---|
| `TARGET_SAMPLE_RATE` | 16 000 | `audioDecode.ts` (`TARGET_SAMPLE_RATE`) |
| `DEFAULT_RANGE_LENGTH_SEC` | 600 | `pcmRangeSource.ts` (`DEFAULT_RANGE_LENGTH_SEC`) — **ausdrücklich unkalibriert** |
| `SEGMENTATION_WINDOW_SEC` | 10 | `segmentation.ts` (`SEGMENTATION_WINDOW_SEC`) |
| `CONTIGUOUS_TOLERANCE_MS` | 1 | `importPipeline.ts` (`CONTIGUOUS_TOLERANCE_MS`) |
| `MAX_DURATION_SEC` | 24 h | `fileRangeReader.ts` (`MAX_DURATION_SEC`) |
| Watchdog Schritt / Finish / Load | 15 min / 30 min / 3 min | `engine.ts` (Watchdog-Timeouts, `#prefetchDiarizationModels`-Umgebung) |

Zwei Details, die man sonst neu herleitet:

- **Platzierung nach dem eigenen Zeitstempel des Pakets, nie nach Reihenfolge**
  (`pcmRangeSource.ts`, Platzierungslogik um `from = Math.max(0, -offset)`). Ein Paket, das über
  den Bereichsanfang ragt, liefert negativen `offset` und wird entsprechend beschnitten. Jeder
  Frame landet genau einmal an seiner wahren globalen Position — ohne Überhang-Zustand zwischen
  Bereichen.
- **Resampling einmal pro Bereich, nicht pro Paket** (`pcmRangeSource.ts`, Resampling-Aufruf über
  `TARGET_SAMPLE_RATE`). Der Akkumulator läuft auf der Quellrate; pro Paket zu resampeln setzte
  eine Naht an jede Paketgrenze — Hunderte pro Bereich.

**Fünf Tore** greifen, bevor ein einziger Bereich gelesen wird — so zählt sie die Datei selbst
(`fileRangeReader.ts`, Kopfkommentar, geprüft in `openFileRangeSource`): die gekapselte
Öffnungssequenz (ein missgebildeter Container entkäme sonst als untypisierter Fehler), keine
primäre Audiospur, Dauer ≤ 0, behauptete Dauer über `MAX_DURATION_SEC`, und ein Codec, den die
Plattform nicht dekodieren kann. Das vierte Tor kam aus einem Review (`664acca7e`) — nichts
anderes begrenzte sonst die Bereichsschleife. Die triviale Nullbyte-Prüfung (`file.size === 0`)
kommt davor und zählt nicht als Tor.

### Eine Schleife, zwei Verbraucher

`src/session/postHocRun.ts` ist „die eine Bereichsschleife der Pipeline" (Kopfkommentar der Datei):
öffnen, `source.ranges()` genau einmal durchlaufen, Transkription **und** Diarisierung aus
demselben Durchgang füttern (`postHocRun` Hauptschleife), im einen `finally` schliessen. Vorher
dekodierte der Import-Pfad den Blob und der Sprecher-Pfad denselben Blob ein zweites Mal.

Der Ganzdatei-Pfad ist **gelöscht, nicht umgangen**: `decodeAudioBlobTo16kMonoPcm`, die
`AudioContext`-Auswahl und die Ganzdatei-Einstiege sind weg (`f3f95fa40`). `decodeAudioData`
kommt in keiner Produktionsdatei mehr vor — nur noch in Prosa-Kommentaren, die erklären,
was entfernt wurde.

Beide Worker-Aufrufe übergeben den Puffer per `Comlink.transfer` (`engine.ts`, Transcribe-/
Diarisierungs-Aufrufe), also detachte der erste Verbraucher dem zweiten den Speicher. Die
defensive Kopie ist mittlerweile **bedingt**, nicht mehr pauschal einmal pro Bereich: `postHocRun`
kopiert nur noch, wenn die Range tatsächlich nicht leer ist UND beide Verbraucher laufen —
`if (diarization && !empty) forDiarization = transcriber ? range.pcm.slice() : range.pcm;`
(`postHocRun.ts`, Hauptschleife) — ~38 MB bei 600 s, aber eben nur dort, wo sie wirklich gebraucht
wird.

### Nähte, die nicht doppeln

`src/session/rangeWindowing.ts` (geteilt mit dem Live-Treiber):

- **Dedup nach Zeitstempel, nicht nach Text** — `commitSegments` führt ein monoton wachsendes
  `committedUntilMs` und behält nur Segmente, deren Mittelpunkt danach liegt.
- **Defer-Fenster** — ein Segment, das bis ans Pufferende reicht *und* im Lead-in des nächsten
  Bereichs beginnt, wird zurückgehalten statt ausgegeben (`commitSegments`s Defer-Zweig). Das
  schliesst die Lücke, die reine Mittelpunkt-Dedup nicht kann: sie kann ein späteres Duplikat
  überspringen, aber ein bereits ausgegebenes abgeschnittenes Segment nicht zurückholen. Ohne
  das erschienen doppelte Sätze an jeder Naht — laut Commit „zwei Dutzend Stellen" in einer
  4-h-Aufnahme.
- **`flush()`** nach der Schleife (`importPipeline.ts`, `flush()`, gerufen aus `postHocRun.ts`),
  damit ein früher `break` den letzten zurückgehaltenen Satz nicht verschluckt.
- **1 ms Toleranz statt Float-Gleichheit** (`importPipeline.ts`, `CONTIGUOUS_TOLERANCE_MS`):
  `tailEndMs` kommt aus `pcm.length / sampleRate`, der nächste `startMs` aus einem unabhängigen
  `Math.round` — exakte Gleichheit liess den Lead-in still fallen.
- **10-s-Raster**: `roundToSegmentationWindow` (`pcmRangeSource.ts`) rundet jede Bereichslänge auf
  ein Vielfaches von 10 s auf, weil `PyannoteSegmenter.segment()` intern so fenstert und ein
  Teilfenster nullpaddet. 600 ist bereits ein Vielfaches.

### Diarisierung: pro Bereich segmentieren und einbetten, einmal global clustern

`begin()` → `segmentAndEmbedRange(pcm, rangeStartMs)` je Bereich → `finish()` clustert alles
auf einmal (`postHocRun.ts`, `finish()` genau einmal aufgerufen).

Das Clustering (`src/diarization/clustering.ts`) läuft über eine **flache `Float32Array`**-Distanzmatrix
der Grösse n² statt `number[][]`, mit exakter Lance-Williams-Aktualisierung. Ein Test fängt
`Float32Array`-Allokationen ab und prüft, dass genau ein Puffer der Länge n² entsteht
(`clustering.test.ts`, Abschnitt „bounded cost at long-recording scale").

**Was sich dabei nicht geändert hat, ist die Komplexitätsklasse.** Die Suche nach dem nächsten
Paar scannt weiterhin alle aktiven Paare — Θ(n³) insgesamt. Lance-Williams entfernte nur die
Kosten *einer Aktualisierung* (Member-Rescan → Matrixzugriff). Ein Review liess genau diese
Behauptung im Header korrigieren (`4acf599cc`); der Kopfkommentar von `clustering.ts` sagt das
heute selbst. Die damals dort notierten gemessenen Konstanten (n=1000 4583 ms → 345 ms, n=2000
50220 ms → 2836 ms, Handmessung im Container, nie eine Testzusicherung) **stehen im aktuellen
Kopfkommentar nicht mehr** — die Messung bleibt als historischer Beleg dieses Dokuments gültig,
aber der Kommentar wurde seither umgeschrieben (er nennt heute die Speicherobergrenze von
~11 000 Segmenten statt der Zeitmessung) und keine neuen Zahlen wurden nachgetragen.

Derselbe Review deckte auf, dass die Fixtures die Grössengewichtung nie prüften — bei
nᵢ = nⱼ kürzt sie sich weg. Ein Fixture, das eine 3er- mit einer 1er-Cluster verschmilzt, nagelt
sie jetzt fest (`clustering.test.ts`, `it('pins the Lance-Williams size weighting for a merge
between clusters of UNEQUAL size', …)`).

### Ein Teilausfall kostet nur seinen Teil

Alle fünf Mechanismen sind im Baum belegt:

| Ausfall | Kostet | Beleg |
|---|---|---|
| Bereich unlesbar | Nur diesen Bereich — Lücken-Marker geht durch den normalen Segmentpfad in `.txt`/`.srt` | `pcmRangeSource.ts` (Gap-Marker-Erzeugung); `postHocRun.ts` (Hauptschleife, `range.error`-Zweig) |
| Diarisierung scheitert | Nur die Sprecher; `guardDiarization` schaltet den Verbraucher für den Rest ab, Transkript bleibt | `postHocRun.ts` (`guardDiarization`-Aufrufe) |
| Schreibvorgang abgelehnt | Nichts — `handleFinal(...).catch(() => {})` an beiden Schreibstellen | `postHocRun.ts`, `importPipeline.ts` (jeweils die `handleFinal`-Aufrufstellen) |
| Zwei Läufe verschränkt | Der zweite scheitert laut statt sich einzumischen | `src/diarization/runToken.ts`, `diarization.worker.ts`, `rangeDiarizationConsumer.ts` |
| Worker hängt | Watchdog verwirft *und* **terminiert den Worker** | `engine.ts` → `#recreateDiarizationWorker` → `worker.terminate()` |

Der Run-Token existiert, weil der Worker Läufe überlebt und einen Akkumulator hält: ein zweiter
Lauf, der zwischen Bereich 3 und 4 des ersten startete, wurde angenommen — beide meldeten dann
eine Sprecherzahl aus zwei Aufnahmen gemischt, ohne dass irgendwo etwas warf.

Beim Watchdog ist die Begründung lesenswert (`engine.ts`, `#recreateDiarizationWorker`s
Kommentar): eine erste Fassung liess
`#diarizationBusy` gesetzt, weil `terminate()` nicht *beweist*, dass die GPU-Arbeit stoppt.
Richtig über den Beweis, falsch über die Folge — der verwaiste Comlink-Promise settelt dann nie,
also räumt nichts das Flag ab, und **ein** Hänger verweigert die Sprechererkennung für den Rest
des Seitenlebens.

### Der Commit-Bogen

25 Commits ab `d99e26efb`. Die Wellen, gegen die Diffs geprüft.

> **Zu den SHAs:** dieser Branch ist nie gepusht, es gibt keinen PR. Alle Hashes hier sind
> rein lokal und **ändern sich**, sobald der Branch rebased oder squash-gemergt wird. Wer sie
> später nachschlägt und nichts findet, sucht nach der Commit-Betreffzeile.

1. **Clustering vorab** (08-07): `a7dbe0abb` (Fragment ohne Signal erbt Nachbar statt Sprecher 0),
   `fa34bd38d` (flache Matrix, Lance-Williams).
2. **Bau** (08-07): **`bada35baa` legt die Naht** (PcmRangeSource + fileRangeReader, Mediabunny
   verdrahtet, noch nicht benutzt) → `d8568bda2` (Import bereichsweise) → `b59a98873` (Diarisierung
   bereichsweise) → **`f3f95fa40` entfernt den Ganzdatei-Pfad** und führt beide Verbraucher zusammen.
3. **Sichtbarkeit und Vertrauen** (08-07): `834a58882` (Statuszeile, Watchdog, ErrorBoundary),
   `a8594ab9c` (`dependencyIntegrity.ts` — Offline-Versprechen wird erzwungen, nicht behauptet),
   `8d53fdfb6` (Vereinfachungsdurchgang).
4. **Erste Review-Runde** (08-07, Trailer „Aus dem Code-Review"): `664acca7e` (fünftes Tor),
   `4acf599cc` (Gewichtung festnageln, O(n²)-Behauptung korrigieren), `62916ae61` (Guard härten),
   `3ec8d73c9` (Watchdog tötet den Worker).
5. **Härtung + eigene Aufnahme zurücklesen** (08-09): `2a2a7f1c3`, `3fd47a494`, `24e1dd819`,
   `b339581ec`, `9ee18b889`, `b42ad4a69`, `e1dc99fde`, `ceb35bd84`, `d93b23597`.
6. **Letzte Review-Welle** (08-10): `258654240` (Block A — `truncate` für die `.webm`),
   `af803d2c7` (Blöcke B+C — Teilausfall, Defer-Fenster, 1-ms-Toleranz), `5f7497f2a`
   (Transkript- und Sprecher-Export gehören derselben Aufnahme; **vom Owner beim Gerätetest
   zwischen den Commits gefunden**).

Zwei Fehler derselben Klasse fielen dabei auf: `#base` ist immer `transkript` und beide Sinks
hängten an, also las `readRecordedAudio()` bei einer zweiten Aufnahme die Bytes der **ersten**
zurück (ein Demuxer liest nur das erste WebM-Dokument). Und `writeSpeakerTranscripts` hängte
bei „Neu erkennen" ein zweites vollständiges Sprecher-Transkript an das erste.

### Die Diagnose, die aus dem Supportfall blieb

**Fehlercodes** (`audioDecode.ts`, `AudioDecodeErrorCode`) — vier, alle erreichbar:
`AUDIO_EMPTY_FILE`, `AUDIO_DECODE_REJECTED`, `AUDIO_NO_AUDIO_TRACK`, `AUDIO_RANGE_READ_FAILED`.
Jeder trägt einen Benutzersatz (`AUDIO_DECODE_CODE_DESCRIPTIONS`).

**`src/diarization/audioDiagnostics.ts`** — der kopierbare Bericht am fehlgeschlagenen
`AudioDecodeError`. Läuft den Box-Baum des Containers aus den Rohbytes ab (`mdat`-Nutzlast
übersprungen), holt echte Per-Track-fourccs statt `File.type` zu glauben, ist durchgehend
best-effort und darf nie werfen — er läuft im Fehlerpfad.

**Konsolen-Diagnostik** — 23 `console.*`-Aufrufstellen in `src/` ohne Tests (neu gezählt
2026-09-02: `grep -rn "console\." src --include='*.ts' --include='*.tsx' | grep -v test`, dann auf
echte Aufrufe statt Kommentare/Strings verengt; ursprünglich 18, ein Handoff vom selben Tag nannte
20 — die Zahl ist seither durch die `App.tsx` → `sessionController.ts`-Extraktion und neue Stellen
in `ortModelCache.ts`/`sessionStore.ts` gewachsen), alle mit Präfix, alle auf Fehlerpfaden, keine
Debug-Flags, kein `window.__`-Hook. Nichts davon feuert pro Segment oder pro Bereich im
Normalbetrieb. Die wichtigsten, neu verankert:

| Präfix | Ort | Was |
|---|---|---|
| `[diarize]` | `diarize.ts` (`onDiagnostics`-Callback) | Zusammenfassung nach einem Lauf: Segmente, reliable, known, Phasenzeiten |
| `[import]` | `fileRangeReader.ts` (`buildRangeFailureDetails`-Aufrufstelle) | Bereichslesefehler samt vollem `buildRangeFailureDetails`-Bericht |
| `[import]` | `sessionController.ts` (`#runImport`) | Decode-Fehler mit `cause` und `details` |
| `[recording]` | `recordingCoordinator.ts` (Flush/Close-Fehlerpfade), `sessionController.ts` (`.webm` nicht zurücklesbar) | Flush/Close gescheitert; `.webm` nicht zurücklesbar |
| `[diarization]` | `sessionController.ts` (`runDiarization`-Fehlerpfad) | Lauf übersprungen wegen Fehler |
| `[engine]` | `engine.ts` (`#prefetchDiarizationModels`) | Modell-Prefetch gescheitert — offline meldet der nächste Lauf SD-3 |
| `[render]` | `ErrorBoundary.tsx` (`componentDidCatch`) | Unbehandelter Render-Fehler |

**Vorhandene Debug-Protokolle** unter `docs/debug/`:

- `2026-07-25-app-test-race-flakes.md` (28 KB) — zwei Einheiten zu Race-Flakes in `App.test.tsx`.
  Methode: 20 Baseline-Läufe (0/20 rot) gegen 10 Läufe unter künstlicher CPU-Last (6/10 rot).
- `2026-07-28-offline-modell-persistenz.md` (9,9 KB) — GELÖST. Ursache: `quota` der Storage-API
  ist *eigener Verbrauch + freier Kopfraum*, keine harte Decke; die gemessene Differenz waren
  exakt 10 GiB. Produktfehler dahinter: das WeSpeaker-`model.onnx` ging über
  `ort.InferenceSession.create(url)` an der Cache-Schicht **vorbei** und lud bei jedem Start neu —
  offline starb damit die Sprechererkennung, während die Transkription weiterlief. Fix:
  `src/storage/ortModelCache.ts` holt die Bytes selbst und gibt ORT einen ArrayBuffer.
- Sechs `devlog*.jsonl` (967 Zeilen, 16–52 KB) — Rohbelege dazu, aus einem echten Chrome-Lauf
  (`env`-Sätze zeigen Chrome/151, Windows, 16 Kerne, 32 GB). `devlog-run5-offline-beweis` enthält
  den echten Flugmodus-`fetch.failed` samt Stack. Erzeugt vom inzwischen entfernten `src/dev/devlog.ts`.

Zwei Bau-Lektionen aus diesem Instrument, damit sie nicht neu gelernt werden: es muss *ganz oben*
in den Entry-Imports hängen, weil transformers.js `globalThis.fetch` zur eigenen Modul-Auswertung
greift — und ein Logger, der per `POST` meldet, versagt genau dann, wenn offline der interessante
Fall ist (gelöst mit Ringpuffer, geflusht auf `online`/`visibilitychange`).

### Tests und der bekannte Flake — Stand 2026-09-02: behoben

Gemessen bei Entstehung dieses Dokuments (2026-08-10): 73 Testdateien, 906 Tests, alle grün,
13,66 s (`npx vitest run`). Verlauf über die damalige Arbeit: 711 → 831 → 848 → 880 → 906. Aktuell
(2026-09-02): **83 Testdateien, 1226 Tests**, grün, ~60 s.

**Der frühere bekannte Flake ist behoben, nicht mehr nur gemildert.** Die Ursache war die
Aufnahme-Uhr: ein echter, nicht stubbarer `window.setInterval`, der ausserhalb von `act()` ticken
konnte, während `deviceState === 'recording'`. Der Fix injiziert die Uhr statt sie zu stubben
(`src/runtime/clock.ts`, verdrahtet und getestet in `src/App.clock.test.tsx`) — die drei damals
race-anfälligen Tests (`#1` double-start, `#4` stop-then-start, `#9` meeting double-tap, darunter
der unten ehemals zitierte Flake-Test) sind seither entfernt (Owner-Entscheid 2026-08-15, siehe
Kopfkommentar von `src/App.test.tsx`): sie simulierten ein Szenario über den globalen
Space-Handler, den der Owner an diesem Tag ebenfalls entfernt hat, und das ohne ihn durch die UI
nicht mehr erreichbar ist. `stubRequestAnimationFrame()` blieb dagegen im Einsatz — es adressiert
weiterhin die `VuMeter`-rAF-Schleife, jetzt zusammen mit der injizierten Uhr statt als Teil-Fix
neben einem noch offenen `setInterval`-Problem.

**Regel bei einem roten Lauf: erst wiederholen, dann der eigenen Änderung die Schuld geben.** Diese
Regel bleibt gültig, auch wenn der hier dokumentierte konkrete Flake nicht mehr existiert.

Sonst gilt: kein `it.skip`, kein `it.todo`, kein `.retry(` irgendwo in `src/`; `vitest.config.ts`
hat keine Retry-Einstellung (nur `testTimeout: 10000`, für genau diese Härtung angehoben);
`vitest.setup.ts` hebt `asyncUtilTimeout` auf 5000 ms und pinnt die Locale auf Deutsch.
Kein anderer Test ist irgendwo als flaky dokumentiert. Die fünf realen
`setTimeout(…, 0|20)`-Flushes in `recordingCoordinator.test.ts` sind eine theoretische
Flake-Fläche, aber nie als solche aufgefallen.

### Was bewusst offen ist

| Offen | Warum es zählt |
|---|---|
| ~~**Kein Null-Frames-Wächter.**~~ **Behoben, seit 2026-09-02 verifiziert.** Der Problem-Code `RANGE_EMPTY` existiert (`src/session/problem.ts`) und wird gemeldet, wenn Bereiche leer dekodieren (`reportPassGaps` in `sessionController.ts`, ausgelöst über `pass.emptyRanges`/`pass.rangeCount` aus `postHocRun.ts`) — nicht exakt „wirft, wenn `emptyRanges === rangeCount`" wie hier ursprünglich vorgesehen, sondern ein `'notice'`-Problem pro betroffenem Lauf, das den Benutzer statt der Konsole erreicht. | War: eine Datei, die durchgehend zu null Frames dekodiert, lief als „erfolgreich" mit leerem Transkript durch. |
| **Bedingte `range.pcm.slice()`** (`postHocRun.ts`, Hauptschleife) — nicht mehr pauschal, siehe oben; kopiert nur noch bei nicht-leeren Bereichen mit aktiver Diarisierung. ~38 MB pro kopiertem Bereich. | Kosten, kein Fehler — reduziert gegenüber dem Stand dieses Dokuments. |
| **`buildRangeFailureDetails` geht nur in die Konsole** (`fileRangeReader.ts`, `buildRangeFailureDetails`). | Gegen die eigene Regel des Repos: die Konsole ist kein Kanal, den ein Benutzer liest. |
| **`DEFAULT_RANGE_LENGTH_SEC = 600` ist unkalibriert.** | Die echte Zahl kommt aus einer Messung des Quellraten-Akkumulators auf dem Gerät. |
| ~~**Der 2-h-40-Import ist nicht gefahren.**~~ | **Gefahren und bestanden am 2026-08-10 — siehe unten.** |

### Am Gerät bestätigt: der 2-h-40-Import (2026-08-10)

Der Lauf, für den die ganze Architektur existiert, ist gefahren. Beleg mit allen Ablesungen:
`docs/test/011/01/messungen.md` (nicht in Git — bleibt beim Owner).

**Speicher — Plateau, kein Wachstum.** Chrome-Taskmanager über den Lauf: Tab-Zeile
4,40 → 4,55 → 4,32 → **4,23 GB**, endet also *unter* dem Startwert.
`measureUserAgentSpecificMemory()` im Minutentakt (verfügbar, weil COOP/COEP gesetzt sind) zeigt
über 65 Minuten und rund zehn Bereiche einen Sägezahn zwischen 2713 und 3999 MB **ohne Trend**;
der Höchstwert nach einer Stunde ist identisch mit dem am Anfang. Das grösste lebende Objekt hängt
nicht mehr an der Länge der Aufnahme — die These des Dokuments, am Gerät gemessen.

**Laufzeit 1:54:12 für 2 h 40 Audio = 0,714 × Aufnahmelänge**, Transkription und Sprechererkennung
zusammen in einem Durchgang. Das bestätigt die Rechnung aus den Owner-Messwerten (35 + 8 min pro
Stunde Audio ≈ 0,72 ×) und korrigiert die „~1 h 40" aus dem Handoff, die nur die Transkription
zählten.

**Die GPU-Zeile war ein Fehlalarm im Rückspiegel.** Sie stieg über 36 Minuten monoton
(2,84 → 3,02 → 3,22 GB) und war deshalb als offene Frage notiert — dann drehte sie und pendelte
sich auf 3,08 GB ein. ORTs WebGPU-Puffer-Cache beim Warmlaufen. Ebenso war ein früher Verdacht auf
der Tab-Zeile (+142 MB über 24 Minuten ≈ 40 MB pro Bereich, unangenehm nah an den 38,4 MB PCM
eines Bereichs) ein Messartefakt vor dem nächsten Sammellauf: zwölf Minuten später lag der Wert
229 MB tiefer. **Ein Leck gibt nicht zurück** — das ist die Regel, an der sich beides entschied.

**Konsole fehlerfrei**: kein `[import] range read failed`, kein `[import] decode failed`, keine
Lückenmeldung. Diarisierung: 5062 Segmente, 1778 verlässlich, 176 Roh-Cluster → 3 Sprecher mit
2:07:00 Sprechzeit (79 % der Aufnahme). **`flush()` hält**: der letzte Satz steht vollständig im
Transkript, inhaltlich als Schlusswort erkennbar.

Damit ist auch `DEFAULT_RANGE_LENGTH_SEC = 600` nicht mehr unkalibriert *im Sinne von unerprobt* —
600 s tragen einen 2-h-40-Lauf auf dieser Hardware. Eine Messung des Quellraten-Akkumulators, die
den Wert *herleitet* statt ihn zu bestätigen, steht weiterhin aus.

#### Offen geblieben: Wiederholungen im Transkript

Der Owner berichtet Stellen, an denen sich Text wiederholt. Die Ursache ist **nicht entschieden**,
und die Aufnahme ist aus Datenschutzgründen nicht einsehbar — sie bleibt beim Owner. Es gibt zwei
Kandidaten, und sie sind allein an Zeitstempeln unterscheidbar:

| Kandidat | Signatur im `.srt` |
|---|---|
| **Naht-Duplikat** — der Fehler, gegen den das Defer-Fenster in `commitSegments` gebaut wurde | Wiederholungen häufen sich auf Vielfachen von 600 s (10:00, 20:00, 30:00 …) |
| **Whisper-Wiederholungsschleife** — bekanntes Modellverhalten bei langen oder stillen Passagen | Wiederholungen liegen verstreut, ohne Bezug zum Raster |

Das Prüfrezept, das ohne Herausgabe von Daten auskommt, steht in
`docs/test/011/01/nahtpruefung.md` (nicht in Git): es misst zu jeder Wiederholung den Abstand zur
nächsten 600-s-Grenze und gibt nur Zahlen aus, kein Wort aus der Aufnahme. Häufen sich die
Abstände nahe null, ist es die Naht; sind sie über [0, 300] gleichverteilt, ist es Whisper. Die
Schwellen sind **vor** dem Lauf notiert, damit die Zahl nicht nachträglich passend gedeutet wird.
Bis es gefahren ist, gilt die Naht als **unbestätigt**, nicht als fehlerhaft: der Speicherbeweis
steht unabhängig davon.

### Wo das Material liegt

Der Änderungssatz ist seit dem 2026-08-11 in `main`; `feat/ranged-audio-decoder` war die Werkbank
und ist als Fast-Forward eingeflossen.

Von der Arbeitsablage unter `docs/` ist nur versioniert, was **Ergebnis** ist und nicht
Arbeitsmaterial: `VENDORED.md`, die `debug/`-Protokolle und dieses Dokument. Die Pläne, die
Handoffs und die Messbelege bleiben beim Owner — die Belege deshalb, weil sie an echten
Befragungen entstanden sind und localRec verspricht, dass Aufnahmen das Gerät nicht verlassen.
Ein Dokument, das diesem Versprechen widerspricht, um es zu belegen, wäre der falsche Beweis.

Wo dieses Dokument auf solche Dateien verweist, sind sie als *nicht in Git* markiert. Der Verweis
bleibt trotzdem stehen: er sagt, dass die Zahl aus einer Messung stammt und nicht aus der
Erinnerung — und wer sie nachrechnen will, misst selbst, nach dem Rezept, das hier steht.

## Why This Matters

Die ersten beiden Entwürfe kurierten das Symptom — ein Containerformat, oder ein Umweg-Binary.
Die Ursache war, dass die Spitzenlast beim Ganzdatei-Decode an der **Dauer** hängt. Der
Bereichsleser adressiert genau das: das grösste lebende Objekt ist ein Bereichsakkumulator,
unabhängig von der Aufnahmelänge — und das für jeden Container und Codec, den die WebCodecs des
Browsers ohnehin können. Zwei Decodier-Durchgänge zu einem zusammenzulegen entfernte nebenbei
eine zweite, unabhängige Verschwendung.

Der zweite Ertrag ist die Form unter Teilausfall. Bereichsfehler, Diarisierungsfehler und
abgelehnte Schreibvorgänge sind je an der kleinstmöglichen Stelle eingefangen — weil jede dieser
Grenzen eine echte Naht ist (ein Generator, der `continue`n kann; ein `guardDiarization`-Wrapper;
ein `.catch` an einer Schreibstelle) und nicht ein `try` um die ganze Pipeline. Bei einem Lauf,
der drei Stunden dauert, ist das der Unterschied zwischen „Minute 187 kostet Minute 187" und
„Minute 187 kostet alles".

Und der dritte, unterschätzte: **die Diagnose war das Werkzeug, das die Architektur fand.** Drei
Hypothesen lagen daneben, bis ein kopierbarer Bericht die echte Rechnung zeigte. Das ist dieselbe
Lektion wie beim Diarisierungs-Threshold: vier Runden Raten, eine Runde Messen.

## When to Apply

- Die Spitzenlast muss unabhängig von der **Länge** der Eingabe begrenzt sein, nicht von ihrer Grösse.
- Zwei oder mehr Verbraucher brauchen dieselben dekodierten Daten und holen sie sich heute doppelt.
- Korrektheit an Fensterkanten zählt: Sätze dürfen an einer Bereichsgrenze weder doppeln noch
  abbrechen. Das Zeitstempel-Defer-Muster aus `rangeWindowing.ts` überträgt sich auf jedes
  fenstergebundene Modell ohne Aufmerksamkeit über die Fenstergrenze hinweg.
- Ein Fehler in einem langen Lauf soll degradieren statt fertige Arbeit wegzuwerfen.

Nicht nötig, wenn die ganze Eingabe ohnehin bequem in den Speicher passt, oder wenn es nur einen
Verbraucher und keine Fenstergrenze gibt.

## Examples

**Vorher** (entfernt, siehe `audioDecode.ts`s Kopfkommentar): ein `decodeAudioBlobTo16kMonoPcm(blob)`
über `AudioContext.decodeAudioData`, Kosten proportional zur Gesamtdauer — und der Sprecher-Pfad
dekodierte denselben Blob per `runDiarization(blob)` ein zweites Mal.

**Nachher** — die Form, die `postHocRun` fährt (`postHocRun.ts`, Hauptfunktion, gekürzt):

```ts
source = await deps.openSource(blob, { onScanProgress: report });

for await (const range of source.ranges()) {
  if (range.error) { /* Lücken-Marker, der Lauf geht weiter */ }
  const empty = /* pcm all-silence check */;
  let forDiarization = null;
  if (diarization && !empty) forDiarization = transcriber ? range.pcm.slice() : range.pcm; // Kopie nur wenn nötig
  await transcriber?.transcribeRange(range, ...);        // commitSegments + Defer-Fenster
  if (diarization) await guardDiarization(() =>
    diarization.segmentAndEmbedRange(forDiarization, range.startMs));
}

await transcriber?.flush();                              // letztes zurückgehaltenes Segment
if (diarization) await guardDiarization(async () => {
  timeline = await diarization.finish();                 // einmal global clustern
});
```

Ein Öffnen, eine Schleife, ein Schliessen; beide Verbraucher aus demselben Durchgang; jeder
Fehlermodus an seiner eigenen Stelle eingefangen.

## Related

- `docs/plans/2026-08-07-011-feat-ranged-audio-decoder-plan.md` — der Plan (nicht in Git)
- `docs/handoff/2026-08-10-plan-011-review-fixes-umgesetzt.md` — die letzte Review-Welle im Detail
  (nicht in Git)
- `docs/debug/2026-07-25-app-test-race-flakes.md` — der Flake oben, mit Messmethode
- `docs/debug/2026-07-28-offline-modell-persistenz.md` — Offline-Persistenz, gelöst
- `docs/VENDORED.md` — Regeln für `repos/`
- `CONTEXT.md` — die Begriffe, die dieses Dokument voraussetzt (auf Englisch: Recording, Run,
  Range, Seam, Gap)
