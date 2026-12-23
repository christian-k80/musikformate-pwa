# P.O.S. Music Formats (PWA)

Öffentlicher Code, **verschlüsselte** Daten. Alle internen Inhalte (Formate, Profile, Preise, Kalkulationsregeln)
stehen nur in `data.enc.json` (AES-256-GCM, Schlüssel per PBKDF2-SHA256 mit 1.000.000 Iterationen aus dem Passwort).
Entschlüsselt wird erst im Browser nach Passworteingabe; Klartext liegt nur im Arbeitsspeicher.

## Erstveröffentlichung
1. Neues GitHub-Repository anlegen (für kostenlose Pages muss es öffentlich sein).
2. Inhalt dieses Ordners hineinkopieren und pushen. **Nie** eine `data.json`, MP3-, Excel- oder CSV-Datei einchecken
   (`.gitignore` und der Workflow `guard.yml` verhindern bzw. melden das).
3. Settings → Pages → Source: "Deploy from a branch" → `main` / `(root)`. "Enforce HTTPS" angehakt lassen.
4. Seite öffnen (`https://<user>.github.io/<repo>/`) und mit dem Passwort entsperren.

## Daten aktualisieren
1. Klartext-Daten liegen im privaten Paket (`data/data.json`, nie ins Repo). Neu erzeugen: siehe `README-PRIVAT.md`.
2. Verschlüsseln: `node tools/encrypt.mjs data/data.json data.enc.json`  (Passwort wird verdeckt abgefragt, min. 16 Zeichen)
3. In `sw.js` die Zahl bei `CACHE = 'posmf-gh-v1'` erhöhen, dann `data.enc.json` + `sw.js` pushen.
4. Neues Passwort? Mit `--new-salt` verschlüsseln. Alle Geräte müssen danach einmal neu entsperren.

## Sicherheitshinweise
- Die Sicherheit hängt am Passwort: Die Datei `data.enc.json` ist öffentlich und kann offline durchprobiert werden.
  Deshalb ein langes, zufälliges Passwort (>= 20 Zeichen) aus dem Passwortmanager verwenden, nirgends weitergeben.
- Wer das Passwort kennt, kann die Daten lesen. Bei Mitarbeiterwechsel: neues Passwort + `--new-salt`.
  Bereits kopierte alte Versionen der Datei bleiben mit dem alten Passwort lesbar (Git-Verlauf ist öffentlich).
- "Remember on this device" speichert einen nicht auslesbaren Schlüssel im Browser. Nur auf eigenen Geräten nutzen; "Lock" löscht ihn.
- Sampler-MP3s gehören nicht ins Repo. Einen Ort dafür trägt man später in den Daten als `meta.sampleBase` ein.
- GitHub-Konto mit 2-Faktor-Anmeldung absichern; Branch `main` schützen (Settings → Branches).
- GitHub Pages kann keine eigenen HTTP-Header setzen (kein `frame-ancestors`/HSTS-Preload); eine Content-Security-Policy ist per Meta-Tag aktiv.

## Audio-Samples (Netzlaufwerk)

Die MP3s liegen **nicht** im Repository. Im Tab "Formats" wählst du einmal den Ordner mit den MP3s aus ("Choose sample folder", Chrome/Edge am Desktop). Die App merkt sich die Auswahl auf dem Gerät und spielt `<Formatname>.mp3` direkt von dort ab (Groß-/Kleinschreibung egal). Die Dateien werden nicht hochgeladen.

## Titel-Metadaten (Import)

Im Tab **Formative Period** werden unter „Track metadata (CSV)“ die Format-Exporte importiert (eine Datei pro Format, mehrere Dateien
lassen sich gleichzeitig wählen). Erwartetes Layout der Exporte: ohne Kopfzeile, Semikolon-getrennt, eine Zeile pro Titel:
`Format; Category; Title; Artist; Release; Genres; Moods; Key; Energy; Gender` und optional als letzte Spalte `Language` (D/E/F/I/S = German/English/French/Italian/Spanish).

- Genres, Moods, Key, Energy und Gender stehen im Export als Codes und werden beim Import entschlüsselt (Tabellen siehe `app_metadata.txt`;
  Groß-/Kleinschreibung zählt: Genre `f` = Funk, `F` = Folk). Energy 1–9, `0` = Maximum (zählt als 10). Gender: `F`/`D` (Duet) zählen als Female, `M` als Male.
- Der Formatname muss mit dem Formatnamen der App übereinstimmen (Groß-/Kleinschreibung und Sonderzeichen egal). Wird ein Format erneut importiert,
  ersetzt es seine alten Titel; andere Formate bleiben erhalten.
- Alternativ funktionieren auch Dateien mit Kopfzeile und Klartext-Werten (Spaltennamen englisch oder deutsch; Genres/Moods mit `|` trennen);
  siehe „Download template“.
- Titel gesamt und Titel pro Kategorie werden aus den Zeilen gezählt und im Detail-Dialog des Formats angezeigt. Der Zeitraum einer Kategorie
  (z. B. `P 2001–2011`) ergibt sich aus dem ältesten und jüngsten Release-Jahr der Titel dieser Kategorie im Export.
- Die Daten werden **nur im Browser dieses Geräts** (IndexedDB) gespeichert – nie hochgeladen, nie im Repository.
  „Remove metadata“ löscht sie wieder.
- Formatvorschläge: Sind Genres/Moods ausgewählt, wird ein Format nur vorgeschlagen, wenn es Titel aus dem Zielzeitraum
  der gewählten Phase gibt, die zu den Genres **und** Moods passen (innerhalb einer Gruppe genügt ein Treffer).

## Eigene Broadcast Clocks

Jedes Format hat im Aufklapp-Bereich den Link „Broadcast Clock“. Hat ein Format keine Standard-Clock, lässt sich dort eine anlegen:
Titelanzahl für Clock 1 und Clock 2 festlegen (1–60), danach je Position die Kategorie per Drop-Down wählen (Auswahl = alle Kategorien der
Standard-Clocks). Die Clock wird nur im Browser dieses Geräts gespeichert (`localStorage`), kann gelöscht werden und fließt – sobald
mindestens eine Position gewählt ist – in die Formatvorschläge ein.

Clock-Exporte aus MusicMaster (XML) lassen sich über „Import clock file“ einlesen, eine Datei pro Clock, beliebig viele. Die Datei heißt
`Format-Name_Clock-Name_Clock-Nummer` (z. B. `AC - Main HQ DP_Clock_1.txt`); die Clock übernimmt diesen Namen, die Zahl am Ende ist die Clock-Nummer
(derselbe Nummer-Import ersetzt die alte Clock). Jedes Element der Datei wird eine Position, in der Reihenfolge der Datei; die Kategorie-Bezeichnung
ist der Text zwischen `<element …>` und `<properties>`. Die Drop-Downs enthalten nur die Kategorien aus den importierten Dateien (in Dateireihenfolge).
Bei mehr als zwei Clocks stehen die Karten zu zweit nebeneinander, weitere darunter; die Fensterbreite bleibt gleich.

## Sync-Ordner (Format-Exporte und Clocks)

Auf der Formats-Seite wählt „Choose sync folder“ einmalig den Ordner, in dem die Format-Exporte und Clock-Exporte liegen (Chrome/Edge am Computer,
auch Netzlaufwerke; der Ordner wird nur gelesen). „Sync now“ liest neue und geänderte Dateien (Name, Größe, Änderungsdatum) und aktualisiert die Daten;
„Re-read all files“ liest alles neu. Beim Start synchronisiert die App automatisch, sofern der Browser den Zugriff auf den Ordner noch erlaubt.

- XML-Dateien mit `<mmClock>` sind Clocks. Zwei Namensformen: `Clocks_<Format>.txt` (alle Clocks des Formats in einer Datei; Groß-/Kleinschreibung, Bindestriche und Leerzeichen im Formatnamen sind egal, also `Clocks_AC Main France` = „AC - Main France“) und `Format-Name_Clock-Name_Clock-Nummer.txt` (eine Clock je Datei).
  Die Clocks heißen `<Format>_<Clock-Name aus der Datei>` bzw. wie die Datei. Bei Formaten mit Standard-Clock (aus der Excel) ersetzen die Dateien die Positionen, Rotation und Diagramme;
  Xmas-Varianten und Beschreibungen der Standard-Clock bleiben. „Back to the original clock“ im Clock-Fenster stellt die Excel-Clock wieder her, bis sich eine Datei ändert.
- Alle anderen `.txt`/`.csv`-Dateien werden als Format-Export gelesen (Format steht im Export). Mehrere Dateien desselben Formats: die jüngste gewinnt.
- Ändert sich eine Datei, ersetzt sie die zugehörigen Daten (Clock-Nummer bzw. Format). Manuelle Änderungen an einer Clock gehen dabei verloren, unveränderte Dateien lassen sie unberührt.
- Nach jedem manuellen „Sync now“ erscheint die Meldung „Missing broadcast clocks“: Formate, für die keine Clock-Datei im Ordner liegt. Beim automatischen Sync beim Start nennt nur die Statuszeile die Anzahl.
- Nach einem Sync zeigt die App nur noch Broadcast Clocks, für die eine Clock-Datei im Ordner liegt. Alle anderen Clocks (auch die aus der Excel und selbst angelegte) werden entfernt; verschwindet eine Clock-Datei, verschwindet beim nächsten Sync auch ihre Clock. Format-Exporte bleiben dagegen erhalten, wenn die Datei verschwindet.
- Export-Dateien, die aus dem Ordner verschwinden, löschen keine Daten. Alles bleibt nur im Browser dieses Geräts.
