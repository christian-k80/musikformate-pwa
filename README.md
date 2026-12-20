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

## Titel-Metadaten (CSV-Import)

Im Tab **Formative Period** kann unter „Track metadata (CSV)“ eine CSV mit einer Zeile pro Titel importiert werden:
`Format; Category; Title; Artist; Release; Genres; Moods; Key; Energy; Gender` (Spaltenreihenfolge egal, deutsche Spaltennamen
wie Kategorie / Titel / Release-Datum / Tonart / Energie funktionieren ebenfalls; nur *Format* ist Pflicht).

- Trennzeichen (`;` `,` Tab) und Kodierung (UTF-8 / Windows-1252) werden erkannt. Mehrere Genres/Moods pro Titel mit `|` trennen.
- *Gender*: Female, Male oder Duet – Duet wird beim Import als Female gezählt.
- *Release*: Jahr, Datum (`2024-03-15`, `15.03.2024`) oder Zeitraum (`2011-2013`).
- Titel gesamt und Titel pro Kategorie werden aus den Zeilen gezählt und im Detail-Dialog des Formats angezeigt.
- Die Daten werden **nur im Browser dieses Geräts** (IndexedDB) gespeichert – nie hochgeladen, nie im Repository.
  „Remove metadata“ löscht sie wieder. Eine Vorlage lässt sich über „Download template“ erzeugen.
- Formatvorschläge: Sind Genres/Moods ausgewählt, wird ein Format nur vorgeschlagen, wenn es Titel aus dem Zielzeitraum
  der gewählten Phase gibt, die zu den Genres **und** Moods passen (innerhalb einer Gruppe genügt ein Treffer).

## Eigene Broadcast Clocks

Jedes Format hat im Aufklapp-Bereich den Link „Broadcast Clock“. Hat ein Format keine Standard-Clock, lässt sich dort eine anlegen:
Titelanzahl für Clock 1 und Clock 2 festlegen (1–60), danach je Position die Kategorie per Drop-Down wählen (Auswahl = alle Kategorien der
Standard-Clocks). Die Clock wird nur im Browser dieses Geräts gespeichert (`localStorage`), kann gelöscht werden und fließt – sobald
mindestens eine Position gewählt ist – in die Formatvorschläge ein.
