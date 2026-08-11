# Concepts

Shared domain vocabulary for this project — entities, named processes, and status concepts with
project-specific meaning. Seeded with core domain vocabulary, then accretes as ce-compound and
ce-compound-refresh process learnings; direct edits are fine. Glossary only, not a spec or
catch-all.

## Relationships

Eine Aufnahme kommt in einer von drei Formen herein und wird von genau einem Lauf verarbeitet.
Der Lauf zerlegt sie in Bereiche und fährt sie in einer einzigen Schleife durch; jeder Bereich
speist Transkription und Diarisierung gleichzeitig. Aus der Transkription fallen Segmente, aus
der Diarisierung fällt am Ende eine Sprecher-Timeline. Fehlschläge werden an der kleinsten
zuständigen Stelle eingefangen: ein Bereich wird zur Lücke, eine gescheiterte Diarisierung
kostet nur die Sprecher.

## Aufnahme

### Aufnahme
Das Audiomaterial einer Sitzung, von der ersten bis zur letzten Sekunde, unabhängig davon, wie
es ins Gerät kam. Die Aufnahme ist die Einheit, der alle Ausgabedateien gehören — Transkript,
Untertitel und Sprecher-Export einer neuen Aufnahme ersetzen die der vorherigen, sie ergänzen
sie nicht.

Eine Aufnahme kommt in genau einer von drei Formen herein: Import, Eigene Aufnahme, Meeting.
Diese drei werden getrennt geprüft und getrennt gedacht — sie unterscheiden sich darin, woher
die Bytes kommen und wie oft die Sprechererkennung läuft.

### Import
Eine fertige Mediendatei, die von aussen gewählt wird. Sie liegt komprimiert auf der Platte und
wird bereichsweise gelesen; es entsteht kein Zwischenformat.

### Eigene Aufnahme
Eine Aufnahme, die das Gerät selbst über sein Mikrofon erzeugt. Sie wird beim Aufzeichnen
geschrieben und nach dem Stopp aus der geschriebenen Datei zurückgelesen, statt im Speicher
gehalten zu werden — dieselbe Nachbearbeitung wie ein Import.

### Meeting
Eine Aufnahme, die live mitläuft und schon während des Laufens transkribiert wird. Sie ist die
einzige Form, bei der die Sprechererkennung einen zweiten Durchgang über die fertige Aufnahme
fahren kann, nachdem der erste live gelaufen ist.

## Der Lauf

### Lauf
Eine Verarbeitung genau einer Aufnahme von Anfang bis Ende. Ein Lauf besitzt seine Ausgabedateien
und seine Sprecher-Timeline; nichts aus einem früheren Lauf darf in einen späteren durchsickern.

Zu jedem Zeitpunkt ist höchstens ein Lauf gültig. Weil die Sprechererkennung über Läufe hinweg
weiterlebt und Zwischenstände sammelt, führt jeder Lauf ein Merkmal mit sich, das er bei jedem
Schritt vorweist; ein Schritt aus einem überholten Lauf wird laut abgewiesen statt stillschweigend
in den aktuellen eingerechnet. Zwei verschränkte Läufe, die sich vermischen, würden sonst beide
eine Sprecherzahl aus zwei Aufnahmen melden, ohne dass irgendwo etwas fehlschlägt.

### Bereich
Eine zusammenhängende Zeitscheibe einer Aufnahme und die Einheit, in der dekodiert wird. Der
Bereich existiert, damit die Spitzenlast an seiner Länge hängt statt an der Länge der Aufnahme —
eine vierstündige Aufnahme kostet nicht mehr Speicher als eine einstündige.

Bereichsgrenzen liegen auf dem Raster, in dem das Segmentierungsmodell ohnehin intern fenstert;
eine Grenze daneben erzeugte an jeder Naht ein angebrochenes, aufgefülltes Fenster.

### Naht
Die Stelle, an der zwei aufeinanderfolgende Bereiche aneinanderstossen. Die Naht ist der Ort, an
dem ein Satz doppelt erscheinen oder abbrechen kann, und wird deshalb gesondert behandelt: ein
Segment, das genau über die Naht reicht, wird zurückgehalten, bis feststeht, ob der nächste
Bereich es vollständig liefert.

### Lücke
Ein Bereich, der nicht gelesen werden konnte, festgehalten als sichtbare Markierung im Ergebnis.
Eine Lücke ist ausdrücklich kein Abbruch: der Lauf geht weiter, und die Markierung wandert durch
denselben Weg wie ein gewöhnliches Segment bis in Transkript und Untertitel — nicht nur in eine
wegklickbare Statuszeile.

## Was ein Lauf erzeugt

### Segment
Ein Stück erkannter Sprache mit Anfangs- und Endzeitpunkt, gemessen an der ganzen Aufnahme, nicht
am Bereich, aus dem es stammt. Segmente sind die gemeinsame Währung von Transkript, Untertiteln
und Sprecherzuordnung.

### Diarisierung
Die Zuordnung, wer wann spricht — getrennt von der Frage, was gesagt wurde. Sie läuft in zwei
Stufen: pro Bereich wird segmentiert und eingebettet, und erst nach dem letzten Bereich wird
einmal über die ganze Aufnahme gruppiert, weil sich Sprecherzahl und Sprechanteile nur am
Gesamtbild entscheiden lassen.

Die Diarisierung ist Anreicherung, nicht Grundlage: scheitert sie, kostet das die Sprecher und
nicht das Transkript. Ohne Transkription gäbe es dagegen überhaupt keine Ausgabe.

### Sprecher-Timeline
Das Ergebnis der Diarisierung: über die ganze Aufnahme hinweg, welcher Sprecher wann redet.
Sie entsteht in einem Zug am Ende eines Laufs und kann fehlen, während das Transkript vollständig
vorliegt.

## Versprechen

### Offline-Versprechen
Die Zusage, dass die App nach dem ersten Laden ohne Netz vollständig arbeitet — Transkription
*und* Sprechererkennung. Das Versprechen ist technisch durchgesetzt und nicht bloss behauptet:
der Bau prüft das erzeugte Artefakt darauf, dass keine Abhängigkeit eine Netzwerkschnittstelle
mitbringt, und jedes Modell muss über die Zwischenspeicher-Schicht geladen werden. Ein Modell,
das direkt über eine URL geladen wird, umgeht diese Schicht und bricht das Versprechen, ohne
dass im Betrieb etwas auffällt.

## Flagged ambiguities

- „Lauf", „Durchgang" und „Pass" wurden austauschbar verwendet. Vereinbart ist **Lauf** für die
  ganze Verarbeitung einer Aufnahme; „Durchgang" bleibt nur für den zweiten Sprecher-Durchgang
  eines Meetings, der innerhalb desselben Laufs stattfindet.
- „Bereich" und „Range" bezeichnen dasselbe. Vereinbart ist **Bereich** in Prosa; `range` bleibt
  im Code.
- „Aufnahme" meinte zeitweise sowohl das Audiomaterial als auch den Akt des Aufzeichnens. Als
  Begriff bezeichnet sie das Material; der Akt ist die **Eigene Aufnahme** als Eingangsform.
