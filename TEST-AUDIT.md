Testreview vom 04.12.2026 auf Basis von `9d2dc76f979c8d22e0a02fc71f281e4ee3c24b22`, anschließend beauftragte Umsetzung auf `fix/test-audit-followup`. Der erste Durchlauf änderte ausschließlich Tests und deren Ausführung. Im Folgedurchlauf wurden auch die beiden nachgewiesenen Frontendfehler korrigiert, der Lizenzbestand wiederhergestellt und die echte Whisper-Runtime geprüft. Die ursprünglichen Fehlernachweise bleiben zur Einordnung dokumentiert; korrekte Erwartungen wurden beibehalten.

# Queue-Rollback überschreibt neueren Zustand

WO: `test/frontend-failures-ui.mjs`, `queue-rollback-order`; Produktfunktion `src/main.js`, `removeJobFromQueue()`.

Problem: Die bisherigen Snapshot- und Queue-Neustarttests decken keinen fehlgeschlagenen Remove ab, während ein neuer Snapshot eintrifft und die Auswahl wechselt. Der neue Fall bestätigt einen Produktfehler: Nach Cancel(A), neuem Job C und Auswahl B stellt die Ablehnung den alten Zustand wieder her. Drei Karten bleiben sichtbar, der Badge meldet aber nur zwei Wartende und die Auswahl springt auf A.

Lösung: Bereits überarbeitet: Der Produktcode gleicht nur die eigene fehlgeschlagene Entfernung mit dem neuesten akzeptierten Snapshot ab. Veraltete Readantworten verdrängen keine neuere Revision; neuere Auswahl, Sessionergebnisse, Recovery und bestätigte Suppression bleiben erhalten. Clear und Einzelentfernung besitzen eine gemeinsame Busy-Grenze. Die kontrollierten Regressionsfälle umfassen nun auch parallele Removes, Readfehler, verlorene Acknowledgements und Clear-Serialisierung. Zusammen mit den beiden Startupfällen bestehen elf Fälle in Chromium und WebKit, insgesamt 22 Prüfungen über `npm run test:frontend-failures`.

# Optionaler Navigationsfehler verhindert den weiteren Appstart

WO: `test/frontend-failures-ui.mjs`, `startup-navigation-failure`; `src/main.js`, `bindBackendEvents()` und `init()`.

Problem: Die bisherigen Startszenarien liefern die initiale Navigation erfolgreich zurück. Wird ausschließlich `get_navigation_request` abgelehnt, folgen weder `get_local_imports` noch `get_queue` oder `initialize_cli`. Die Queue bleibt leer; zusätzlich entsteht eine unbehandelte Promiseablehnung. Das bestätigt einen zweiten Produktfehler in beiden Browserengines.

Lösung: Bereits überarbeitet: Fehler des optionalen Navigationsabos und des initialen Navigationsreads werden in `src/main.js` getrennt behandelt und protokolliert. Die geordnete weitere Initialisierung einschließlich Local Import, Queue und CLI läuft weiter. Beide Varianten werden in eigenen Kontexten und beiden Engines geprüft und bestehen. Fehler notwendiger Queue-/Downloadevents werden durch diese eng begrenzte Korrektur nicht pauschal verschluckt.

# Vorhandene Lizenzlöschungen lassen den korrekten Bestandstest scheitern

WO: `test/whisper-build.test.mjs`, `the repository contains the complete notices for the pinned standalone Python release`.

Problem: Bereits vor den Teständerungen fehlen die 23 versionierten Lizenz-/Provenienzdateien im Arbeitsbaum. Der vorhandene Test erkennt dies korrekt. Deshalb scheitern sowohl der JS-Basislauf als auch der abschließende JS-Lauf; es handelt sich nicht um einen neu erzeugten Testfehler. Ein verkettetes `npm test` würde dadurch den anschließenden Rustlauf nicht erreichen.

Lösung: Bereits überarbeitet: Im beauftragten Folgedurchlauf wurden die 23 Lizenz-/Provenienzdateien bytegenau aus dem aktuellen HEAD wiederhergestellt. Der unveränderte Bestandstest besteht; `npm run check` erreicht und besteht nun den vollständigen JS- und Rustlauf. Der genaue Lizenzvergleich liegt unter `/tmp/pinefetch-test-followup-20261204/license-restoration.json`.

# Medienprüfungen meldeten Erfolg ohne ausgeführte Pipeline

WO: `src-tauri/src/history_media.rs`, `integration_playback_prepares_h264_aac_and_preserves_original_media` und `integration_audio_playback_supports_renamed_sources_without_changing_originals`; `src-tauri/src/local_open.rs`, `integration_ffprobe_accepted_script_audio_is_never_passed_to_a_launcher`; `src-tauri/src/ocr_tests.rs`, `integration_ocr_preview_matches_vfr_frames_with_a_nonzero_origin_and_detects_changed_sources`.

Problem: Fehlendes FFmpeg beziehungsweise ffprobe führte zu `eprintln!` und erfolgreichem `return`. Der Basislauf zählte diese Fälle deshalb als bestanden, obwohl insbesondere der gebündelte FFmpeg-Baum nur Platzhalter enthielt. Mehrere echte Medienkommandos hatten zusätzlich keine eigene Frist.

Lösung: Bereits überarbeitet: Die Pipelinefälle verwenden explizit verfügbare Hosttools oder `PINEFETCH_TEST_FFMPEG_DIR` und scheitern bei fehlenden Voraussetzungen. Bisher unbegrenzte Aufrufe nutzen den vorhandenen begrenzten Prozessrunner. Namen und Kommentare beschreiben die tatsächliche Medienprüfung; gebündelte Portabilität wird daraus nicht abgeleitet. Alle vier Fälle wurden jetzt tatsächlich ausgeführt und bestanden. Der durch `test_support::media_tool()` vollständig ersetzte lokale Import-Testresolver wurde als danach ungenutzte Hilfsfunktion entfernt; kein Testfall entfiel.

# HTTP-Fixture umging die dauerhafte Queueänderung

WO: `src-tauri/src/http_failure_tests.rs`, `LoopbackServer::exchange()` und neuer Fall `integration_loopback_queue_save_failure_preserves_state_and_retry_survives_restart`.

Problem: Die Loopbackfälle prüfen Authentifizierung und HTTP-Parsing real, setzten die Queue aber direkt unter dem Mutex und mit wiederverwendeten synthetischen IDs. Ein Queue-Speicherfehler oder Verlust nach Neustart konnte damit unentdeckt bleiben.

Lösung: Bereits überarbeitet: Die Fixture verwendet die vorhandenen Request-/Jobbuilder und `queue::enqueue_unique()`. Bereits ergänzt: Ein echter persistenter Store mit fehlschlagendem SQLite-Trigger. Erwartet werden HTTP 500, unveränderter Memory-/SQLitezustand, erhaltene Optionen und nach Entfernen des Triggers ein erfolgreicher Retry über erneutes Öffnen hinweg. Der Fall besteht. Native Events und automatischer Workerstart bleiben ausdrücklich außerhalb dieser HTTP-Servicegrenze.

# Subtitle-Completion fehlten reale Fehler vor und während des Commits

WO: `src-tauri/src/persistence_failure_tests.rs`, `integration_produced_subtitles_are_rechecked_before_completion_and_retry_after_repair` und `integration_subtitle_insert_failure_rolls_back_all_completion_rows_and_retries_after_reopen`.

Problem: Vorhandene Completion-Hooks belegen einzelne Rollbackpunkte, ersetzen aber weder eine veränderte oder fehlende Sidecardatei noch einen tatsächlichen SQL-Fehler beim Einfügen einer späteren Subtitlezeile. Ein partiell gespeicherter Abschluss konnte dadurch zu wenig abgesichert bleiben.

Lösung: Bereits ergänzt: Geänderte und verschwundene Subtitledateien vor dem Commit sowie ein injizierter Fehler beim zweiten Subtitleinsert. Die Fälle verlangen unveränderte Ausgabedateien und keinerlei teilweise gespeicherte History-/Transcript-/Caption-/Subtitlezeilen. Das vorbereitete Receipt bleibt ohne Historyverknüpfung in `output_ready` und wird erst nach erfolgreichem Retry vollständig abgeschlossen. Die gemeinsame Rollbackassertion berücksichtigt nun ebenfalls Subtitles. Beide neuen Fälle bestehen; Creatorrollback wird von diesen konkreten Payloads nicht geprüft.

# Verlorene CLI-Antwort war nicht gegen doppelte Mutation abgesichert

WO: `src-tauri/src/cli.rs`, neuer Test `integration_lost_cli_response_never_resends_a_mutating_command`.

Problem: Erfolgreiche Einzelzustellung und fachliche Fehlerantworten prüfen nicht den kritischen Zwischenzustand: Der Server hat `QueueAdd` bereits angenommen, schließt aber ohne Antwort. Ein automatisches erneutes Senden könnte dieselbe Mutation doppelt ausführen.

Lösung: Bereits ergänzt: Ein echter lokaler TCP-Endpunkt nimmt die Mutation an und verliert gezielt die erste Antwort. Der Client muss kontrolliert scheitern, genau eine autorisierte Mutation senden, keinen Appstart versuchen und keinen Startup-Lock hinterlassen. Die Fixture beobachtet auch einen unerlaubten zweiten Request und besitzt eine Frist. Der Test besteht.

# Angeblicher CLI-Größentest prüfte nur ungültiges JSON

WO: `src-tauri/tests/cli_process.rs`, präzisierter Fall `malformed_incomplete_and_large_invalid_responses_are_controlled_cli_failures`; `src-tauri/src/cli.rs`, neuer Test `integration_cli_frame_limit_counts_utf8_bytes_and_requires_the_final_newline`.

Problem: Die Binary-Fixture sendet etwas über 1 MiB beliebige `x`-Bytes. Das liegt unter der tatsächlichen 128-MiB-Antwortgrenze und belegt nur den Umgang mit ungültigem JSON. Der alte Name versprach zusätzlich eine geprüfte Größenüberschreitung.

Lösung: Bereits überarbeitet: Name und Kommentar beschreiben die große ungültige Antwort korrekt. Bereits ergänzt: Die echte begrenzte Lesefunktion wird über TCP mit kleinem Bytebudget geprüft: exakte Grenze akzeptiert, ein Byte darüber abgelehnt, UTF-8-Bytes statt Zeichen gezählt und fehlendes Abschlussnewline zurückgewiesen. So wird die relevante Grenze ohne 128-MiB-Testpayload ausgeführt. Beide Prüfgrenzen bestehen.

# Benannter Snapshotfall führte keinen Snapshot aus

WO: `test/event-failures.test.mjs`, `progress before a queue snapshot remains usable and malformed progress is harmless`.

Problem: Nach dem vorgezogenen Progressereignis setzte der Test den Job nur mit `updateJobState()` ein. Der benannte Konflikt mit `mergeQueueSnapshot()` wurde dadurch nicht geprüft.

Lösung: Bereits überarbeitet: Der Test führt tatsächlich den modernen Snapshotpfad mit Revision, Pending-, Active- und Interruptedfeldern aus. Er prüft erhaltenen aktuellen Fortschritt, Erstellungszeit, Jobstatus und Metadaten. Eine spätere Änderung des Snapshot-Merges kann den Test nun unabhängig vom reinen Jobupdate zum Scheitern bringen. Der Fall besteht.

# Asynchrone Controllerbesitzer waren nur teilweise geprüft

WO: `test/browser-import-view.test.mjs`, `concurrent overview reads share their request and a rejected read releases the retry` und `an unavailable native bridge leaves Browser Import unloaded without invoking it`; `test/history-transcription-jobs.test.mjs`, `concurrent status reads share their request and a failed read allows a fresh check` sowie `disposing before event registration settles releases its listener and ignores late events`; entsprechender Disposefall in `test/history-ocr-jobs.test.mjs`.

Problem: Parallele Reads und eine erst nach `dispose()` erfüllte Eventregistrierung können doppelte Anfragen oder verwaiste Listener erzeugen. Die bestehenden Erfolgsfälle belegen diese Besitzerwechsel nicht vollständig.

Lösung: Bereits ergänzt: Kontrollierte Promises für gemeinsame Reads, erneute Anfrage nach Reject und verspätete Unsubscribe-Freigabe. Die Tests verlangen genau eine gemeinsame Anfrage, anschließend möglichen Retry, freigegebenen Listener und keine Zustandsänderung durch spätere Events. Ein fehlender nativer Bridge führt zu keinen Requests. Die fünf zusätzlichen Controllerfälle bestehen mit den bereits vorhandenen Tests; es wurde keine neue Mockarchitektur eingeführt.

# AI-Fixture setzte den gültigen Transcripthash implizit voraus

WO: `test/history-ai.test.mjs`, `a transcript without a verified hash blocks both actions until an explicit reload restores it` und `a transcript completion during the first saved read triggers one current-source refresh`.

Problem: Die Setupfunktion ergänzt normalerweise automatisch einen Hash. Dadurch fehlen bisher ein explizit fehlender Hash bei vorhandenem Transcript und ein Transcriptabschluss, während der erste gespeicherte Read noch aussteht. Beides betrifft die tatsächliche Freigabe von Ask und Analyze.

Lösung: Bereits ergänzt: Ohne Hash dürfen beide Aktionen keinen Request senden. Nach Reload wird der aktuelle Hash tatsächlich übertragen. Ein Abschluss während des Erstreads löst genau einen anschließenden Quellenrefresh aus, aktiviert den Composer und erhält den Summaryinhalt und die bestehenden Messageknoten. Beide neuen Fälle und die vollständige AI-Unitsuite mit 35 Tests bestehen.

# UI-Assertions ließen falsche Statusanzeigen und Nebenwirkungen zu

WO: `test/history-transcription-ui.mjs`, Fehler-/Cancel-/Reloadabschnitte; `test/ux-audit-ui.mjs`, `download-action-errors` und `reference-import-folder`.

Problem: Nach einem Transkriptionsfehler genügte irgendein nichtleerer Statustext. Die Aufrufliste wurde beim Reload zurückgesetzt, weshalb abschließende Negativassertions verbotene Aktionen der ersten Session übersehen konnten. Daneben fehlten der erhaltene Ersatzdraft nach einer erfolgreichen alten Enqueueantwort und die konkret gewählten Nachverarbeitungsflags beim Reference-Import.

Lösung: Bereits überarbeitet: Konkrete Whisperfehlermeldung, leerer Transcripttext und erhaltene Controls werden nach Fehler/Cancel geprüft. Keine unerwünschten Download-/Summaryaufrufe müssen vor und nach Reload nachgewiesen sein. Bereits ergänzt: Ein erfolgreicher alter Enqueue darf den neuen Draft nicht überschreiben; der Reference-Import muss `transcribe:true` und `ocr:true` übertragen. Die vollständigen betroffenen Browserläufe bestehen in Chromium und WebKit.

# Debounce-Negativprüfungen warteten auf echte Zeit

WO: `test/design-system-ui.mjs`, neun bisherige `waitForTimeout(750)`-Aufrufe im späten Debounce-/Negativblock.

Problem: Eine feste reale Wartezeit kann unter Last enden, bevor ein fehlerhafter verzögerter Callback läuft. Die Assertion „kein Request“ kann dann zu früh bestehen. Außerdem verlängert jede solche Wartezeit den Lauf.

Lösung: Bereits überarbeitet: Die bereits installierte Playwright-Clock wird an diesen neun Stellen gezielt vorgezogen. Positive Zustandswartebedingungen bleiben bestehen. Die getesteten verzögerten Callbacks werden damit vor der Negativassertion fällig; zusätzliche Retries wurden nicht eingeführt. Der vollständige Design-Systemlauf einschließlich Unicodeintegration besteht.

# Pagination- und Budgettests konnten selbst unbegrenzt wachsen

WO: `src-tauri/src/history_archive_tests.rs`, `cursor_pages_keep_sqlite_order_with_ties_nulls_and_signed_64_bit_keys`, `cursor_navigation_does_not_repeat_or_skip_rows_after_inserts_and_deletions` und `account_cursor_keeps_exact_creator_case_platform_and_complete_results`; `src-tauri/src/tags_tests.rs`, `counts_derive_current_creator_ids_keep_unverified_separate_and_exclude_missing_identity`; `src-tauri/src/keyword_evidence.rs`, `every_saved_frame_is_pageable_with_fixed_ocr_time_and_stable_counts`; `src-tauri/src/ocr_tests.rs`, `repeated_frame_storage_hits_the_existing_limit_before_exceeding_it`.

Problem: Wiederholte Cursor oder ein ausbleibendes Speicherlimit konnten die Testloops unbegrenzt laufen lassen. Beim OCR-Budget wurde die obere Iterationsgrenze erst nach dem erwarteten Fehler geprüft. Der Evidencefall prüfte außerdem nur Gesamtzahl und letzten Zeitpunkt.

Lösung: Bereits überarbeitet: Cursor-/Offsetfortschritt, konsistente Seitenfelder und aus den bekannten Fixtures abgeleitete Obergrenzen werden während des Loops geprüft. Evidence vergleicht sämtliche erwarteten Zeitpunkte. Die vorhandene OCR-Iterationsgrenze steht vor weiterem Wachstum. Inhalt, Reihenfolge und Produktlimits wurden nicht gelockert. Die betroffenen Rustfälle bestehen.

# Vollständiger AI-Chunktransport wurde nur gezählt

WO: `src-tauri/src/codex.rs`, `integration_mock_long_transcript_processes_every_chunk_and_tail_without_summary_dependency`.

Problem: Anzahl der Chunkaufrufe und zweimal vorhandenes Ende belegen nicht, dass auch jeder mittlere Abschnitt übertragen wurde. Ein wiederholter statt eines ausgelassenen mittleren Chunks hätte dieselbe Anzahl und denselben Tailnachweis liefern können.

Lösung: Bereits überarbeitet: Der externe Mock protokolliert den SHA-256 der tatsächlich empfangenen Transcriptquelle. Der Test vergleicht die vollständige geordnete Folge für Chat und Summary mit allen erwarteten Chunks. Die übrigen Tail-/Ergebnisassertions bleiben erhalten. Der Fall besteht und prüft den realen Prozess-/Prompttransport, weiterhin keine echte Modellinferenz.

# Prompt-Injection-Testname versprach Modellresistenz

WO: `src-tauri/src/codex.rs`, jetzt `integration_mock_canonicalizes_insufficient_answer_for_untrusted_transcript`.

Problem: Der externe Mock liefert eine vorgegebene nicht unterstützte Antwort. Er kann deren sichere Kanonisierung und den Transport nicht vertrauenswürdigen Inhalts prüfen, aber nicht beweisen, dass ein tatsächliches Modell Prompt Injection widersteht.

Lösung: Bereits überarbeitet: Der Name beschreibt die tatsächlich ausgeführte Kanonisierung. Der sinnvolle Test und seine Assertions bleiben erhalten. Es wurde weder ein Live-Modellaufruf eingeführt noch eine Absicherung gelöscht. Echte Modellresistenz wird weiterhin nicht behauptet.

# Versionstest prüfte keine ungültige Version

WO: `src-tauri/src/social_insights.rs`, `invalid_metrics_statuses_and_versions_are_rejected`.

Problem: Trotz des Namens veränderte der Test nur Metriken und Status. Die vorhandene Versionslängenregel wurde in diesem Fall nicht ausgeführt.

Lösung: Bereits ergänzt: Leere und 65 Byte lange Versionswerte werden mit ansonsten gültigem Payload abgelehnt. Genau 64 Byte werden akzeptiert. Der positive Grenzfall verhindert, dass eine pauschale Ablehnung den Test erfüllt. Der Fall besteht.

# Rust-Testausführung hatte keinen eigenen Fehlervertragstest

WO: Neu `test/rust-runner.test.mjs`; geprüfter Runner `scripts/run-rust-tests.mjs`.

Problem: Der Runner besitzt sinnvolle Schutzprüfungen gegen leere oder unvollständige Läufe, aber keine direkte Absicherung seiner eigenen Discovery-, Tier- und Ergebnisentscheidungen. Ein dortiger Fehler könnte zahlreiche Tests auslassen und trotzdem Erfolg melden.

Lösung: Bereits ergänzt: 13 Nodeprüfungen führen den echten Runner mit isolierten Cargo-/Libtest-Prozessfixtures aus. Sie prüfen disjunkte Fast-/Integrationauswahl, dedizierte Testartefakte, exakte Argumente einschließlich `--include-ignored` sowie Fehler bei Compilation, fehlenden/unbekannten Artefakten, ungültiger Discovery, Duplikaten, leerer Auswahl und falschen Harness-Ergebnissen. Alle bestehen. Drei nur in temporären Kopien eingebrachte Fehler an Tierauswahl, leerer Auswahl und Ignored-Zählung lassen die jeweils zuständige Prüfung scheitern. Die Fixtures ersetzen die externe Toolgrenze; echte Rustausführung wird separat nachgewiesen.

# Windows-Reihenfolgevergleich akzeptierte eine fehlende Phase

WO: `test/tool-runtime-preparation.test.mjs`, `Windows preparation uses the shared staged publisher and defers stale-copy removal until success`.

Problem: Der bisherige Vergleich zweier `lastIndexOf()`-Werte bleibt wahr, wenn die komplette Whisperphase entfernt wird: Der rechte Index ist dann `-1`. Der statische Test kann damit gerade die fehlende Vorbereitung übersehen.

Lösung: Bereits überarbeitet: Vor dem Reihenfolgevergleich müssen Whisper-Skriptaufruf und Stale-Cleanup vorhanden sein. Eine kontrollierte temporäre Kopie ohne Whisperphase ließ den alten Test bestehen und den überarbeiteten Test scheitern; das unveränderte Skript besteht. Dies bleibt ausdrücklich ein statischer Vertragscheck, kein ausgeführter PowerShell-/Windowsnachweis.

# Native OCR-Prüfung wartete nicht durchgängig begrenzt auf Prozesse

WO: `scripts/test-ocr-native.mjs`, ffprobe-/otool-Aufrufe, Helperabschluss und `finally`; neuer Befehl `npm run test:ocr-native`.

Problem: Neben begrenzten Compile-/Frameoperationen existierten unbefristete Befehle und ein unbefristetes Warten nach stdin-Ende. Bei Fehlern wurde der Helper lediglich beendet und das Fixtureverzeichnis entfernt, ohne seinen vollständigen Abschluss abzuwarten.

Lösung: Bereits überarbeitet: Eigene Befehlsfristen, begrenztes Warten auf `close` und Kill-plus-Abwarten. Die Fixturebereinigung läuft in einem eigenen `finally` auch bei einem verworfenen Close-Promise. Ein absichtlich nicht schließender Helper bestätigt die Abschlussfrist, beendeten Kindprozess und entfernte Fixture; ein nicht ausführbarer Helper bestätigt Cleanup bei Spawnfehler. Antworttimeouts benennen die Start-/Framephase. Im Folgedurchlauf wurde ausschließlich das Framebudget an den bestehenden Produktvertrag aus `ocr.rs::RESPONSE_TIMEOUT` angeglichen: 120 Sekunden, ohne Retry; Startup-, Tool- und Abschlussfristen bleiben unverändert. Vision initialisiert die Erkennung erst nach dem Frameauftrag. Der echte isolierte Vision-/VFR-Smoke besteht. Der frühere unbeschriftete 30-Sekunden-Timeout beweist keinen Coldstart; seine genaue Ursache ist weiterhin nicht nachträglich bestimmbar.

# Vorhandene eigenständige Suiten fehlten in der CI-Ausführung

WO: `.github/workflows/quality.yml`; `test/history-ai-ui.mjs`, `test/history-transcription-ui.mjs`, `test/queue-restart-ui.mjs`, `test/social-browser.integration.mjs` und `scripts/test-ocr-native.mjs`.

Problem: Die Browser-CI führte Design-System, Settings, Tags, Local Import und UX-Regressionen aus. Die separaten AI-, Transkriptions- und Queue-Neustartfälle liefen nur manuell. Sie besitzen eigenständige Fehler-/Reload-/Lebenszyklusverträge, die der große Design-Systemlauf nicht gleichwertig abdeckt. Der bereits vorbereitete Social-Runtimebaum wurde im Buildjob zudem nicht für seine vorhandenen nativen Browser-/Relokationstests genutzt.

Lösung: Bereits ergänzt: Die drei bestehenden UI-Befehle und die neue Fehlerregressionssuite im Browserjob; native Socialprüfung nach `build:check`; begrenzter Vision-Smoke mit ausdrücklich bereitgestellten FFmpeg-Werkzeugen im Buildjob. Unicode bleibt über `checkUnicodeSearch()` im Design-Systemlauf erreichbar und wird nicht doppelt gestartet. Die lokalen Befehle wurden ausgeführt; ein neuer GitHub-Actions-Lauf wurde nicht ausgelöst. Die zwei roten Produktregressionen bleiben auch in CI sichtbar.

# Prüfumfang

Vollständig erfasst und statisch gegen ihre Produktpfade geprüft wurden die eigenen Node-Unitsuiten, eingebetteten Rusttests, Rust-Service-/Persistenz-/Prozesssuiten, CLI-Binarytests, Browserentrypoints, native Smokes, Testhelfer und Fixtures sowie npm-Befehle und CI. Die beiden reinen Messfälle mit `#[ignore]` bleiben erhalten und werden vom vorhandenen Rust-Runner durch `--include-ignored` ausdrücklich ausgeführt. Es wurde kein versehentliches `only` gefunden. Plattformbedingte Fälle bleiben von der Hostplattform abhängig; auf diesem macOS-Host meldeten die JS-/Rustläufe keine übersprungenen ausgewählten Tests. Die neue Runnerfixture verwendet POSIX-Shebangs und ist unter Windows ausdrücklich nicht ausführbar.

Der aktuelle Bestand umfasst 34 Node-Unitdateien, zehn UI-Module einschließlich des neuen Fehlerentrypoints und des importierten Unicodehelfers sowie zwei gesonderte Node-Integrationdateien. Der Rust-Runner entdeckt 493 ausführbare Fälle: 263 Fast- und 230 Integrationfälle, einschließlich fünf echter CLI-Binarytests. `npm test` umfasst JS und Rust, die UI-/Artifactprüfungen besitzen eigene Befehle. `test:fast` und `test:integration` sind Rust-/JS-Teilumfänge gemäß den bestehenden npm-Skripten, keine vollständigen nativen Appprüfungen.

| Ausgeführter Befehl / Bereich                                                                                                                                                                                                                                         | Ergebnis                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run test:js`, unveränderte Testbaseline                                                                                                                                                                                                                          | 281/282 bestanden; ein vorhandener Lizenzfehler                                                                                           |
| `npm run test:rust`, Testbaseline                                                                                                                                                                                                                                     | 488/488 gemeldet; die oben beschriebenen frühen Medien-Returns haben damals Prüfungen ausgelassen                                         |
| `npm run test:js`, nach Änderungen                                                                                                                                                                                                                                    | 301/302 bestanden; derselbe Lizenzfehler; keine Skips                                                                                     |
| `npm run test:rust`, nach allen Ruständerungen                                                                                                                                                                                                                        | 493/493 bestanden; keine ausgewählten Tests ignoriert                                                                                     |
| `node test/design-system-ui.mjs`, `node test/settings-ui.mjs`, `node test/tags-ui.mjs`, `node test/local-media-import-ui.mjs`, `node test/ux-audit-ui.mjs`, `node test/history-ai-ui.mjs`, `node test/history-transcription-ui.mjs`, `node test/queue-restart-ui.mjs` | Alle acht ursprünglichen Entrypoints bestanden; die drei danach veränderten UI-Suiten nochmals vollständig bestanden; Chromium und WebKit |
| `npm run test:frontend-failures`                                                                                                                                                                                                                                      | Zwei neue Produktregressionen jeweils in Chromium und WebKit fehlgeschlagen; Exit 1                                                       |
| `npm run test:social-browser`                                                                                                                                                                                                                                         | 7/7 bestanden, einschließlich kopierter Runtime mit gesperrtem Original und Prozessgruppenabbruch                                         |
| `npm run test:creator-subtitles`                                                                                                                                                                                                                                      | Bestanden mit echtem yt-dlp und ausschließlich lokalem HTTP-Fixture; keine Plattform-/Cookieabfrage                                       |
| `npm run test:ocr-native`                                                                                                                                                                                                                                             | Isolierter Vision-/Swift-Geometry-/VFR-Lauf bestanden; erster Antworttimeout separat oben festgehalten                                    |
| `npm run test:whisper-runtime`                                                                                                                                                                                                                                        | Nicht durchführbare Inferenz: Runtime enthält keinen `bin/python3.12`; Exit 1 vor Modelldownload                                          |
| `npm run check:versions`, `npm run lint:js`, `npm run lint:rust`, `npm run format:check:js`, `npm run format:check:rust`                                                                                                                                              | Bestanden                                                                                                                                 |
| Gezielte Runner-/Windowsfehler in temporären Kopien                                                                                                                                                                                                                   | Alle vier absichtlich eingebrachten Fehler erkannt; keine Produktdatei dafür verändert                                                    |

Aktuelle Nachprüfung nach der Produktkorrektur und Lizenzwiederherstellung:

| Befehl / Bereich                                                                           | Ergebnis im Folgedurchlauf                                                                                     |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `npm run check`                                                                            | Vollständig bestanden: 302/302 JS- und 493/493 Rusttests, Versionsabgleich, ESLint, Clippy und Formatprüfungen |
| Alle acht ursprünglichen UI-Entrypoints                                                    | Erneut vollständig bestanden in Chromium und WebKit                                                            |
| `npm run test:frontend-failures`                                                           | 22/22 bestanden: elf Fälle je Engine                                                                           |
| `npm run build:check`                                                                      | Release-Anwendung kompiliert und gelinkt                                                                       |
| `npm run test:social-browser`, `npm run test:creator-subtitles`, `npm run test:ocr-native` | Bestanden mit echten nativen Werkzeugen und isolierten Fixtures                                                |
| `npm run prepare:whisper-runtime`, `npm run test:whisper-runtime -- --keep`                | Bestanden; echte Relokation, Decode und Tiny-Inferenz unter Host-/Netzwerksperre                               |

Logs und maschinenlesbare Ergebnisse dieses Folgedurchlaufs liegen unter `/tmp/pinefetch-test-followup-20261204/`. Die frühere Tabelle dokumentiert den ursprünglichen Reviewstand und seine damals korrekt erkannten Fehler.

Erhalten wurden insbesondere die aussagekräftigen SQLite-Rollback-/Reopen-/Contentiontests, sichere Prozessgruppen-/Timeoutfälle, grenzübergreifende URLfixtures, explizite IPC-Weiterleitungsverträge, Medien-Leases sowie unabhängige Summary-/Chat- und Browserberechtigungsfälle. Es wurden keine Testfälle entfernt. Die kleine Entfernung des ersetzten Import-Testhelpers ist beim Medienbefund begründet.

Im Folgedurchlauf sind die beiden Frontendproduktfehler und der Lizenzbestand behoben. `npm run prepare:whisper-runtime` sowie `npm run test:whisper-runtime -- --keep` bestehen: echte verschobene Python-Runtime, PCM-Decode und CPU/int8-Tinyinferenz bei gesperrtem Netzwerk und gesperrten Hostverzeichnissen. Dabei wurden 105 Mach-O-Dateien geprüft; der Nachweis ist eine eingeschränkte Hostumgebung, keine frische OS-Installation. Evidenz: `/private/tmp/pinefetch-whisper-acceptance-DAqYfi/summary.json`.

Die abschließende native App-Abnahme wurde auf dem gemergten Implementierungsstand `95cbda5ae4a4adbf4cab0a98c5001c7190f8e530` ausgeführt. Verwendet wurde die daraus gebaute echte Tauri-App `src-tauri/target/debug/bundle/macos/PineFetch QA.app`, Version 3.2.3. Das Build-Overlay ändert ausschließlich Name und Identifier zu `com.pinefetch.test-audit-20261204`; dadurch verwendet die App eine eigene Datenbank und eigene Caches. Ausgabe und Testquellen liegen unter `/tmp/pinefetch-test-followup-20261204/`. Es gab keinen injizierten Tauri-Bridge und keine gemockten Download-/OCRantworten; die Bedienung erfolgte über die native Oberfläche, Accessibility und sichtbare Screenshots.

- Echte Metadaten von `https://www.youtube.com/watch?v=jNQXAC9IVRw`: „Me at the zoo“, jawed, 19 Sekunden. Derselbe öffentliche Clip wurde zusätzlich über `https://youtu.be/jNQXAC9IVRw` eingegeben; die beiden Linkformen wurden als Best-Video und MP3 eingereiht.
- Zwei wartende Jobs und Manual mode blieben über reguläres Beenden und erneutes Öffnen erhalten. Danach wurden beide Jobs über den Downloadbutton gestartet und sichtbar abgeschlossen.
- Die realen Dateien enthalten AV1/Opus in WebM beziehungsweise MP3, jeweils ungefähr 19 Sekunden. ffprobe liest beide erfolgreich; Dateigrößen und SHA-256 stimmen mit den gespeicherten Historywerten überein.
- Das heruntergeladene AV1-Video wurde in der App über eine erzeugte lokale H.264-Kompatibilitätskopie abgespielt. Sichtbares Bild, Wiedergabe bis zum Ende und der lokale Assetpfad wurden kontrolliert.
- Eine eigene zweisekündige QA-Videodatei wurde über den nativen Dateidialog als verwaltete Kopie mit aktivierter OCR importiert. Die Originaldatei bleibt erhalten und ist bytegleich mit der Kopie. Navigation während der Nachverarbeitung beendet den Job nicht. Vision erkannte „PineFetch QA local import“ in zwei Frames bei 0 und 1000 ms; der Klick auf den zweiten Frame setzte den Player auf eine Sekunde. Der OCR-Auftrag dauerte laut gespeicherten Start-/Endwerten rund 47,6 Sekunden und endete ohne Retry erfolgreich.
- Nach einem weiteren regulären Neustart sind drei Historyeinträge und beide OCR-Frames weiterhin vorhanden. Downloadordner und Manual mode bleiben gespeichert.
- Ein tatsächlich ungültiger YouTube-ID-Link zeigte `Error`. Der anschließende gültige Kurzlink lieferte wieder `Ready` mit den richtigen Metadaten, ohne Appneustart oder unbeabsichtigten Queueeintrag.
- Der Browser-Importserver wurde im QA-Profil deaktiviert. Das reguläre PineFetch-Profil wurde nicht geöffnet; seine vorher/nachher erfassten Datei-Metadaten bleiben unverändert. Persönliche Medien oder Zugangsdaten wurden nicht verwendet.

Maschinenlesbarer Nachweis mit Dateiprobes, Hashes, OCRframes, Buildbezug und manuellen UI-Beobachtungen: `/tmp/pinefetch-test-followup-20261204/native-app-acceptance.json`. Das war ein echter nativer Bedienungstest auf diesem Mac, kein Nachweis für sämtliche Plattformen oder jeden möglichen Eingabefall. Windows-/PowerShellausführung, ein signierter Installer, eine frische fremde OS-Installation und Live-Modellantworten von Codex wurden nicht geprüft. Die QA-App wurde zur Sichtprüfung offengelassen; die reguläre Installation wurde nicht ersetzt und kein Release veröffentlicht.

`CODE-REVIEW.md` wurde lesend aus seinem letzten vorhandenen Stand `9ed2c7e` berücksichtigt; im aktuellen Arbeitsbaum ist die Datei bereits entfernt. `UX-AUDIT.md` war nicht vorhanden. Rohlogs, Baselinezustand und temporäre Fehlernachweise liegen unter `/tmp/pinefetch-test-audit-20261204/`; fehlgeschlagene Whisper-Acceptance-Evidenz wurde vom vorhandenen Skript unter `/private/tmp/pinefetch-whisper-acceptance-mTz3tj/` erhalten.
