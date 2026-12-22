# Startseite: Was eine Schichtleitung aus den Zahlen ablesen kann

| Entscheidung | Datenbasis | Grenze der Aussage |
|---|---|---|
| Wo muss die Schicht zuerst nachsehen? | Regelbasierte Hinweise aus aktiven Tickets, Kapazitätsgrenzen und abgeschlossenen Wochen. Der Hinweis nennt den Auslöser. | „Ohne Kommentar“ bedeutet nicht „ohne Erstantwort“. Die Schwelle ist kein SLA. |
| In welcher Queue häufen sich alte Vorgänge? | Die bereits geladenen aktiven Tickets im gewählten Bereich, nach Ticket-Schlüssel dedupliziert. Sortiert nach Anzahl ab 48 Stunden, dann nach Volumen. | Alter seit Erstellung, nicht Zeit seit Eintritt in die Queue. Ein Ticket mit fehlendem oder künftigem Erstellzeitpunkt zählt zum Bestand, aber zu keiner Altersklasse. |
| Hält das Team mit dem Eingang Schritt? | Geschlossene und wiedereröffnete Tickets pro Kalenderwoche. Vergleich mit dem Eingang nur für die Gesamtsicht und abgedeckte Zeitfenster. | Es gibt keinen verlässlichen Eingang pro Team. Die laufende Woche ist unvollständig. |
| Muss Arbeit umverteilt werden? | Aktuelle Ticketlast und konfigurierte Kapazität; Antworten und Abschlüsse beziehen sich dagegen auf den gewählten Zeitraum. | In der Gesamtsicht sind nur Teamaggregate sinnvoll. Personen aus gemischten Teamsichten werden nur gezeigt, wenn die Leitung in allen beteiligten Teams berechtigt ist. |

**Quelle und Aktualität.** Die Live-Sicht verwendet den bestehenden serverseitigen `getSituation`-Cache (drei Minuten) und den Cache für aktive Tickets (zwei Minuten). Der Zeitstempel bezeichnet den Datenabruf, keine kontinuierliche Messung. Beim Umschalten des Berichtszeitraums ändern sich die Periodenkennzahlen, nicht der aktuelle Bestand. Der Abruf der Queue-Auswertung benötigt keine zusätzliche Anfrage an das Ticketsystem.

Ohne Live-Anbindung kann ein gespeicherter Einzelteam-Bericht oder ein explizit gekennzeichnetes Beispiel angezeigt werden. Ein solcher Bericht ist kein Ersatz für mehrere Teams. Bei einer Störung der konfigurierten Live-Quelle werden keine Beispielzahlen eingesetzt. Persönliche Report-Kacheln behalten ihre eigene Datenquelle und ihre eigenen Berechtigungen.
