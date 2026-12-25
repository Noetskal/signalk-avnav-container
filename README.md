# signalk-avnav-container

Signal-K-Plugin, das [AvNav](https://github.com/wellenvogel/avnav) als Container
betreibt (Image [`xfreex/avnav-daily`](https://hub.docker.com/r/xfreex/avnav-daily))
und auf Wunsch die Verbindung von AvNav zu Signal K einrichtet.

## Voraussetzungen

- Node.js 22 oder neuer
- das Plugin [signalk-container](https://github.com/dirkwa/signalk-container)
  ab 1.24, installiert und aktiviert (bringt eigene Anforderungen an Node.js mit)
- Podman oder Docker

## Installation

```bash
cd ~/.signalk
npm install github:Noetskal/signalk-avnav-container
```

Danach Signal K neu starten und das Plugin unter *Server → Plugin Config →
AvNav Daily Container* aktivieren. AvNav läuft dann auf
`http://localhost:8080`; für andere Geräte *Bind to 0.0.0.0* einschalten.

## Einstellungen

| Einstellung | Standard | Bedeutung |
| --- | --- | --- |
| AvNav web port | `8080` | Port auf dem Host (nur Bridge-Modus) |
| Expose OChartsNG port 8083 | aus | nötig für o-charts im Bridge-Modus |
| Bind to 0.0.0.0 | aus | AvNav im Netzwerk erreichbar machen |
| Use host networking | aus | Host- statt Bridge-Modus, AvNav nutzt dann fest 8080 |
| AvNav data directory | `avnav-data` | relativ zu `~/.signalk/plugin-config-data/signalk-avnav-container/` oder absolut |
| Pass /dev to the container | aus | für OchartsNG und externe Geräte |
| AvNav image tag | `latest` | oder ein fester Stand, z. B. `20261112` |
| Update AvNav automatically | an | neue Images automatisch installieren, siehe unten |

### Automatische Updates

signalk-container prüft kurz nach dem Start und danach in seinem eigenen
Intervall (Einstellung dort, Standard 24 Stunden), ob es zum gewählten Tag ein
neues Image gibt, und lädt es herunter. Das Plugin tauscht den Container dann
aus; AvNav ist dabei kurz nicht erreichbar, auch unterwegs. Daten und
Einstellungen bleiben erhalten. Ohne Internet läuft der vorhandene Stand weiter.
Sind in signalk-container die Hintergrundprüfungen abgeschaltet, gibt es keine
automatischen Updates.

### Signal-K-Handler

Mit *Manage Signal K handler* schreibt das Plugin die Einstellungen in den
Eintrag `<AVNSignalKHandler>` der `avnav_server.xml`. Sie überschreiben dann, was
in AvNav selbst eingestellt wurde. AvNav wird dafür nur neu gestartet, wenn sich
etwas ändert. Der vorherige Stand liegt in `backups/avnav_server.xml.bak`.

- **Host** leer lassen, wenn Signal K auf demselben Rechner läuft.
- **Send data** braucht Benutzername und Passwort eines Signal-K-Benutzers mit
  Schreibrechten, denn AvNav kann im Container nicht auf die Anmeldedaten von
  Signal K zugreifen. Das Passwort steht im Klartext in der Plugin-Konfiguration
  und in der `avnav_server.xml`.

### Signal K im Container

Das Datenverzeichnis muss auf einem Host-Verzeichnis liegen, das in den
Signal-K-Container eingebunden ist (Bind-Mount). Benannte Volumes, die ein
übergeordnetes Verzeichnis abdecken, funktionieren nicht.

## Entwicklung

```bash
npm install
npm test
```

`src/handler.ts` bearbeitet die `avnav_server.xml`, `src/index.ts` steuert den
Container.

## Lizenz

MIT
