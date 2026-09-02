# Debug-Protokoll — Bleiben die Modelle auf dem Gerät? (Offline-Persistenz)

**Datum:** 2026-07-28 · **Status:** **GELÖST** (Ursache belegt, Fix gebaut, am Gerät nachgemessen)
· **Branch:** `main` · **Commits:** `0c47b1e` (Multi-CPU), `ece6d94` (Offline-Fix)

Messprotokolle: `docs/debug/devlog-run1..run4-*.jsonl` (Nachtläufe),
`devlog-run5-offline-beweis-2026-07-28.jsonl` (Messung A + B + Flugmodus),
`devlog.jsonl` (Abnahmelauf nach dem Fix).

---

## Ausgangslage

Die Sitzung begann mit einer Leistungsfrage — Sprecher-Erkennung bei ~1× Echtzeit — und die war
schnell gelöst (fehlende Cross-Origin-Isolation, kein `SharedArrayBuffer`, einkerniges WASM;
siehe `0c47b1e` und die KTD4-Revision in `CONTEXT.md`). Daraus fiel die eigentliche Frage an:

> Bleibt das Modell nach dem einmaligen Download dauerhaft auf dem Gerät?

Daran hängt das zentrale Produktversprechen — «Flugmodus einschalten. Es läuft weiter.»

**Symptom.** Auf `http://localhost:4173` (Preview) scheiterte das Ablegen **genau einer** Datei
in der Cache Storage: `encoder_model_fp16.onnx` (1,27 GB). transformers.js meldete nur
`Unable to add response to browser cache: UnknownError: Failed to execute 'put' on 'Cache':
Unexpected internal error.` und lief still ohne Cache weiter. Alle anderen elf Einträge waren da.

**Arbeitsmodus (Owner-Auflage).** Erst messen, dann Pause und Recherche, dann entscheiden, erst
danach bauen. Die Auflage entstand, weil in dieser Sitzung dagegen verstossen wurde: eine
Implementierungs-Einheit war bereits bestellt, gestützt auf die ungeprüfte Annahme, der Cache sei
schuld. Der Owner stoppte sie mit dem Einwand «die Transkription lief heute Morgen offline» — und
hatte recht.

---

## Das Messinstrument

`src/dev/devlog.ts` (temporär, nach Abschluss wieder entfernt) spiegelte pro Kontext:
Umgebungs-Schnappschuss (`crossOriginIsolated`, Kerne), alle `console.*`, jeden ausgehenden
Aufruf samt Statuscode, die Resource-Timing-Liste nach Herkunft, und `cache.put`/`cache.match`
mit Schlüssel, Grösse und echtem Fehler.

Zwei Konstruktionsfehler der ersten Fassung, beide lehrreich:

1. **Blinder Fleck.** Der Netz-Abgriff hing an `installDevlog()`. transformers.js merkt sich
   `globalThis.fetch` beim Auswerten seines eigenen Moduls (`DEFAULT_FETCH = globalThis.fetch
   .bind(globalThis)`) — stand `devlog` dahinter, sah der Abgriff den 1,5-GB-Download nicht.
   «Nichts geloggt» ist nur dann ein Beweis, wenn das Instrument nachweislich hinschauen konnte.
   Behoben, indem der Abgriff am Modul-Import hing und `devlog` erster Import jeder
   Einstiegsdatei war.
2. **Der Logger war offline selbst blind.** Die `POST /__devlog`-Aufrufe scheiterten genau dann,
   wenn es interessant wurde. Behoben mit einem Ringpuffer, der bei `online` und
   `visibilitychange` nachliefert.

---

## Messungen

### A — Forensik auf `:5173` (Dev, alte Herkunft, nichts angeklickt)

```
transformers-cache (12): …, encoder_model_fp16.onnx, …
quota: 12'233'510'522   usage: 1'496'092'282
```

Der Encoder **war** dort, mit seinen 1,3 GB im Verbrauch. Also hatte nicht Chromes HTTP-Cache
ausgeholfen; `:4173` verhielt sich anders.

### B — sauberer Durchlauf auf `:4173` (Preview, Clear site data)

| | vorher | nachher |
|---|---|---|
| `quota` | 10'742'765'633 | 12'231'995'178 |
| `usage` | 5'347'393 | 1'494'576'938 |
| Differenz | **10'737'418'240** | **10'737'418'240** |

`cache.put encoder_model_fp16.onnx → 1'274'342'603 B, ok: true`. **Es funktionierte.** Zwölf
`put`, null Fehlschläge.

Die Differenz ist auf das Byte konstant und beträgt **exakt 10 GiB**. Chrome meldet als `quota`
nicht die Obergrenze, sondern *eigener Verbrauch + freier Topf*. Damit lesen sich die Nachtläufe
neu: die dort gemessenen 1'687 MB `quota` bei 276 MB Verbrauch waren **1'411 MB freier Topf** für
eine 1'274-MB-Datei — zu knapp, Fehlschlag erklärt.

### Der Rest der Erklärung: Inkognito

Der 5'402-MB-Lauf blieb damit unerklärt (5,1 GB Topf hätten reichen müssen). Auflösung vom Owner:
die Nachtläufe liefen in einem **Inkognito-Fenster**. Chrome deckelt dort das Kontingent hart
statt es von der Platte abzuleiten, und die Cache Storage liegt im Arbeitsspeicher — ein
1,27-GB-`put` stösst gegen eine Wand, die nichts mit freiem Plattenplatz zu tun hat, und meldet
sich als genau dieses nichtssagende `UnknownError`.

**Nicht gegengeprüft.** Der Bestätigungstest (Inkognito-Tab, Modell laden, Fehlschlag erwarten)
wurde bewusst nicht gefahren: im normalen Fenster ist die Persistenz dreimal belegt, und das ist
der Fall, der zählt. Bleibt eine offene Restunsicherheit, falls jemand die App im Inkognito-Modus
testet.

### Flugmodus — der eigentliche Produktbeweis

Echter Flugmodus, nicht DevTools-«Offline» (das kappt auch `localhost` und tötet den Logger —
ein früherer Testlauf war genau daran gescheitert und hatte einen Hänger vorgetäuscht).

- **Transkription: lief.** `encoder_model_fp16.onnx hit: true`, Decoder `hit: true`, ORT-WASM
  `hit: true`. Jeder HF-Aufruf im Offline-Fenster steht als `fetch.failed` im Log.
- **Sprecher-Erkennung: starb.** `diarization.initialize failed: TypeError: Failed to fetch`,
  drei Anläufe, dreimal derselbe Fehlschlag. Rückfall griff sauber: Transkript vollständig
  gespeichert, verständliche Meldung, kein Hänger.

---

## Ursache

Die Sprecher-Erkennung besteht aus zwei Modellen, und nur eines lag im Cache:

| Modell | Ladeweg | offline |
|---|---|---|
| pyannote-segmentation | transformers.js `from_pretrained` | `hit: true` |
| WeSpeaker `model.onnx` | `ort.InferenceSession.create(url)` | **nie im Cache** |

Eine Zeile in `diarization.worker.ts`: der Embedder bekam eine **URL**, also lud ORT selbst — an
der Cache-Storage-Schicht von transformers.js vorbei. Für diese Datei stand im ganzen Log kein
einziges `cache.put` und kein einziges `cache.match`, auch nicht im Online-Lauf. Sie wurde bei
jedem Start neu geholt (26,5 MB) und sofort wieder vergessen.

---

## Fix (`ece6d94`)

`src/storage/ortModelCache.ts` holt die Bytes selbst: `match` → sonst `fetch` → `clone` → `put`.
ORT bekommt einen ArrayBuffer statt einer URL. Jeder Cache-Schritt ist ein Bestenfalls-Versuch;
scheitert er, lädt das Modell trotzdem — aber **laut** (`console.warn`), weil stilles
Nicht-Ablegen genau die Fehlerart ist, die diese Sitzung gekostet hat.

**Cache Storage statt OPFS.** Bei 26 MB heisst Erholung «nochmal laden». Die wiederaufnehmbare
OPFS-Maschinerie, die diesen Aufwand bei 1,3-GB-Brocken verdient hätte, ist inzwischen entfernt —
`modelCache.ts` ist heute nur noch `buildHfResolveUrl`, ein 4-zeiliger HF-URL-Baustein ohne eigene
Cache-Logik. Der hier beschriebene Fix (`src/storage/ortModelCache.ts`,
`KEPT_CACHE_NAMES` in `src/storage/appShellCache.ts`) steht davon unberührt weiter.

**Verworfen:** WeSpeaker über transformers.js' `AutoModel.from_pretrained` laufen zu lassen
(dann wäre das Caching gratis). `WeSpeakerResNetModel` existiert dort, aber `embedding.ts`
rechnet die Fbank-Merkmale bewusst selbst und arbeitet gegen eine injizierte `OrtSessionLike` —
um beides zu behalten, müsste man an das interne `.sessions`-Feld heran. Gewinn wären fünfzehn
Zeilen, Preis eine Kopplung an Interna.

### Mitgefundener Fehler

`clearAppShellCache()` («Löschen & neu laden») räumt jede Cache-Storage-Ablage ausser einer
Ausnahmeliste — und auf der stand nur das WASM-Backend. `transformers-cache` mit 1,5 GB Whisper
und pyannote stand nicht drauf. Der Dateikopf begründete das damit, die Modelle lägen in OPFS und
seien «ausser Reichweite»; das stimmt nicht, `modelCache.ts` ist an keinen Download angeschlossen.
Die Datei warnte vor dem teuersten Fehler, den sie machen könnte, und machte ihn.

Der bestehende Test war dagegen **blind**, weil er gegen `KEPT_CACHE_NAMES` selbst prüfte —
tautologisch, passt zu jeder Liste. Der neue nennt die Namen wörtlich.

---

## Abnahme am Gerät

```
12:22:26  cache.match  ort-model-cache  model.onnx   hit: false     ← kalt
12:22:28  cache.put    ort-model-cache  model.onnx   26'535'549 B  ok: true
   ↓ Netz aus
12:23:10  cache.match  ort-model-cache  model.onnx   hit: true
12:23:48  cache.match  ort-model-cache  model.onnx   hit: true
```

Ein Download, danach kein einziges Netzereignis mehr — weder erfolgreich noch gescheitert. In der
Console: `[diarize] segments=23 reliable=9 → speakers=[17.4, 12.3, 6.1]s`. Sprecher-Erkennung im
Flugmodus. Null `SD-3`-Übersprünge, null `ortModelCache`-Warnungen.

---

## Restunsicherheiten

1. **Die Ablage ist räumbar.** `navigator.storage.persist()` wird auf dieser Herkunft abgelehnt
   (`persisted() === false`), in jedem gemessenen Lauf. Räumt Chrome unter Speicherdruck auf, ist
   das Modell weg — und die App sollte das erkennen und sagen, statt offline in ein
   `Failed to fetch` zu laufen. Das ist die letzte echte Lücke im Offline-Versprechen.
2. **Inkognito ist unbestätigt** (siehe oben). Wer die App dort testet, erlebt vermutlich weiter
   den `UnknownError` beim Encoder.
3. **Wenig freier Plattenplatz** bleibt ein echter Fehlerfall: unter ~1,5 GB freiem Topf passt
   der Encoder nicht, und der Nutzer sieht heute nur die Meldung von transformers.js.
4. **Der 1,3-GB-Encoder liegt weiterhin in fremder Hand** (`transformers-cache`, von
   transformers.js verwaltet). Benennt die Bibliothek ihre Ablage um, kostet das einen vollen
   Neudownload. Bewusst hingenommen; nichts prüft es.

---

## Fehler, die nicht wiederholt werden sollen

1. **Eine Implementierungs-Einheit bestellen, bevor die Ursache bewiesen ist.** Messen statt raten.
2. **Ein Beweiswerkzeug mit blindem Fleck.** «Nichts geloggt» beweist nur etwas, wenn das
   Instrument nachweislich hinschauen konnte.
3. **Offline-Tests in `npm run dev`.** DevTools-«Offline» kappt auch `localhost`. Echte
   Offline-Tests gehören auf Preview, echtes Netz aus.
4. **Kommentare, die eine Annahme als Tatsache führen.** Zwei Dateiköpfe behaupteten, die Modelle
   lägen in OPFS. Beide waren jahrelang falsch, und einer davon deckte einen Datenverlust-Bug zu.
