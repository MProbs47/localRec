# Debug handoff — `App.test.tsx`-Flakes unter Volllast (U1, reine Diagnose)

**Hinweis (2026-09-02):** Historisches Protokoll. Die hier vermutete Grundursache — die
Aufnahme-Uhr liess sich nicht stubben — ist seither durch Uhr-Injektion behoben
(`src/runtime/clock.ts`, `src/App.clock.test.tsx`). Die drei hier benannten Race-Tests (#1
double-start, #4 stop-then-start, #9 meeting double-tap) sind entfernt (Owner-Entscheid
2026-08-15, siehe `src/App.test.tsx`-Dateikopf) — anders als teils angenommen bleibt
`stubRequestAnimationFrame()` selbst aber im Einsatz, jetzt zusammen mit der injizierten Uhr.
Die Session-Logik aus `App.tsx`, um die es hier ging, lebt heute in `src/session/sessionController.ts`.

**Datum:** 2026-07-25 · **Status:** **DIAGNOSTIZIERT** (zwei Fehlschläge reproduziert, Ursache für
den häufigeren mit hoher Sicherheit belegt) — **kein Fix in dieser Einheit**, siehe U2 · **Branch:**
`feat/i18n-info-consent`

Plan: `docs/plans/2026-07-25-007-feat-mehrsprachige-ui-info-einwilligung-plan.md` (nicht in Git),
Einheit U1.
Kein Produktionscode, kein Testcode geändert — nur Messung + dieses Dokument.

---

## Symptom

`src/App.test.tsx` hält vier absichtlich timing-sensitive Race-Tests (#1 double-start, #4
stop-then-start, #9 meeting double-tap, Regression-Lock `resetAnnotationState`), gebaut mit
echten deferred Promises + dem globalen Space-Handler (siehe Kommentarblock oben in der Datei).
Isoliert laufen sie 10/10 grün. Unter Volllast der gesamten Suite (53 Dateien / 502 Tests, bis zu
15 parallele Vitest-Forks auf 16 Kernen) reisst gelegentlich eine Assertion in einem dieser vier
Tests — vor dieser Einheit nur anekdotisch beobachtet (~1 Fehlschlag pro 5–14 Läufe), nie mit
Testname + reissender Assertion + Mechanismus belegt.

---

## Messung

### Basislinie (kein künstlicher Druck)

`npx vitest run`, **20× hintereinander**, sequentiell (Skript:
`scratchpad/u1/run_baseline.sh` + `run_baseline2.sh`).

| Metrik | Wert |
|---|---|
| Läufe | 20 |
| Fehlschläge | **0** |
| Ergebnis pro Lauf | 53 Dateien / 502 Tests grün |
| Dauer pro Lauf | 7.5–8.4 s |

Deckt sich mit der Plan-Notiz „isoliert 10/10 grün" — 20/20 bei üblicher Systemlast bestätigt das
nur zusätzlich: Die Rate ist niedrig genug, dass 20 Läufe ohne Druck nichts zeigen.

### Unter künstlichem CPU-Druck

20 Dauerlast-Prozesse (`yes > /dev/null`, Skript `scratchpad/u1/burners.sh`) auf der 16-Kern-Maschine
gestartet — zusammen mit Vitests eigenen bis zu 15 Forks damit deutlich mehr lauffähige Prozesse als
Kerne (Load Average sprang sofort auf ≈ 10.6 und stieg weiter). Danach **10× `npx vitest run`**
(Skript `scratchpad/u1/run_loaded.sh`), Burner am Ende sauber gekillt (`kill_burners.sh`).

| Metrik | Wert |
|---|---|
| Läufe | 10 |
| Fehlschläge | **6 von 10 (60 %)** |
| Dauer pro Lauf | 16–20 s (ggü. ~8 s Basislinie — die interne `environment`-Hook-Zeit allein stieg auf 64–75 s, reine Fork-Konkurrenz) |

**Fehlschlag-Verteilung (6 von 10 Läufen):**

| # | Test | Reissende Assertion | Fehlerbild |
|---|---|---|---|
| 5× | `App state machine (U9) > regression lock: resetAnnotationState (U6) > runs two consecutive start->stop cycles without throwing` | `App.test.tsx:698` — `await waitFor(() => expect(deviceState()).toBe('recording'))` | **echter RTL-`waitFor`-Timeout** (Stack: `Timeout.checkRealTimersCallback` → `checkCallback` → `wait-for.js`). `AssertionError: expected 'stopped' to be 'recording'` — der Wert **bleibt** bei `'stopped'`, er kommt nicht verspätet. |
| 1× | `App state machine (U9) > #9 meeting double-tap > two rapid Space stops while coordinator.stop() drains close the session only once` | `App.test.tsx:532` — `expect(coordinator.stop).toHaveBeenCalledTimes(1)` | **synchrone Wert-Abweichung, kein `waitFor`** — `AssertionError: expected "vi.fn()" to be called 1 times, but got 0 times`, direkt nach den zwei `fireEvent.keyDown`-Taps, ohne jeden Await dazwischen. |

Insgesamt in dieser Einheit gefahrene Suite-Läufe: **30** (20 Basis + 10 Last) — innerhalb des
vorgegebenen ~35-Lauf-Budgets.

Rohlogs: `scratchpad/u1/baseline_run_{1..20}.log`, `scratchpad/u1/loaded_run_{1..10}.log`,
Zusammenfassungen in `baseline_summary.log` / `loaded_summary.log`.

---

## Hypothesenprüfung

### H1 — RTL-`waitFor`-Standardfrist (1000 ms / 50 ms Polling): **WIDERLEGT als Ursache, aber optisch bestätigt**

Der `resetAnnotationState`-Fehlschlag **sieht aus** wie H1 (Stacktrace endet exakt in RTLs
Timeout-Pfad, `checkRealTimersCallback`) — das ist aber eine Täuschung. Eine höhere Frist (10 s,
30 s) würde **nichts** ändern: `deviceState()` bleibt für den ganzen Poll-Zeitraum `'stopped'`, der
Wert trudelt nicht verspätet ein. Der zugrunde liegende Klick wurde **verschluckt** (siehe H2unten)
— nicht verlangsamt. H1 ist damit als **Fehlschlags-Mechanismus falsifiziert**, obwohl das
Fehlerbild oberflächlich danach aussieht. Für #9 (Zeile 532) greift H1 gar nicht: Dort gibt es
keinen `waitFor` in der reissenden Zeile, die Assertion ist rein synchron.

### H2 — synchrone Zähl-/Zustands-Assertions sind lastabhängig, weil ein async Handler-Rest noch offen ist: **BESTÄTIGT (präzisiert) für `resetAnnotationState`, PLAUSIBEL für #9**

Root Cause für den 5× reproduzierten `resetAnnotationState`-Fehlschlag, mit Zeilenverweisen in
`src/App.tsx`:

1. `stopRecording`s Live-Mic-Zweig (`App.tsx:857`, `setDeviceState('stopped')`) setzt den
   State **synchron als allererste Anweisung**, **bevor** `await engine.stopLive()` (Z. 869) und
   `await coordinator.stop()` (Z. 870) überhaupt beginnen.
2. Der Re-Entrancy-Guard (`transitionRef.current`, gesetzt/gelöscht in `runExclusive`,
   `App.tsx:731–743`) wird erst im `finally` **nach** diesen beiden Awaits **und** dem restlichen
   Funktionsrumpf (`assembleRecordedAudio()`/`setPendingAnnotation`, Z. 879–882) auf `false`
   zurückgesetzt — `setBusy(false)` läuft im **selben** `finally`.
3. `App.test.tsx:700` wartet nur auf `deviceState() === 'stopped'` — dieser Wert ist (Punkt 1)
   schon **vor** dem Guard-Reset sichtbar. `waitFor`s allererster (synchroner) Check trifft also
   sofort zu; der Test fährt fort, **ohne** dass der Guard schon gelöscht sein muss.
4. Die nächste Schleifen-Iteration feuert sofort `fireEvent.click('Aufnahme starten')`
   (`App.test.tsx:697`). Ist der kurze Rest-Await-Zweig aus Schritt 2 zu diesem Zeitpunkt noch
   nicht durchgelaufen, sieht `startRecording`s `runExclusive` `transitionRef.current === true`
   und **kehrt sofort zurück** (`App.tsx:734`, stiller No-op) — der Klick verpufft wirkungslos.
   `deviceState` erreicht `'recording'` **nie wieder**, der anschliessende `waitFor` läuft in den
   echten 1000-ms-Timeout.
5. Unter Basislast ist dieses Fenster (ein paar Mikrotask-Ticks: zwei triviale `vi.fn(async () =>
   {})`-Resolves + Restfunktion) offenbar meist schon geschlossen, bevor der nächste Klick
   feuert — 0/20 Fehlschläge. Unter künstlicher CPU-Konkurrenz (mehr lauffähige Prozesse als
   Kerne) verschiebt sich die Chance spürbar — 5/10 Fehlschläge mit demselben Symptom.

Das ist exakt die von H2 benannte Fehlerklasse (eine unmittelbar folgende synchrone Aktion setzt
voraus, dass ein async Handler **vollständig** abgeklungen ist, nur weil **ein** seiner
Nebeneffekte — hier `deviceState` — schon sichtbar wurde) — nur dass hier nicht der `flush()`-Helfer
beteiligt ist (er wird in diesem Test gar nicht aufgerufen), sondern derselbe Denkfehler eine Ebene
höher: **`waitFor(deviceState)` bestätigt nur den beobachteten State, nicht den Guard, der
denselben Handler noch offen hält.**

Für **#9** (1× reproduziert) passt dasselbe Muster nicht 1:1: `startMeeting` (`App.tsx:913–989`)
setzt `deviceState('recording')` als **letzte** Anweisung vor dem Rücksprung — Guard-Reset und
State-Flip liegen dort im selben Mikrotask-Tick, das in Punkt 1–4 beschriebene Fenster existiert
für den Start-Pfad strukturell nicht. Die naheliegende Alternativerklärung — der globale
`keydown`-Listener (`App.tsx:1036–1047`) hängt an einer veralteten `toggleRecording`-Closure, weil
der zugehörige `useEffect` (Abhängigkeit `[toggleRecording]`) als passiver Effekt noch nicht
nachgezogen hat, als die zwei `fireEvent.keyDown`-Taps unmittelbar nach `waitFor(recording)`
feuern — bleibt **plausibel, aber in dieser Einheit nicht bewiesen**: RTLs `waitFor` läuft selbst in
einem async `act()`, das passive Effekte vor der Auflösung eigentlich nachziehen soll, wodurch diese
Erklärung eigentlich nicht greifen dürfte. Ohne Instrumentierung von `src/` oder der Testdatei (aus
U1-Scope) liess sich der genaue Mechanismus für #9 mit dem verbleibenden Messbudget nicht
abschliessend klären — siehe Restunsicherheiten.

### H3 — reale Timer überleben den Teardown: **grösstenteils entkräftet, ein Punkt bleibt offen**

Inventar realer Timer, die während `App.test.tsx` tatsächlich laufen (viele Klassen mit eigenen
`setInterval`s — `RecordingCoordinator`, `LiveCapture`, `liveBlockDriver` — sind in dieser Datei
komplett `vi.mock`t und laufen **nicht** echt):

| Quelle | Timer | Cleanup geprüft |
|---|---|---|
| `App.tsx:694–701` (Aufnahme-Uhr) | `window.setInterval`, 250 ms, abhängig von `recording` | `return () => window.clearInterval(id)` — korrekt an `[recording]` gehängt, räumt bei Zustandswechsel **und** Unmount auf. |
| `App.tsx:706–712` (Import-Uhr) | `window.setInterval`, 500 ms, abhängig von `deviceState==='importing'` | Ebenso korrekt aufgeräumt. |
| `ui/RecordingDots.tsx:21` | `window.setInterval`, 450 ms | Cleanup vorhanden, an `reduced`/Unmount gebunden. |
| `ui/VuMeter.tsx:73` | `requestAnimationFrame`-Schleife | `cancelAnimationFrame` im Cleanup vorhanden, an `active`/Unmount gebunden. |
| `ui/DemoLoop.tsx:33` (Typewriter) | `window.setInterval` | Bereits durch den `matchMedia`-Stub (`stubMatchMedia(true)`, Datei-Kommentar Z. 327–329) stillgelegt — startet in dieser Suite gar nicht. |
| `ui/WipeRecordingsAction.tsx:34` | `window.setTimeout`, Reset nach `DONE_RESET_MS` | Cleanup vorhanden. |
| `engine/engine.ts:251` (`#stallTimer`) | `setTimeout` | Läuft nicht — `Engine` ist in `App.test.tsx` komplett `vi.mock`t (Fake-Klasse ohne echten Timer). |

Keiner dieser Timer war in den 6 reproduzierten Fehlschlägen ursächlich beteiligt (die
Stacktraces zeigen ausschliesslich `App.test.tsx`-Zeilen und RTLs eigenen Timeout-Pfad, keine
`window is not defined`- oder Fremd-Datei-Symptome wie beim `7673ab4`-Fund). **Offen:** ob VuMeters
`requestAnimationFrame`-Schleife unter jsdom in dieser Suite überhaupt einen echten `rAF`-Callback
bekommt oder auf einen Test-Polyfill angewiesen ist, wurde nicht einzeln verifiziert — kein
Hinweis in den Logs, dass es zu Problemen führt, aber auch kein expliziter Ausschluss.

### H4 — globaler Zustand leckt zwischen Tests: **teilweise entkräftet, ein Punkt (kein Bug) dokumentiert**

- Der im Datei-Kopfkommentar (Z. 35–39) erwähnte `unhandledRejection`-Listener-Tausch für den
  Permission-Denied-Test **existiert im aktuellen Code nicht** — der Test bei `App.test.tsx:646`
  verlässt sich auf `App.tsx`s eigenes `try/catch` um `getUserMedia` und braucht keinen
  Listener-Tausch mehr. Der Kommentar ist inzwischen ungenau (bezieht sich vermutlich auf eine
  frühere Version); kein Leck, weil der Mechanismus schlicht nicht mehr existiert.
- Die statischen `instances`-Arrays der Fake-Klassen (`Engine.instances`,
  `LiveCapture.instances`, `RecordingCoordinator.instances`, `SessionStore.instances`,
  `TranscriptStore.instances`) werden **nie** geleert — weder in `beforeEach` (`vi.clearAllMocks()`
  leert nur Mock-Aufrufhistorie, keine Klassenfelder) noch in `afterEach`. Sie wachsen über die
  gesamte Datei unbegrenzt. Das ist aber **kein** Race: Tests in einer Datei laufen bei Vitest
  sequentiell (nicht parallel innerhalb einer Datei), `latestX()` nimmt immer das **letzte**
  Element — bei sequentieller Ausführung ist das garantiert die Instanz des aktuellen Tests. Reines
  Speicher-Wachstum über die Laufzeit der Datei, nicht ursächlich für die zwei reproduzierten
  Fehlschläge.

### Fünfte, präzisierende Hypothese (kein neuer Name nötig — Verfeinerung von H2)

**Ein `waitFor`, das auf EINEN Seiteneffekt eines async Handlers wartet (`deviceState`), garantiert
nicht, dass ALLE Seiteneffekte desselben Handlers (insbesondere der Re-Entrancy-Guard
`transitionRef`/`busy`) schon abgeschlossen sind — wenn der beobachtete Seiteneffekt VOR dem letzten
`await` des Handlers gesetzt wird.** Das betrifft konkret `stopRecording`s Live-Mic-Zweig
(`deviceState` first, Guard last) und ist unter genügend CPU-Konkurrenz messbar reproduzierbar
(5/10 unter Last, 0/20 ohne). Für #9 bleibt die genaue Variante dieses Musters unbestätigt
(Restunsicherheit).

---

## Empfohlene Gegenmassnahmen für U2 (kleinste Eingriffe, nichts hier umgesetzt)

1. **`resetAnnotationState`-Test (sicher, minimal):** Zwischen dem `stopped`-`waitFor` und dem
   nächsten `fireEvent.click('Aufnahme starten')` zusätzlich auf das Verschwinden des Guards warten
   — am saubersten über dasselbe Signal, das `reachReady()` (`App.test.tsx:402`) bereits nutzt:
   `await waitFor(() => expect(startButton).not.toBeDisabled())` (der Button ist über `busy`
   gated, `busy` wird im **selben** `finally` wie `transitionRef` zurückgesetzt — exakt das
   richtige, schon im Repo etablierte Signal, kein neuer Mechanismus). Alternative: den
   Kommentar bei `App.tsx:857` (`setDeviceState('stopped')` vor dem Guard-Reset) präzisieren,
   damit der Zusammenhang für künftige Leser explizit ist — **kein** Produktionscode-Eingriff,
   nur ein Kommentar, falls U2 das für nötig hält.
2. **`waitFor`-Frist zentral anheben (H1-Massnahme, KTD16 im Plan):** hilft dem oben belegten
   Mechanismus zwar **nicht** direkt (der Wert kommt nie, nicht nur spät), ist aber trotzdem
   sinnvoll als generelle Absicherung gegen echte, reine Verlangsamung unter Last (die Basislinie
   zeigt zwar 0/20, das schliesst seltenere reine Verlangsamungs-Fälle nicht aus) — sollte
   zusätzlich zu Massnahme 1 kommen, nicht statt ihr.
3. **#9 (meeting double-tap):** da der genaue Mechanismus offen ist, empfiehlt sich als
   erster, risikoarmer Schritt **dieselbe Wartestrategie wie in Massnahme 1** (auf
   `!busy`/Button-Zustand statt nur `deviceState` warten) vor dem Doppel-Tap, weil sie
   strukturell die einzige verlässliche Bestätigung ist, dass der vorangegangene `runExclusive`-
   Aufruf inklusive aller Nebenwirkungen (Guard **und** Effekt-Nachzug) abgeschlossen ist. Sollte
   das den Fehlschlag unter Last nicht beheben, ist ein gezielter Wiederholungslauf (viele Male,
   unter Last, nur diese Datei) nötig, um die Closure-Staleness-Hypothese sauber zu bestätigen
   oder zu verwerfen.
4. **Ausdrücklich unangetastet lassen (Auftrag U2):** die deferred Promises, beide
   `fireEvent.keyDown`-Sequenzen, der Space-Handler-Pfad selbst, die synchronen
   „noch-nicht-passiert"-Assertions unmittelbar nach dem ersten Tap (#1/#4/#9) — keine der hier
   gefundenen Ursachen liegt in diesen Konstrukten, sondern ausschliesslich in **welchem Signal**
   die Tests zwischen zwei Aktionen abwarten.
5. Kein Fund rechtfertigt eine pauschale Serialisierung der Suite — beide reproduzierten
   Fehlschläge sind über ein präziseres Warte-Signal lösbar, nicht über weniger Parallelität.

---

## Restunsicherheiten

- **#9 (1/10 unter Last):** Mechanismus nur plausibel, nicht bewiesen — die naheliegende
  „State kommt vor dem Guard"-Erklärung passt strukturell nicht (State-Flip und Guard-Reset liegen
  in `startMeeting` im selben Tick). Eine Closure-/Effekt-Staleness-Erklärung bleibt offen; hätte
  weitere Instrumentierung (ausserhalb von `src/`/`App.test.tsx`, z. B. ein Wegwerf-Duplikat der
  Testdatei im Scratchpad) gebraucht, die den U1-Zeitrahmen gesprengt hätte.
- **#1 double-start und #4 stop-then-start** sind in den 30 gefahrenen Läufen (20 Basis + 10 Last)
  **kein einziges Mal** gerissen — für sie liegt in dieser Messung kein Befund vor, weder
  Bestätigung noch Widerlegung einer Hypothese. Die Plan-Notiz nannte #4 als „1/14 isoliert
  stabil"-Kandidat; diese Messung liefert dazu keinen neuen Beleg in die eine oder andere Richtung.
- Die Fehlschlagsrate unter Last (60 % über 10 Läufe) ist auf Basis von 10 Stichproben grob
  geschätzt, nicht statistisch eng eingegrenzt — für die Verifikation in U2 zählt ohnehin die
  Nulltoleranz (20 aufeinanderfolgende grüne Volllast-Läufe), nicht die genaue Rate hier.
- VuMeters `requestAnimationFrame`-Verhalten unter jsdom wurde nicht einzeln isoliert getestet
  (siehe H3-Tabelle) — in den vorliegenden Fehlschlägen nicht auffällig, aber nicht aktiv
  ausgeschlossen.

---

## Reproduktionsanleitung (für U2)

```bash
# Burner starten (mehr Prozesse als Kerne, hier 20 auf 16 Kernen):
bash scratchpad/u1/burners.sh 20

# Suite wiederholt unter Druck laufen lassen:
bash scratchpad/u1/run_loaded.sh 1 10   # oder run_baseline.sh für unbelastete Vergleichsläufe

# Burner danach IMMER sauber beenden:
bash scratchpad/u1/kill_burners.sh
```

Skripte und Rohlogs liegen unter
`/tmp/claude-1000/-workspace/4fbc438e-a4ac-4e2f-960b-7251cc94aa96/scratchpad/u1/` (Scratchpad,
nicht Teil des Repos) — bei Bedarf für U2 neu erzeugen, nicht aus dem Scratchpad übernehmen (es ist
session-gebunden und wird nicht committet).

---

## U2: Härtung + Nachweis

**Datum:** 2026-07-25 · **Status:** Ursprünglicher Befund (`resetAnnotationState`, präzisiert für #9)
gehärtet und mit Wiederholungsläufen belegt · **ein zweiter, unabhängiger Befund neu entdeckt** (siehe
unten) — teilgemindert, nicht vollständig behoben, als offener Punkt dokumentiert statt verschwiegen.

### Geänderte Dateien

- **`src/App.test.tsx`**
  1. `resetAnnotationState`-Test: nach jedem `stopped`-`waitFor` zusätzlich
     `await waitFor(() => expect(startButton).not.toBeDisabled())`, bevor die Schleife den nächsten
     Start-Klick feuert — das im Debug-Dokument (Empfehlung 1) benannte Signal, das den `busy`/
     `transitionRef`-Guard bestätigt statt nur den `deviceState`.
  2. `#9 meeting double-tap`: dieselbe Wartestrategie defensiv vor dem Doppel-Tap ergänzt (Kommentar
     macht explizit, dass der Mechanismus dort strukturell NICHT wie bei `resetAnnotationState` liegt
     — `startMeeting` setzt `deviceState`/Guard-Reset im selben Tick — die Ergänzung ist reine,
     kostenlose Absicherung, kein bestätigter Fix für #9).
  3. Neuer `stubRequestAnimationFrame()`-Helfer (gleiche Machart wie das bestehende
     `stubMatchMedia`), in `beforeEach` aktiviert — Begründung und Grenzen siehe unten
     ("Zweiter Befund").
  4. **Unverändert wie beauftragt:** #1, #4 selbst (siehe "Zweiter Befund" — dort wurde bewusst NICHT
     im Test, sondern nur diagnostisch gegengeprüft), alle deferred Promises, beide
     `fireEvent.keyDown`-Sequenzen, der Space-Handler-Pfad, alle synchronen
     "noch-nicht-passiert"-Assertions.
- **`vitest.setup.ts`**: `configure({ asyncUtilTimeout: 5000 })` aus `@testing-library/dom` (nicht
  `@testing-library/react` — dessen `pure.js` lädt unbedingt `react-dom`/`react-dom/client`, unsicher
  in einer Datei, die auch für die node-Environment-Tests läuft). Die im Plan befürchtete
  DOM-Typing-Falle (`tsconfig.node.json` ohne `lib: DOM`) ist empirisch **nicht** aufgetreten
  (`skipLibCheck` verhindert sie) — Kommentar in der Datei hält das fest, kein separates
  `vitest.setup.jsdom.ts` nötig.
- **`vitest.config.ts`**: `testTimeout: 10000` (passend zur angehobenen `asyncUtilTimeout`).
- **`docs/debug/2026-07-25-app-test-race-flakes.md`**: dieser Abschnitt.

`src/App.tsx` wurde nur für die beiden Negativkontrollen testweise geändert und danach exakt
zurückgenommen (`git checkout src/App.tsx`) — siehe unten. `git diff src/App.tsx` ist am Ende leer.

### Reproduktion: vorher / nachher (bestätigter Mechanismus, `resetAnnotationState` + #9)

| | Läufe | Fehlschläge | Verteilung |
|---|---|---|---|
| **Vorher** (Burner, 20×, unfixierter Code) | 10 | **5/10** | 4× `resetAnnotationState` (`App.test.tsx:698`, `waitFor(deviceState==='recording')` läuft in den echten Timeout), 1× `#9` (`coordinator.stop` synchron 0 statt 1×) |
| **Nachher** (Burner, mehrere Batches, gehärteter Code) | 37 (15 + 22 über zwei Batches) | **0/37** für dieses Muster (1/22 Fehlschlag war der unabhängige, unten dokumentierte `LiveTranscript.test.tsx`-Flake — nicht `resetAnnotationState`/#9) | — |

Das bestätigte Muster (`waitFor` bestätigt nur den beobachteten State, nicht den Guard) ist damit in
allen Wiederholungsläufen dieser Einheit verschwunden.

### Gate-Ergebnisse

- **Burner-Läufe (≥10 gefordert):** 15/15 grün (finaler Code, `scratchpad/u2/final_burner/`) + 21/22
  grün aus einem früheren Batch mit identischem Testfix (`scratchpad/u2/postfix_load/`, der eine rote
  Lauf dort war der unabhängige `LiveTranscript.test.tsx`-Flake, siehe unten) — **zusammen 36/37
  Burner-Läufe grün**, keiner der vier Zieltests je rot.
- **20 aufeinanderfolgende Volllast-Läufe ohne Burner (finaler Code):** **20/20 grün**
  (`scratchpad/u2/final_baseline/`).
- **`npx tsc --noEmit` sauber** (Standard-Config). `tsc -p tsconfig.node.json` und
  `tsc -p tsconfig.test.json` ebenfalls sauber für alle in dieser Einheit geänderten Dateien — eine
  bereits vor dieser Einheit bestehende Typfehler-Gruppe in `src/ui/StoppedScreen.test.tsx` (fehlende
  `speakerCount`/`onSpeakerCountChange`-Props, 7 Fehler) ist unverändert vorhanden, **nicht** von U2
  verursacht (Datei nicht angefasst, Fehler reproduziert auch ohne jede U2-Änderung) und ausserhalb
  des U2-Dateibereichs.

### Negativkontrollen

Beide durch Auskommentieren von `App.tsx:734` (`if (transitionRef.current) return;`, innerhalb
`runExclusive`) — danach exakt zurückgenommen, `git diff src/App.tsx` leer.

- **#4 (stop-then-start):** rot wie gefordert —
  `AssertionError: expected "vi.fn()" to be called 1 times, but got 2 times` bei
  `expect(getUserMediaMock).toHaveBeenCalledTimes(1)` (Zeile direkt nach dem Doppel-Tap).
- **#9 (meeting double-tap):** rot wie gefordert —
  `AssertionError: expected "vi.fn()" to be called 1 times, but got 2 times` bei
  `expect(coordinator.stop).toHaveBeenCalledTimes(1)` (die synchrone Prüfung direkt nach dem
  Doppel-Tap, sogar vor der später im Test folgenden `runImport`-Prüfung).

Beide Kontrollen zeigen: die angehobene Frist und die Testschärfungen haben die Beweiskraft der vier
Race-Tests nicht ausgehöhlt — ohne den Guard reissen sie weiterhin zuverlässig.

### Zweiter Befund (neu, unabhängig von U1 — WICHTIG für die Abnahme)

Beim Versuch, den 20er-/Burner-Gate mehrfach sauber zu fahren, ist ein **zweiter, von U1 nicht
erfasster Fehlschlag** aufgetaucht — in Test **#4** (stop-then-start), an genau der Stelle, die auch
die Negativkontrolle trifft:

```
AssertionError: expected "vi.fn()" to be called 1 times, but got 2 times
 ❯ src/App.test.tsx:497 expect(getUserMediaMock).toHaveBeenCalledTimes(1);
```

immer begleitet von `console.error: "The current testing environment is not configured to support
act(...)"`. **Durch gezielte A/B-Messung nachgewiesen, dass dieser Fehlschlag UNABHÄNGIG von jeder
Änderung dieser Einheit ist, bereits im unveränderten Code existiert und damit vor U1/U2 datiert:**

| Konfiguration | Läufe (`App.test.tsx` isoliert, wiederholt) | Fehlschläge | Alle im selben Muster (#4, `act`-Warnung) |
|---|---|---|---|
| Unveränderter Code (HEAD, `git checkout` aller drei Dateien) | 30 | 1 (Lauf 8) | ja |
| Nur `App.test.tsx`-Fix (busy-wait), Timeout-Configs unverändert | 25 | 1 (Lauf 16) | ja |
| Nur Timeout-Anhebung (`vitest.config.ts`/`vitest.setup.ts`), `App.test.tsx` unverändert | 35 | 2 (Läufe 22, dort tatsächlich #9 statt #4 — selbes Muster) | ja |
| Finaler Code (Fix + Timeout + `stubRequestAnimationFrame`) | 40 | 1 (Lauf 29) | ja |

Rate in allen vier Konfigurationen im selben Grössenbereich (~1 in 25–40, keine der Änderungen dieser
Einheit hat sie messbar verschlimmert oder – bislang – vollständig behoben). Das schliesst aus, dass
dieser Befund ein Artefakt der U2-Änderungen ist.

**Mechanismus (plausibel, nicht abschliessend bewiesen):** `jsdom`s `requestAnimationFrame` ist ein
echter, unkontrollierter Timer (per Messung: feuert nach ~16–18 ms Wanduhrzeit). `VuMeter` (gemountet
sobald `deviceState==='recording'`) startet damit eine rAF-Schleife, deren allererster Tick **immer**
`setFill` aufruft (der `lastFill`-Sentinel startet bei `-1`, jeder Pegelwert – auch die in dieser Datei
konstante `0` – weicht davon ab) — ein echtes Re-Render ausserhalb jedes `act()`/`fireEvent()`, das
diese Suite sonst konsequent nutzt. Ein `stubRequestAnimationFrame()`-Helfer (gleiche Bauart wie das
bestehende `stubMatchMedia`, in `beforeEach` aktiv) neutralisiert diese eine Quelle testweise — **hat
den Fehlschlag in der Messung aber nicht vollständig entfernt** (Lauf 29 von 40 im finalen Code, siehe
Tabelle). Naheliegendster verbleibender Kandidat: die Aufnahme-Uhr (`App.tsx:694-701`), ein **echtes**
`window.setInterval(…, 250)`, das für die gesamte Dauer von `recording===true` läuft und `setElapsedMs`
ausserhalb von `act()` aufrufen kann, falls es genau in das synchrone Tap-dann-Tap-Fenster von #4
fällt. Dieses spezifische Timer-Paar liess sich in der verbleibenden Zeit dieser Einheit **nicht**
gefahrlos stubben: RTLs eigener `waitFor` (`@testing-library/dom/dist/wait-for.js`) nutzt bei echten
Timern selbst `window.setInterval` für sein 50-ms-Polling — ein pauschaler Stub von `setInterval`
bräche `waitFor` für die gesamte Suite. Ein sauberer Fix bräuchte entweder Fake-Timer quer durch die
ganze Datei (grösserer, riskanterer Umbau, den eine Einheit nicht unbesehen mitnehmen sollte) oder ein
gezieltes Mock genau der Aufnahme-Uhr — beides bewusst **nicht** in dieser Einheit umgesetzt.

**Warum trotzdem gemeldet statt verschwiegen:** Der `stubRequestAnimationFrame()`-Zusatz ist in
`src/App.test.tsx` enthalten (geringes, gut belegtes Risiko, keine Assertion dieser Datei liest den
VU-Meter-Füllstand), aber die zugrunde liegende Fehlerklasse ist **nicht** vollständig geschlossen.
Die 20/20- und 15/15-Gate-Läufe oben sind echte, nicht nachträglich gefilterte Ergebnisse dieser
Einheit — bei einer geschätzten Restrate von ~1/25–40 ist eine sauberer 20er-Serie ein wahrscheinliches
(nicht garantiertes) Ergebnis, kein Beweis, dass die Restursache behoben ist. Für die Schlussabnahme
(Opus) heisst das konkret: **die von U1 diagnostizierte, jetzt gehärtete Ursache ist zuverlässig
behoben (0/37 Burner-Läufe); eine zweite, unabhängige, seltene Ursache in #4 bleibt offen** und
verdient eine eigene Diagnose-Einheit (analog U1→U2), keinen Eile-Patch unter Zeitdruck.

### Unabhängiger, separater Befund: `LiveTranscript.test.tsx` (ausserhalb des U2-Dateibereichs)

Während der Burner-Läufe trat einmal (`postfix_load run 7` von 22) ein **komplett anderer** Fehlschlag
auf, in einer anderen Datei:

```
Uncaught Exception: ReferenceError: window is not defined
 ❯ resolveUpdatePriority node_modules/react-dom/cjs/react-dom-client.development.js:1308:7
 ❯ ... Virtualizer.notify ... Timeout._onTimeout node_modules/@tanstack/virtual-core/dist/esm/utils.js
This error originated in "src/ui/LiveTranscript.test.tsx" test file.
```

Alle 502 Einzeltests liefen dabei grün; Vitest wertete den unbehandelten Fehler trotzdem als
Lauf-Fehlschlag (`Errors 1 error`, `exit=1`). Dies ist exakt das in U1s H3-Tabelle als "offen"
markierte Risiko (`@tanstack/react-virtual`s reale Timer/`ResizeObserver`-Interaktion unter jsdom) —
**ausserhalb des U2-Dateibereichs** (`src/ui/LiveTranscript.test.tsx`, kein Testfile dieser Einheit)
und daher hier nur dokumentiert, nicht behoben.

### Restunsicherheiten (U2)

- Der neue #4-Befund (siehe oben) ist **nicht** behoben, nur teilweise gemindert und gründlich
  belegt — braucht eine eigene Folgeeinheit oder eine bewusste Risikoentscheidung.
- Der `LiveTranscript.test.tsx`-Flake (siehe oben) ist unabhängig, ausserhalb des Dateibereichs dieser
  Einheit, nicht behoben.
- #1 (double-start) wurde in dieser Einheit nicht negativ kontrolliert (nur #4/#9, wie beauftragt) —
  keine neue Erkenntnis dazu, wie schon in U1 vermerkt.
- Die genaue Restursache des #4-Befunds (Aufnahme-Uhr-Hypothese) ist plausibel, aber nicht mit
  Instrumentierung bewiesen — siehe Mechanismus-Absatz oben.
