**Umsetzungsstand: 34/34 Punkte erledigt.** Für jeden Punkt bestehen ein eigener Branch, Commit, Merge auf `main` und Push. Umsetzung und Einzelprüfungen stehen jeweils bei der Lösung; der Commitlink führt zur Änderung. Die Codeänderung zu den drei Controller-Eigenschaften war bereits in `ef59f14` enthalten; ihr eigener Branch dokumentiert die erneute Prüfung.

# Lokaler Import wartet nach OCR-Ende unbegrenzt

WO: `src-tauri/src/local_import.rs`, `process_ocr()` (1123–1141); `src-tauri/src/ocr.rs`, `OcrState::progress()` (92–101) und `finalize()` (267–312).

Problem: Der Importpoller beendet seine Schleife nur bei einem terminalen Fortschrittsobjekt. `finalize()` setzt dessen Abschlussstatus unter derselben Sperre, entfernt es mit `active.take()` und liefert es ausschließlich zum Emittieren zurück. Der Poller sieht anschließend dauerhaft `None`. Ein erfolgreicher lokaler Videoimport mit optionalem OCR bleibt deshalb in der Verarbeitungsphase; weitere Imports warten im seriellen Worker. Die bisherigen Tests ersetzen die optionale Verarbeitung und prüfen diesen echten Übergang nicht.

Lösung: **Erledigt** auf `fix/review-01-import-ocr-completion`: Ein internes Register hält maximal 64 abgeschlossene OCR-Versuche atomar zur Freigabe des aktiven Versuchs fest, auch bei Persistenzfehlern. Der tatsächliche Import-Wartehelper liest genau seinen Versuch und beendet alle Terminalzustände sowie fehlende/verdrängte Versuche. Die aktive UI-Abfrage bleibt erhalten. Geprüft: 40 OCR-Tests einschließlich vier neuer Service-Regressionsfälle für echte Finalisierung, nächsten Versuch, Fehler/Abbruch/Persistenz und Identität; Clippy, Rustformat und Diffprüfung bestanden. Umsetzungscommit: [e456b3d](https://github.com/oliverjessner/PineFetch/commit/e456b3d981bd51019232d98abcd342dc6c4ec4ba).

# Release-Tag kann von der gebauten Revision abweichen

WO: `scripts/publish.sh:137–154`, Push und `gh release create`; `test/publish-gate.test.mjs`, GitHub-CLI-Stub.

Problem: Das Skript baut den aktuellen Checkout und pusht `HEAD`, erzeugt den Release aber ohne `--target`. Laut lokal geprüftem `gh release create --help` entsteht ein fehlender Tag am neuesten Stand des Standardbranches. Beim Publizieren von einem anderen Branch oder bei einem zwischenzeitlichen Main-Push können Tag/Quellarchiv und angehängte DMG verschiedene Revisionen beschreiben. Der Teststub prüft den Zielcommit nicht.

Lösung: **Erledigt** auf `fix/review-02-release-commit-target`: Der Publisher bindet Build, Branch-Push und Release-Tag an den vorher erfassten Commit. Quellenänderungen während des Builds und ein abweichendes Tagziel stoppen vor Homebrew/Cleanup und erhalten die Artefakte. Geprüft: 13 isolierte Publisher-Tests einschließlich Featurebranch, falschem Tagziel und geändertem Build-HEAD sowie ESLint, Shellsyntax und Diffprüfung bestanden. Umsetzungscommit: [3d0fda1](https://github.com/oliverjessner/PineFetch/commit/3d0fda186f95a109718fa60f40950d4e773f5b81).

# Download-Fallback kann einen Text-Sidecar als Medium speichern

WO: `src-tauri/src/download.rs:469–490,501–511,544–609`, Ausgabepfad-Fallback nach erfolgreichem yt-dlp-Aufruf.

Problem: Fehlt eine verwertbare Ausgabepfadzeile, werden neben dem erwarteten Medium alle Dateien mit demselben Stamm gesammelt, alphabetisch sortiert und zuletzt der letzte Nicht-Formatpart gewählt. Liegen `clip.mp4` und ein vorhandenes `clip.txt` oder `clip.srt` nebeneinander, kann der Text-Sidecar gewinnen. Der Pfad fließt anschließend in Completion/History und gegebenenfalls Transkription ein. Die bisherigen Fallbacktests prüfen Formatteile, aber keine gleichnamigen Sidecars.

Lösung: **Erledigt** auf `fix/review-03-media-output-fallback`: Ein separater Fallback priorisiert angeforderte Audioenddatei, expliziten Originalpfad und Cutvarianten vor gefilterten Mediennachbarn. Seltene explizite Medienformate und die zeitliche stdout-Auswahl bleiben erhalten; Sidecars und fremde Formatpart-Stämme sind ausgeschlossen. Geprüft: fünf neue Fallbackfälle mit echtem Streaming-/Filenameprobe-/Completion-/Historypfad, 15 Persistenz- und 36 Outputtests, Clippy, Rustformat und Diffprüfung bestanden. Umsetzungscommit: [855a9f9](https://github.com/oliverjessner/PineFetch/commit/855a9f978118ad4f5cee3be2af7b8038cc5f9c02).

# Browser-Import-Aktionen können sich überholen

WO: `src/browser-import-view.js:130–147,173–240`, Server speichern/neustarten, Secret erzeugen und kopieren.

Problem: Generate Secret, Save Server und Restart besitzen keine Pending-Sperre. Zwei schnelle Generate-Klicks erzeugen zwei Verbindungen, aber nur ein Secret bleibt sichtbar. Verspätete Übersichten können neuere Serverwerte überschreiben. Wird während eines gehaltenen Kopiervorgangs ein neues Secret erzeugt, leert die alte Copy-Fertigstellung auch dessen Ausgabefeld. `pendingConnectionActions` schützt ausschließlich Revoke/Delete.

Lösung: **Erledigt** auf `fix/review-04-browser-import-actions`: Gemeinsame Pending-Sperren schützen Server- und Secretmutationen; laufende Anfangsabfragen werden beendet und Antworten ändern ausschließlich ihren Datenbereich. Copy-Erfolg/-Fehler bleiben an den kopierten Secretwert gebunden, erzeugte Secrets bleiben bei Refreshfehlern sichtbar. Geprüft: Browser-Import-Unitfälle, neue Race-/Fehler-/Retry-Regression, bestehende Statusprüfung und vollständige Settings-Suite in Chromium/WebKit sowie ESLint, Prettier und Diffprüfung bestanden; ausschließlich synthetische Secrets/Settings verwendet. Umsetzungscommit: [5afc9e3](https://github.com/oliverjessner/PineFetch/commit/5afc9e3bc10796686ef5c9e871c334043e2172d8).

# Alte Statistikantwort entfernt aktuellen History-Filter

WO: `src/history-view.js:369–399`, `renderHistorySourceOptions()` und `renderHistoryStats()`.

Problem: Überlappende Statistikabfragen haben keine Request- oder History-Revisionsprüfung, verändern über die Quellenoptionen aber `state.historySource`. Eine alte Antwort ohne TikTok kann nach einer neueren Antwort mit TikTok eintreffen und einen inzwischen ausgewählten TikTok-Filter wieder auf All sources setzen. Laufende Downloads oder History-Änderungen können diese Abfragen auslösen.

Lösung: **Erledigt** auf `fix/review-05-history-stats-revision`: Statistikantworten dürfen Metriken und Quellenfilter nur verändern, wenn sowohl Requestnummer als auch die beim Aufruf erfasste Historyrevision aktuell sind. Geprüft: zuerst rot reproduzierte Snapshot-Umordnung, Revision ohne Folgeabfrage und echter Quellenwegfall in Chromium/WebKit; JSON3-Regression, vollständige Tags-Suite, ESLint, Prettier und Diffprüfung bestanden. Umsetzungscommit: [dcb4aa8](https://github.com/oliverjessner/PineFetch/commit/dcb4aa83b4fdab867d058b691d897040453005a7).

# OCR-Startantwort setzt neueren Fortschritt zurück

WO: `src/history-ocr-jobs.js:41–60,85–89`; `src-tauri/src/ocr.rs:176–187,194–224,264`; `src-tauri/src/models.rs`, `OcrProgress`.

Problem: Der native Start erzeugt einen Null-Frames-Snapshot, startet den Worker und gibt anschließend den ursprünglichen Snapshot zurück. Trifft vorher ein laufendes Fortschrittsereignis ein, überschreibt `adopt()` es mit der verspäteten Startantwort desselben Versuchs. Zähler und Medienzeit springen zurück. Der Terminalschutz und die Revisionsprüfung beim Detail-Laden verhindern diesen separaten Start-ACK-Race nicht; `observed_at_ms` ist Medienzeit. Bestehende Tests schützen terminale, aber keine laufenden Fortschritte.

Lösung: **Erledigt** auf `fix/review-06-ocr-progress-revisions`: `OcrProgress.revision` beginnt pro Versuch bei null und steigt unter der Registry-Sperre bei Vorbereitung, Frames, Finishing, Cancel und Finalisierung. Das Frontend verwirft gleiche oder ältere versionierte Antworten desselben Versuchs; Attempt-/Terminalschutz und unversionierte gespeicherte Summaries bleiben erhalten. Geprüft: verspäteter Start-ACK nach Running-Ereignis, ältere/doppelte Revisionen, neuerer Fortschritt trotz rückläufiger Medienzeit, alle Terminalzustände und neue Versuche. 18 JavaScript-Jobtests und alle 41 nativen OCR-Tests bestanden, einschließlich Start-/Event-/Abschlussserialisierung mit isoliertem Helper sowie Cancel-/Fehler-/Registryfällen. Clippy all-targets, ESLint, Rustfmt, Prettier und Diffprüfung bestanden; keine Schemaänderung oder Runtimevorbereitung nötig. Umsetzungscommit: [7a67b5b](https://github.com/oliverjessner/PineFetch/commit/7a67b5b6002904efff4f884d117cfda8b89fe36b).

# JSON3-Escapes verfälschen Keywords und Belege

WO: `src-tauri/src/keyword_evidence.rs:14–15,64–68`, gemeinsam verwendet in `keywords.rs:74–77`; akzeptiertes Format in `subtitles.rs:108–125`.

Problem: Der JSON3-Zweig extrahiert den rohen Inhalt von `utf8`-Strings per Regex und tokenisiert ihn ohne JSON-Dekodierung. Gültiges `M\u00fcnchen` erzeugt dadurch `M` und `u00fcnchen` statt München. Nach fünf Wiederholungen kann ein Escape-Fragment als Keyword samt falschen Belegen erscheinen. Der bestehende JSON3-Test enthält nur unescaped `Visible`.

Lösung: **Erledigt** auf `fix/review-07-json3-keyword-escapes`: Mining und Belege verwenden dekodierte JSON3-Wörter mit linear auf die unveränderte Quelle zurückgeführten Byte-/UTF-16-Positionen. Die UI hebt beim Reveal den originalen Escape-Token hervor; Copy und Quellenrevision bleiben unverändert. Geprüft: 15 Keyword-/Evidence-Rusttests einschließlich Unicode-, Quote-, Backslash-/Surrogat- und Offsetfällen, fokussierte Browserregression in Chromium/WebKit, Clippy, ESLint, Format und Diffprüfung bestanden. Umsetzungscommit: [2131f4e](https://github.com/oliverjessner/PineFetch/commit/2131f4e9efe50d931803527cfa78b2b345d1aa1f).

# History leitet bekannte Plattformquellen nochmals anders ab

WO: `src-tauri/src/history_rules.rs:74–114`, `source_from_url()`; vorhandene Plattformzuordnung `src-tauri/src/platform.rs:18–57`; Frontend `src/url-utils.js`, `detectPlatform()`.

Problem: Die separate History-Domainheuristik speichert unterstützte `redd.it`-Links als Quelle `redd` und `redditmedia.com` als `redditmedia`. Native Plattformzuordnung und Frontend erkennen beide als Reddit. Manuell eingereihte entsprechende Downloads erscheinen dadurch unter abweichenden History-Quellen mit inkonsistenten Statistiken, Filtern und Icons. Die bestehende Kurzlinkabdeckung prüft andere Normalisierungspfade.

Lösung: **Erledigt** auf `fix/review-08-history-platform-source`: Umgesetzt mit der vorhandenen nativen `Platform`-Zuordnung und ihrem kanonischen Namen vor der Domainheuristik. Die bisherigen LinkedIn-/t.co-Kurzlinkfälle und unbekannte Domains bleiben erhalten; Frontendvalidierung, native Vertrauensgrenzen und historische Datensätze bleiben unverändert. Ein echter Completion-/History-Persistenztest prüft Reddit-Kurz-/Medialinks einschließlich Subdomain, Großschreibung und abschließendem Punkt, weitere bekannte Plattformen, unbekannte Domains, Lookalikehosts und einen vorhandenen Legacywert. Umsetzungscommit: [7c0febb](https://github.com/oliverjessner/PineFetch/commit/7c0febb5046c39086f6df11c548e307a3f3de60c).

# Fehlender Transcript-Sidecar wird als fehlendes Medium bezeichnet

WO: `src-tauri/src/history.rs:174–181,244–252`; `src/history-details-view.js:251–254,327–329`.

Problem: `transcript.file_available` wird aus `history.output_path` abgeleitet. Bei Download-Transkriptionen ist dies die TXT-Ausgabe, während das behaltene Video über `transcriptions.media_path` erreichbar ist. Wird nur die TXT-Datei gelöscht, meldet die Oberfläche trotzdem „media file missing“, obwohl das Video abspielbar und der Transkripttext in SQLite vorhanden ist.

Lösung: **Erledigt** auf `fix/review-09-transcript-sidecar-reason`: Umgesetzt mit einem expliziten Unverfügbarkeitscode in Transcript-Summary und -Content. Nur ein nativer `NotFound`-Fehler am Output einer Transkriptdatei ergibt `transcript_file_missing`; fehlende Video-/Audiooutputs und sonstige Fehler bleiben davon getrennt. Die bestehenden Verfügbarkeitsprüfungen bleiben erhalten. Overview und Transcriptwarnung benennen den fehlenden Sidecar korrekt; Berechtigungsfehler, Verzeichnis, fehlender Pfad und alte Antworten ohne Code erhalten eine generische Unverfügbarkeitsmeldung. Native Regressionen prüfen echte Completion mit entferntem TXT und weiterhin zugänglichem Video, die Wirecodes sowie Fehler-/Berechtigungsfälle. Der UI-Vertrag prüft beide Anzeigen, erhaltene Videowiedergabe, Kopieren und die verfügbare Datei. Umsetzungscommit: [4845672](https://github.com/oliverjessner/PineFetch/commit/4845672e831082225582f45e0b6dcd827e898afa).

# FFmpeg-Verfügbarkeitsprüfung besitzt keine Zeitgrenze

WO: `src-tauri/src/runtime.rs:96–113`, `ffmpeg_tool_is_usable()`; Aufrufe über `normalize_ffmpeg_location()` und `resolve_ffmpeg_location()` in Downloads und Commands.

Problem: Der `-version`-Aufruf verwendet direkt `Command::status()` ohne Timeout oder Registrierung im `ProcessState`. Ein hängendes konfiguriertes oder gefundenes Tool blockiert damit schon die Auflösung, bevor die zeitbegrenzte eigentliche Verarbeitung startet. Cancel/App-Cleanup kennen diesen Prozess nicht.

Lösung: **Erledigt** auf `fix/review-10-ffmpeg-probe-timeout`: Umgesetzt mit dem vorhandenen verwalteten Prozessrunner, drei Sekunden Deadline und 64 KiB Ausgabelimit je Versionsprobe. Alle Auflöser benötigen einen Utility-Prozesskontext für Shutdown; Downloads und die Vorbereitung lokaler Importjobs registrieren die Probe zusätzlich beim jeweils abbrechbaren Job. Die gemeinsame Jobtoken-Prüfung beendet nach Einzeljob-Cancel auch weitere Fallbackproben, ohne globalen Shutdown zu setzen; unabhängige Utilityanfragen bleiben möglich. Auch die internen OCR-/Transkriptionsstarts reichen den Importkontext weiter, und Konfigurationssperren werden vor der Probe freigegeben. Priorität und Toolfallback bleiben erhalten. Isolierte ausführbare Fixtures prüfen hängende und reguläre Proben, Exit-/Ausgabelimitfehler, Verzeichnisvalidierung, Jobabbruch ohne erneuten Fallbackstart, Shutdown und die anschließende Entfernung aus beiden Registern. Umsetzungscommit: [f75a71c](https://github.com/oliverjessner/PineFetch/commit/f75a71cb74c286bfef550eea7d97745635adb97a).

# Erlaubter IPv6-Loopback erzeugt eine ungültige Import-URL

WO: `src-tauri/src/video_urls.rs:334–347`; Übernahme in den Browser-Import-Serverstatus in `browser_import.rs:98`.

Problem: Die Hostprüfung akzeptiert Loopback-IP-Adressen und damit `::1`. Die URL-Erzeugung setzt diesen Host anschließend ungeklammert in `http://{}:{}` ein. Es entsteht etwa `http://::1:2255`, keine nutzbare HTTP-URL. Die angezeigte/weitergereichte Adresse ist damit für einen ausdrücklich erlaubten Host falsch; über den separaten Socket-Bind-Vertrag wird hier keine Aussage getroffen.

Lösung: **Erledigt** auf `fix/review-11-ipv6-import-url`: Die Status-URL formatiert IPv6-Adressen mit Klammern über die vorhandene IP-Adressdarstellung. Ein nativer Test prüft die exakten, parsebaren URLs für `127.0.0.1`, `localhost` und `::1` sowie weiterhin abgewiesene öffentliche Hosts. Der Socket-Bind-Vertrag bleibt außerhalb dieses Formatierungsfixes. Test, Rustformat und Diffprüfung bestanden. Umsetzungscommit: [ec0d212](https://github.com/oliverjessner/PineFetch/commit/ec0d212bbb160723bc5bf1c0123fb21efb81c3e5).

# Satzzeichenprüfung lehnt gültige KI-Zusammenfassungen ab

WO: `src-tauri/src/codex.rs:588–597`, `parse_summary()`.

Problem: Die Prüfung auf drei bis fünf Sätze zählt jedes `.`, `!` oder `?` vor Whitespace als Satzende. Fünf vollständige Sätze mit „Dr. Meyer“ ergeben sechs Treffer und werden als `InvalidOutput` verworfen. Entsprechende Abkürzungen führen nach einem bereits ausgeführten KI-Aufruf zu unnötigen Fehlern.

Lösung: **Erledigt** auf `fix/review-12-summary-sentence-boundaries`: Ein privater begrenzter Satzgrenzenhelper berücksichtigt häufige englische/deutsche Abkürzungen, Interpunktionsläufe sowie Quotes/Klammern und Folgekontext. Die bestehenden Satzanzahl-, Größen-, Takeaway- und Evidenzgrenzen bleiben erhalten; die Erkennung ist ausdrücklich eine Abkürzungsheuristik. Geprüft: alle 24 Codex-Tests mit drei neuen Regressionstests, unabhängiger Gegencheck, Clippy, Rustformat und Diffprüfung bestanden. Umsetzungscommit: [091163c](https://github.com/oliverjessner/PineFetch/commit/091163cda821e80bbb9525cea2b263c49749295c).

# Fetchary-Versionsprüfungen verwechseln Bereich und Version

WO: `test/social-insights.test.mjs:8–9,35,121`; `package.json`, Dependency `fetchary`.

Problem: Zwei Tests vergleichen die tatsächliche Bibliotheksversion mit der deklarierten Dependency-Zeichenfolge. Diese lautet `*`; installiert und im Lockfile aufgelöst ist `3.0.1`. Beide Tests scheitern daher bereits vor der Bereinigung mit `3.0.1 !== *` und blockieren `check:fast`, `check` sowie den Publisher.

Lösung: **Erledigt** auf `fix/review-13-fetchary-version-contract`: Beide Assertions verwenden die konkrete Fetchary-Version aus `package-lock.json`. Der deklarierte Versionsbereich bleibt erhalten. Geprüft: alle 210 JS-Tests, ESLint, Prettier und Diffprüfung bestanden. Umsetzungscommit: [7eded6f](https://github.com/oliverjessner/PineFetch/commit/7eded6f4475db3fc51742ee0af0474d542d0e0e1).

# Löschdialog verwendet eine nicht vorhandene OJ-Option

WO: `src/tags.js:132–138`, `removeDefinition()`.

Problem: `confirmDialog({ danger: true })` ist kein öffentlicher Vertrag von oj-designsystem 0.3.0. Die Bibliothek liest `variant`, weshalb Delete Tag als primärer statt destruktiver Button erscheint. Mit der eingebundenen Distribution in Chromium und WebKit bestätigt. Die übrigen PineFetch-Löschdialoge verwenden bereits die richtige Option.

Lösung: **Erledigt** auf `fix/review-14-tag-delete-dialog`: Der Tag-Löschdialog verwendet die öffentliche OJ-Option `variant: 'danger'`. Die vorhandene Tag-Browsersuite prüft ausdrücklich den destruktiven Buttonmodifier. Geprüft: vollständige Tags-Suite in Chromium/WebKit, ESLint, Prettier und Diffprüfung bestanden. Umsetzungscommit: [ae4ef36](https://github.com/oliverjessner/PineFetch/commit/ae4ef364a4c74271af546d19ed2623ad6d6e23ba).

# Nicht vorhandener Radius-Token überschreibt den OJ-Dialog

WO: `src/styles.css:2343–2356`, `.pinefetch-tag-dialog`; `src/tags.js:11`.

Problem: `border-radius: var(--oj-radius)` verwendet einen in 0.3.0 nicht definierten Token. Die lokale Deklaration verdrängt den gültigen OJ-Wert und fällt zur Laufzeit auf den Initialwert zurück. Gemessen in Chromium und WebKit: OJ-Dialog 14 px, mit PineFetch-Regel 0 px. Zusätzlich werden Farbe, Hintergrund, Overflow und Backdrop des bereits verwendeten `.oj-dialog` weitgehend nochmals definiert.

Lösung: **Erledigt** auf `fix/review-15-tag-dialog-tokens`: Der Tag-Editor übernimmt Radius, Oberflächenfarben, Rahmen, Overflow und Backdrop direkt von `.oj-dialog`. Nur Produktmaße, Zentrierung und das Form-Padding bleiben lokal. Geprüft: Tags-Suite in Chromium/WebKit mit tatsächlichem Radiusvergleich zum öffentlichen OJ-Token, ESLint, Prettier und Diffprüfung bestanden. Umsetzungscommit: [e42c853](https://github.com/oliverjessner/PineFetch/commit/e42c853890bd9652c6c5069f98131629a8694099).

# Quellenwahl implementiert vorhandene OJ-Segmentsteuerung erneut

WO: `src/index.html:58–70`, Media source; `src/styles.css:2688–2721`, `.pinefetch-source-selector`.

Problem: Radioverstecken, Segmentabstände, Checked- und Fokuszustand werden separat gepflegt. oj-designsystem 0.3.0 besitzt dafür bereits die öffentliche CSS-Komponente `.oj-segmented` mit derselben nativen Radio-/Label-/Span-Struktur. Die lokale Implementierung verwendet stattdessen mehrere eigene Maße und rohe Akzentwerte für Text/Fokus.

Lösung: **Erledigt** auf `refactor/review-16-oj-source-segments`: Das bestehende Fieldset verwendet `.oj-segmented` aus der installierten 0.3.0. Legend, native Radios, IDs/Namen/Werte und Change-Handler sind erhalten; eigene Farb-, Abstands-, Checked- und Fokusregeln entfallen. Lokal bleiben nur Fieldset-Breitenreset und gleichmäßig gefüllte Segmente. Chromium/WebKit prüfen Tab-/Pfeilbedienung und identische Positionen/Höhen von Quellenwahl, beiden Überschriftenzeilen und Queue beim Quellenwechsel einschließlich Idle-Badge; jeweils 1000/1400 × 960 und Hell/Dunkel. Referenzimport zusätzlich geprüft und acht tatsächliche Screenshots angesehen. Browserprüfungen, ESLint, Prettier und Diffprüfung bestanden. Öffentliche Quelle unverändert: [Components / Forms](https://github.com/oliverjessner/oj-designsystem/blob/acb70cadfe925f35944db0386fdfc829ccde9263/docs/COMPONENTS.md#buttons-and-forms), ohne JS-Initialisierung oder Versionsupdate. Umsetzungscommit: [0214f77](https://github.com/oliverjessner/PineFetch/commit/0214f778ab5ea32db1e1a560000267d34770f5bb).

# Lokale Speicheroptionen duplizieren OJ-Formularbausteine

WO: `src/index.html:194–227`, File storage und Optional processing; `src/styles.css:2746–2759`, `.pinefetch-local-storage`.

Problem: Labelausrichtung, Radio-/Checkbox-Abstände und Akzent werden lokal nachgebaut. Dafür existieren in der eingebundenen Version `.oj-check`, `.oj-radio` und `.oj-checkbox`, einschließlich Disabled- und Textauswahlzustand. Die eigenen Styles müssen diese Zustände bislang separat berücksichtigen.

Lösung: **Erledigt** auf `refactor/review-17-oj-local-storage-options`: Die vorhandenen Labels, Radios und Checkboxen nutzen `oj-check`, `oj-radio` und `oj-checkbox`; nur das zweizeilige Beschreibungsraster bleibt lokal. Jede Zusatzbeschreibung ist per ID/`aria-describedby` zugeordnet. Native Pfeiltasten/Space, unveränderte Importrequests, Disabled-Darstellung, auswählbare Hilfetexte und responsive Layouts bestehen in Chromium/WebKit, jeweils hell/dunkel; schmale Screenshot-Stichprobe, ESLint, Prettier und Diffprüfung ebenfalls bestanden. Umsetzungscommit: [1dbec8e](https://github.com/oliverjessner/PineFetch/commit/1dbec8ef6bbe1ed7fab1ecdfaa2e626737c23154).

# Dropzone pflegt einen zweiten visuellen Zustandsvertrag

WO: `src/index.html:172–188`; `src/styles.css:2722–2735`; `src/local-media-import-view.js:380–386`.

Problem: Rahmen, Abstände und Drag-Aktivierung werden als `.pinefetch-local-dropzone`/`.pinefetch-drop-active` gepflegt, obwohl OJ 0.3.0 die öffentliche `.oj-dropzone` mit `data-oj-state="drag-active"`, Loading- und Disabled-Darstellung enthält. Zwei visuelle Verträge müssen parallel mit Theme und Fokusumgebung konsistent bleiben.

Lösung: **Erledigt** auf `refactor/review-18-oj-dropzone`: `.oj-dropzone` übernimmt Rahmen, Abstände und Themezustände; lokal bleibt ausschließlich das Produkticon. Die vorhandenen nativen Enter-/Leave-/Drop-Callbacks setzen beziehungsweise entfernen `data-oj-state="drag-active"`. WebView-Dragereignisse verhindern weiterhin nur die Standardaktion; Dateiübernahme, Pfadprüfung, Browse und Import bleiben in PineFetch. Picker und laufende Inspektionen melden `aria-busy`, ohne weitere Drops zu sperren; `aria-disabled` gilt ausschließlich bei fehlender nativer API. Bestehende Finder-/Picker-/Import-Suite in Chromium/WebKit, jeweils hell/dunkel, sowie vier zusätzliche API-unavailable-Kontexte bestanden. DOM-Dragover, Markerreset, Busy-/Disabled-Abgrenzung und 16 Dropzone-Zustandsbilder plus zwei schmale Gesamtansichten tatsächlich geprüft; Unitfälle, ESLint, Prettier und Diffprüfung ebenfalls bestanden. Öffentliche Quelle unverändert: [Components / Feedback and progress](https://github.com/oliverjessner/oj-designsystem/blob/acb70cadfe925f35944db0386fdfc829ccde9263/docs/COMPONENTS.md#feedback-and-progress), 0.3.0, ohne Update. Umsetzungscommit: [c680b1a](https://github.com/oliverjessner/PineFetch/commit/c680b1af59bd9803aeaf467cce5bb7aa184de337).

# Tag-Suche überschreibt Home und End im Eingabefeld

WO: `src/quick-tags.js:346–375`, Keydown-Handler der Tag-Auswahl.

Problem: Home/End werden auch dann abgefangen, wenn das Suchfeld fokussiert ist, und verschieben den Fokus auf eine Tagoption. Dadurch lässt sich der Cursor im Suchtext mit diesen nativen Bearbeitungstasten nicht an Anfang/Ende bewegen. Der öffentliche OJ-Multiselect unterscheidet Suchfeldbearbeitung und Checkboxnavigation bereits ausdrücklich.

Lösung: **Erledigt** auf `fix/review-19-tag-search-editing`: Das Suchfeld behandelt ausschließlich Up/Down zur Optionsnavigation; Home/End werden dort nicht verhindert und behalten den Fokus im Eingabefeld. Auf Optionen bleibt die Home/End-Navigation erhalten. Die zuerst rot reproduzierte Browserregression prüft Fokus, unbehandelte native Tastenereignisse und die Up/Down-/Home-/End-Optionsnavigation. Vollständige Tags-Suite in Chromium/WebKit, ESLint, Prettier und Diffprüfung bestanden. Umsetzungscommit: [dcdec20](https://github.com/oliverjessner/PineFetch/commit/dcdec20fdd00b80b5e264289730e95c1c0f8f99f).

# Fortschritt ersetzt unveränderte OCR-Textknoten

WO: `src/history-ocr-view.js:299–305,760–762`; `src/history-text-view.js:8–19`, `highlightText()`.

Problem: Der Zeilencache verhindert den Listenneubau, danach baut `highlightText()` trotzdem bei jedem Render alle sichtbaren Textzeilen erneut auf. Auch reine Jobfortschritte lösen diesen Pfad aus. Beim erneuten Analysieren mit sichtbaren früheren Ergebnissen werden die Knoten einer laufenden Textauswahl ersetzt und die Auswahl geht verloren. Die zusätzliche DOM-Arbeit ist belegt; ihre Laufzeitwirkung wurde nicht gemessen.

Lösung: **Erledigt** auf `perf/review-20-stable-ocr-text`: Der vorhandene lokale Zeilencache berücksichtigt jetzt Suchbegriff und Ergebnisrevision. Neue Zeilentexte oder Trefferbereiche bauen weiterhin die Zeilen neu auf; ein geänderter Suchbegriff aktualisiert bestehende Highlights einmal. Reiner Jobfortschritt erhält die Textknoten und aktualisiert weiterhin Zähler und Controls. Eine neue Browserregression mit 100 Frames prüft echte DOM-Identitäten, Range-Anker/-Offsets/-Text und Scrollposition vor und nach Fortschritten, auch innerhalb eines Highlights. Suchwechsel aktualisieren die Markierung bereits vor dem Debounce; neue Inhalte und Ergebnisrevisionen ersetzen Text und Framebezug. Neue Regression und bestehende Design-System-/OCR-Suite in Chromium/WebKit sowie ESLint, Prettier und Diffprüfung bestanden. Eine Laufzeitbeschleunigung wurde nicht quantifiziert. Umsetzungscommit: [59eff29](https://github.com/oliverjessner/PineFetch/commit/59eff290f96cda7c66c2c09acfe120bd3bb58f8c).

# Chatkontext liest zunächst die gesamte Konversation

WO: `src-tauri/src/video_ai_store.rs:141–165,307–341`; `video_ai.rs:220–231`; Begrenzung in `codex.rs:1140–1152`.

Problem: Performanceverdacht, nicht gemessen: Vor jeder Frage werden alle bisherigen Fragen/Antworten aus SQLite geladen und als Austauschpaare geklont. Erst anschließend begrenzt `answer_prompt()` den verwendeten Kontext auf zwölf Paare beziehungsweise 16 KiB. Der Aufwand für längst nicht mehr verwendeten Kontext wächst damit mit der vollständigen Konversation.

Lösung: **Erledigt** auf `perf/review-21-bounded-chat-context`: Der bestehende Snapshot liest den Eingabekontext mit `ORDER BY sequence DESC LIMIT` und prüft das gemeinsame 16-KiB-UTF-8-Budget vor Rust-Stringkopien. Das erste ausgeschlossene Paar beendet den zusammenhängenden Ausschnitt; ganze Paare werden chronologisch geordnet. Codex und SQLite verwenden dieselben Grenzen, der defensive Promptguard bleibt bestehen. Volle UI-Historie, separate Chatrevision und Stale-Commit-Schutz sind erhalten. Vier Store-Regressionen und ein direkter Promptguard-Test prüfen Fenster, UTF-8-Grenze, überlange jüngste Paare, ausgeschlossene ungültige Altwerte und Revisionen. Explizite Messung mit 10.000 synthetischen Paaren, Debug/In-Memory, Median aus 11 warmen Durchläufen: vollständiges Lesen/Kopieren 15,927 ms bei 12.800.000 Inhaltsbytes, begrenztes Lesen/Kopieren 0,122 ms bei 15.360 Inhaltsbytes. Gemessen ist ausschließlich dieser Vorbereitungspfad, keine gesamte KI-Anfrage; der reproduzierbare Messtest besitzt keine Zeitvorgabe für CI. Umsetzungscommit: [0c8ffda](https://github.com/oliverjessner/PineFetch/commit/0c8ffda14d2de56cf140d7b3b97c1dcbd70979c3).

# Queueänderungen materialisieren denselben Zustand mehrfach

WO: `src-tauri/src/queue.rs:89–102`, `QueueState::update()`; anschließende Serialisierung in `QueueStore::save()`.

Problem: Performanceverdacht, nicht gemessen: Unter der Queue-Sperre wird der gesamte Zustand geklont und für den Änderungsvergleich zweimal in `serde_json::Value` umgewandelt; beim Speichern folgt eine weitere Serialisierung. Mit großen Queues wächst die Arbeit unter der Sperre auch bei kleinen Änderungen. Der Vergleich erfüllt allerdings eine wichtige Aufgabe: reine Laufzeitänderungen sollen nicht persistiert werden.

Lösung: **Erledigt** auf `perf/review-22-queue-persistence-compare`: Gemessen und mit einem direkten Vergleich der sechs persistierten Felder umgesetzt. Vollständige Structmuster erzwingen bei neuen Queue-/Recoveryfeldern eine ausdrückliche Zuordnung; `DownloadJob` vergleicht seine Felder über `PartialEq`. Nichtfinite Zeitwerte werden nur im seltenen Vergleichsfall wie JSON-`null` behandelt, positive/negative Null bleiben gleich. Snapshotformat, `QueueStore`, Validierung, Transaktionen und Staging bleiben unverändert; ein Cache ist nicht nötig. Vier Regressionen prüfen die Gleichheit zum bisherigen JSON-Vertrag in allen Jobpositionen, Float-No-ops ohne DBrevision, sämtliche Laufzeitfelder sowie Validierungs-/Schreibrollback. Derselbe explizite Messtest vor/nach Änderung: Debug, dateibasierte SQLite, 10.000 synthetische Jobs, 6.908.986 Snapshotbytes, Median aus elf warmen Durchläufen. No-op: 255,458 → 4,135 ms; persistierte Pauseänderung: 452,597 → 233,495 ms. Gemessen ist diese Queueoperation, keine gesamte UI; der reproduzierbare ignorierte Messtest hat keine Zeitvorgabe für CI. Umsetzungscommit: [fe8979f](https://github.com/oliverjessner/PineFetch/commit/fe8979fd67a710b62ee7a2368bef1bec7a3c101c).

# Abbruch eines einzelnen Prozesskontexts ist doppelt implementiert

WO: `src-tauri/src/history_transcription.rs:113–122` und `src-tauri/src/video_ai.rs:119–128`.

Problem: Beide Helfer setzen dasselbe `ProcessState.shutting_down`-Flag und sperren identisch `current_child`, um dessen Prozessbaum zu beenden. Änderungen an dieser gemeinsamen Abbruch-/Lockverantwortung müssen in beiden Kopien erfolgen. Globale Queue-/OCR-Register besitzen dagegen weitere Aufgaben.

Lösung: **Erledigt** auf `refactor/review-23-single-process-cancel`: Beide Aufrufketten verwenden denselben kleinen `process::stop_single_process`-Helfer. Registry-Sperren, Worker-Join-Reihenfolge, Panikbereinigung und zusätzliche globale Kinder bleiben in ihren bisherigen Modulen. Alle zwölf nativen Transkriptions- und drei Video-AI-Tests einschließlich Cancellation/Shutdown, Clippy, Rustformat und Diffprüfung bestanden. Umsetzungscommit: [29e666a](https://github.com/oliverjessner/PineFetch/commit/29e666a2c4d02b21feedb9e7b534708edf26d8cd).

# Runtime-Vorbereitung und Cleanup sind nicht gegenseitig gesperrt

WO: `scripts/cleanup.mjs:101–106,152–207`; `scripts/prepare-social-runtime.mjs`; `scripts/prepare-ffmpeg-runtime.sh`; `scripts/prepare-deno-runtime.sh`; `scripts/prepare-windows-runtime.ps1`; Lock in `prepare-whisper-runtime.mjs`.

Problem: Cleanup hält den Publish-Lock, prüft aber lediglich die Existenz des separaten Whisper-Locks. Die anderen Vorbereiter nehmen keinen gemeinsamen Lock. Ein parallel gestartetes Prepare kann daher in gerade gelöschte Ressourcen schreiben, während Cleanup neue Dateien entfernt. Auch der Whisper-Existenzcheck reserviert den Zeitraum bis zum Löschende nicht gegen einen anschließend startenden Vorbereiter. Die vorhandenen Tests prüfen nur einen schon vor Cleanup bestehenden Whisper-Lock.

Lösung: **Erledigt** auf `fix/review-24-runtime-mutation-lock`, mit Nachkorrektur auf `fix/review-24-signalled-child-lock`: Alle Vorbereiter und der direkte Cleanup-Mutationspfad halten denselben Ressourcenlock. Publish-Lock und Whisper-Recovery bleiben erhalten; delegierte Kinder benötigen geprüfte Owner-Nonce/PID und einen exklusiven Delegate-Slot. Normale Fehler geben eigene Locks frei. Fremde/stale Locks, Registrierungsfehler nach Kindstart und signalbedingtes Kindende bleiben für manuelle Prüfung gesperrt, weil ein Enkel noch schreiben kann. Neun hermetische Locktests plus bestehende Cleanup-Prüfungen (23/23), der vollständige JS-Lauf des Basisfixes, ESLint, Prettier, Bashsyntax, Rustfmt und Diffprüfung bestanden. Die neue Signalregression war zunächst rot und beweist den weiteren Enkel-Schreibzugriff bei blockiertem Cleanup. PowerShell wurde statisch geprüft; eine Windows-/PowerShell-Laufzeit ist hier nicht verfügbar. Die Fehler-/Cleanup-Tests verwenden ausschließlich isolierte Fixtures. Umsetzungscommit: [7f38a90](https://github.com/oliverjessner/PineFetch/commit/7f38a9041a024020813abad4a0b4092e5d92f50e).

# FFmpeg- und Deno-Ersetzung verliert den letzten gültigen Runtime-Stand

WO: `scripts/prepare-ffmpeg-runtime.sh:150–181`; `scripts/prepare-deno-runtime.sh:40–61`; `scripts/prepare-windows-runtime.ps1`, `Reset-Directory()` und Runtimekopien.

Problem: Der bestehende Runtimeordner wird vor dem Kopieren beziehungsweise Prüfen der Ersatzdateien gelöscht. Scheitern Kopie, Bibliotheksanpassung oder Versionsaufruf, bleibt ein unvollständiger Stand zurück. Whisper besitzt bereits ein isoliertes Staging mit Validierung und Wiederherstellung; diese Schutzverantwortung fehlt bei den anderen Vorbereitern.

Lösung: **Erledigt** auf `fix/review-25-staged-tool-runtimes`: Bash und PowerShell bereiten Ersatzdateien in `.staging` vor. Bibliotheksaufbereitung, begrenzte Versionsprüfung und Metadaten müssen vor dem Tausch über `.previous` gelingen; nach Relokation werden die Versionen erneut verglichen. Fehler stellen den alten Stand wieder her. Beim Wiederanlauf darf ein Ersatz den Backupstand nur verdrängen, wenn seine Versionen zum gespeicherten Marker passen, auch nach zuvor fehlgeschlagenem Rollback. Stale Build-Kopien werden erst nach Erfolg entfernt; Staging/Backups stehen in der Cleanup-Allowlist. `otool`-, `-change`- und notwendige `-id`-Fehler werden weitergegeben. 270 JS-Tests einschließlich 24 Node-Staging- und 17 Shellfällen, ESLint, Prettier, Bashsyntax und Diffprüfung bestanden. Zusätzlich liefen beide realen macOS-Vorbereiter mit installierten FFmpeg-/FFprobe-/Deno-Binaries und tatsächlicher Mach-O-Aufbereitung erfolgreich in einer separaten temporären Projektwurzel; Projekt-Runtimes und Quelltools wurden dabei nicht geändert. PowerShell ist statisch gegengeprüft; eine echte Windows-Ausführung bleibt mangels Laufzeit ungetestet. Umsetzungscommit: [460554f](https://github.com/oliverjessner/PineFetch/commit/460554f8c0ea49c8fbed56cb046fd3edf482831f).

# Social-Runtime stellt unterbrochenen Verzeichnistausch nicht wieder her

WO: `scripts/prepare-social-runtime.mjs:58,144–155`; Vergleich `prepare-whisper-runtime.mjs:137–146`.

Problem: Wird der Prozess zwischen `rename(runtime, previous)` und `rename(stage, runtime)` beendet, liegt der gültige Stand nur noch unter `.previous`. Der nächste Start erzeugt stattdessen einen leeren Runtimeordner und versucht Downloads/Neuaufbau. Ohne Netz kann er den vorhandenen gültigen Stand nicht nutzen. Die Wiederherstellung greift nur im Catch des noch laufenden ursprünglichen Prozesses.

Lösung: **Erledigt** auf `fix/review-26-social-runtime-recovery`: Vor Cacheprüfung und Downloads validiert der Vorbereiter einen vorhandenen `.previous`-Stand mit Node-Version, Modulimport und Browserprüfung. Ein unterbrochener Tausch wird wiederhergestellt; ein gültiger aktueller Stand hat Vorrang. Alte Eingaben bleiben nach einer fehlgeschlagenen Offline-Erneuerung am erwarteten Runtimepfad nutzbar, ungültige Backups werden nicht als Cache akzeptiert oder vor erfolgreichem Ersatz gelöscht. Fünf isolierte Wiederanlauffälle mit echten Dateisystem-/Prozessoperationen und gesperrtem Netzwerk plus acht Locktests, ESLint, Prettier und Diffprüfung bestanden. Die eigentliche native Browserfunktion besitzt weiterhin ihre separate Relokations-/Integrationstestabdeckung. Umsetzungscommit: [1dccaea](https://github.com/oliverjessner/PineFetch/commit/1dccaea1b1292e0f8fa84060bdf93cc02644dbd7).

# Designsystem-Synchronisation ersetzt Assets nicht atomar

WO: `scripts/sync-design-system.mjs:17–24`; Importseiteneffekt in `scripts/dev-server.mjs:7`.

Problem: Jeder Devserver-/UI-Testimport entfernt zuerst `src/vendor/oj` und kopiert anschließend neu. Parallel laufende Devserver, Builds oder UI-Suites können dabei fehlende CSS-/ESM-/Fontdateien sehen oder gegenseitige Copy-/Remove-Fehler auslösen. Ein unterbrochener Kopiervorgang hinterlässt außerdem einen unvollständigen Vendorstand.

Lösung: **Erledigt** auf `fix/review-27-staged-design-system`: Vollständige Distribution und Lizenzen werden byteweise geprüft und unverändert wiederverwendet. Ersetzungen erfolgen erst nach isolierter Kopie und Hashvalidierung; Rollback und Wiederanlauf erhalten den vorherigen Baum. Sync und Devserver-Leser verwenden denselben benannten Lock, damit auch das Rename-Intervall keine fehlenden Assets liefert. Sechs temporäre Dateisystemtests einschließlich fünf paralleler Prozesse, sicher ersetztem Symlink-Ziel und wartender echter HTTP-Anfrage sowie vollständige Komponenten-/History-Browsersuite und Review-Browserregressionen in Chromium/WebKit, ESLint, Prettier und Diffprüfung bestanden. Generierte Kopien werden ausschließlich vom Syncskript erzeugt. Umsetzungscommit: [2968b3a](https://github.com/oliverjessner/PineFetch/commit/2968b3a7e8b09685581d4874420351bdab734b86).

# Vorhandene Browserprüfungen laufen nicht in der CI

WO: `.github/workflows/quality.yml:15–61`; `package.json`, `check:fast`, `test:integration` und `test:*ui`.

Problem: Die CI führt JS-Unit-/Rust-Tests und den Release-Compile aus, aber keine der vorhandenen Playwright-Suites. Tastatur-, Fokus-, OJ-Komponenten- und Layoutregressionen können damit trotz grüner Pipeline durchgehen. Die bestehenden Browserprüfungen sind separat aufrufbar, werden vom JS-Glob `test/*.test.mjs` jedoch nicht erfasst.

Lösung: **Erledigt** auf `ci/review-28-browser-quality-gate`: Ein eigener macOS-Browserjob nach dem schnellen Gate installiert die passenden Chromium-/WebKit-Binaries und führt die bestehenden Komponenten-/History-, Settings-, Tags-, Local-Import- und Review-Regressionssuiten aus. Einzelne fehlschlagende Schritte scheitern als CI-Gate; es gibt keine duplizierte neue Testsuite. YAML/Prettier, verfügbare Playwright-CLI-Optionen und Diffprüfung validiert; die referenzierten Browserprüfungen werden zusätzlich lokal ausgeführt. Umsetzungscommit: [a5678b4](https://github.com/oliverjessner/PineFetch/commit/a5678b42fcc478dc295124217e6796d5d76f16bc).

# Social-Relokationstest verändert nur das Arbeitsverzeichnis

WO: `test/social-browser.integration.mjs:90–100`, „the relocated native runtime launches from an unrelated working directory“.

Problem: Der Test startet weiterhin Node und Adapter über absolute Pfade im ursprünglichen Runtimeordner und setzt lediglich `cwd` auf das Tempverzeichnis. Er belegt CWD-Unabhängigkeit, aber keine Relokation des Runtimebaums. Absolute Verweise auf den ursprünglichen Installationspfad würden diesen Test deshalb nicht zwingend scheitern lassen.

Lösung: **Erledigt** auf `test/review-29-relocated-social-runtime`: Der bisherige Fall heißt korrekt CWD-Unabhängigkeit. Ein zusätzlicher macOS-Test kopiert den vollständigen Runtimebaum einschließlich Node/Chromium an einen Pfad mit Leerzeichen, weist die Unlesbarkeit der Originalinstallation per OS-Sandbox nach und prüft tatsächliche JS-Ausführung sowie die kopierten Executablepfade. Wegen nicht verschachtelbarer Seatbelt-Sandboxen nutzt ausschließlich dieser synthetische Test Chromiums Testflag unter der äußeren OS-Sandbox; der normale Produktionsstart bleibt durch die übrigen Fälle geprüft. Geprüft: alle sieben Native-Browsertests, ESLint, Prettier und Diffprüfung bestanden; temporäre Kopie entfernt. Umsetzungscommit: [e00bbae](https://github.com/oliverjessner/PineFetch/commit/e00bbae63f598f140baf7e71190892954c82f5f8).

# Transport-Vertragstest lässt fünfzehn Command-Wrapper aus

WO: `test/tauri-client.test.mjs:5–107`; `src/tauri-client.js:35–47,56–57,77`.

Problem: Der Test „every command forwards …“ prüft 72 von 87 Invoke-Wrappern. Alle zwölf Tag-Methoden, beide Keyword-Evidence-Methoden und `retryInterruptedDownload` fehlen in seiner handgepflegten Tabelle. Falsche Commandnamen oder Payloadweitergabe in diesen Methoden würden vom behaupteten vollständigen Vertragstest nicht erkannt. Aktuell wurde dort kein Produktionsfehler festgestellt.

Lösung: **Erledigt** auf `test/review-30-tauri-command-contract`: Alle 87 Invoke-Wrapper stehen in der Transporttabelle. Ein zusätzlicher Vollständigkeitsvergleich mit der tatsächlichen Clientoberfläche verhindert unbemerkt fehlende neue Wrapper; Eventabonnements, Dateiquellen- und Clipboardhelper bleiben ausdrücklich getrennt. Geprüft: alle vier Transportvertragstests, ESLint, Prettier und Diffprüfung bestanden. Umsetzungscommit: [5dc8cb6](https://github.com/oliverjessner/PineFetch/commit/5dc8cb67a63bad318d483f01e5e478ac7e8848a1).

# Local-Import-Test liefert falsche History-Zeitstempeltypen

WO: `test/local-media-import-ui.mjs:67–69`; nativer Vertrag `src-tauri/src/models.rs:230–232`; Verbraucher `src/history-view.js:254–268,449`.

Problem: Die Fixture setzt `created_at` und `completed_at` als lange Ziffern-Strings statt als native JSON-Zahlen. `new Date(timestamp)` behandelt diese anders als Epochmillisekunden; die Historyzeile kann „Invalid Date“ zeigen, während die Suite grün bleibt. Dies ist ein Fixture-/Abdeckungsfehler, kein bestätigter Fehler mit nativen Produktionsdaten. `imported_at` ist im Modell dagegen ausdrücklich ein String.

Lösung: **Erledigt** auf `test/review-31-local-history-timestamps`: Die Importfixture liefert `created_at` und `completed_at` als native JSON-Zahlen; `imported_at` bleibt ein String. Die Browserprüfung verlangt eine nichtleere gültige Datumsanzeige in der History-Metazeile. Geprüft: komplette Local-Import-Suite in Chromium/WebKit, jeweils Dark/Light, sowie ESLint, Prettier und Diffprüfung bestanden. Umsetzungscommit: [1c70db3](https://github.com/oliverjessner/PineFetch/commit/1c70db38d130ee940c9980dec16ebc025de94b35).

# Screenshotfehler entfernen zuvor vorhandene Mockups

WO: `scripts/screenshots.mjs:87–110`, Löschen vorhandener Bilder vor dem ersten Browserstart; `capture()` und folgende Aufnahmen.

Problem: Alle Bilder in `src/images/mockups` werden vor Browserstart und erfolgreicher erster Aufnahme gelöscht. Fehlt Chromium oder schlägt später eine Fixture-/Screenshotprüfung fehl, bleiben die bisherigen, versionierten Mockups gelöscht beziehungsweise nur teilweise ersetzt. Eine fehlgeschlagene Generierung beschädigt so den bisher vollständigen lokalen Bildsatz.

Lösung: **Erledigt** auf `fix/review-32-staged-screenshots`: Der Generator erfasst den vollständigen Bildsatz in einem privaten Geschwisterverzeichnis und veröffentlicht ihn erst nach erfolgreichem Browserabschluss. Ein fehlgeschlagener Tausch stellt das Original wieder her; schlägt auch der Rollback fehl, bleibt dessen Pfad erhalten. Andere Dateien bleiben bestehen; parallele Aufnahmen und Symlink-Ziele werden abgewiesen. Fünf Dateisystem-Regressionstests, ein vollständiger Offline-Screenshotlauf in ein separates Testziel, visuelle Stichprobe, ESLint, Prettier und Diffprüfung bestanden. Umsetzungscommit: [2f80ccb](https://github.com/oliverjessner/PineFetch/commit/2f80ccb8e36df204edd073857a03fde05fc62502).

# Ungenutzte interne Controller-Eigenschaften

WO: Rückgabeobjekte in `src/settings-view.js`, `src/local-media-import-view.js` und `src/tags.js`.

Problem: `save: saveSettings`, `addPaths` und `assigned: id => assigned.get(id) || []` waren unbelegte zusätzliche Controllerzugänge. Die einzigen Factory-Aufrufketten sind `main.js` beziehungsweise `history-view.js` mit Weitergabe an Details-/Tags-View. Alle dortigen Verbraucher sowie Tests, Tools, HTML, dynamische Zugriffe und öffentliche Packageexports wurden geprüft; keine dieser drei Eigenschaften wird verwendet. Die internen Funktionen und die Assignment-Map werden weiterhin benötigt.

Lösung: **Erledigt**; Codeänderung bereits in deinem Commit `ef59f14`, Nachprüfung auf `chore/review-33-controller-api-verification`: Ausschließlich die drei unbenutzten Rückgabe-Eigenschaften sind entfernt. Interne Funktionen und Aufrufketten bleiben erhalten. Aktuell erneut geprüft: 221/221 JS-Tests, vollständige Settings-/Local-Import-/Tags-Browsersuites in Chromium und WebKit sowie Referenzen der Factory-Aufrufer. Dieser Branch dokumentiert die Verifikation, ohne deine vorhandene Änderung erneut anzuwenden. Umsetzungscommit: [55b2f32](https://github.com/oliverjessner/PineFetch/commit/55b2f32501b190e9fe81d2f03173a7876086cf68).

# Unerreichbarer Deleted-Status im Connection-Lister

WO: `src-tauri/src/link_dump_store.rs:87–113`, `list_link_dump_secrets_from_conn()`.

Problem: Die Abfrage liefert ausschließlich Zeilen mit `deleted_at IS NULL`. Der unmittelbar folgende Zweig `if deleted_at.is_some() { "deleted" }` kann deshalb unabhängig von Aufrufer, Plattform oder gespeicherten Altdaten nicht erreicht werden. Der Zweig besitzt keine Seiteneffekte; das Feld selbst ist Teil des bestehenden Antwortformats.

Lösung: **Erledigt** auf `fix/review-34-deleted-secret-branch`: Nur der unerreichbare Statuszweig wurde entfernt; SQL-Filter, Antwortfeld, Soft-delete und Authentifizierung bleiben erhalten. Geprüft: alle drei Link-Dump-Secret-Regressionen, Rustformat und Diffprüfung bestanden. Umsetzungscommit: [63e0530](https://github.com/oliverjessner/PineFetch/commit/63e0530f102fe691b8258d4fd0bd517969b6c8da).
