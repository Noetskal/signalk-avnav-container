# signalk-avnav-container

Signal K plugin that runs [AvNav](https://github.com/wellenvogel/avnav) in a
container (image [`xfreex/avnav-daily`](https://hub.docker.com/r/xfreex/avnav-daily)),
keeps it up to date and optionally connects it to Signal K.

## Requirements

- the plugin [signalk-container](https://github.com/dirkwa/signalk-container)
  1.24 or newer, installed and enabled
- Podman or Docker
- Node.js 22 or newer (current signalk-container releases need 24)

## Installation

### Signal K in a container (signalk-universal-installer)

Run on the host:

```bash
podman exec -w /home/node/.signalk signalk-server \
  npm install --allow-git=all https://github.com/Noetskal/signalk-avnav-container.git
podman restart signalk-server
```

npm may warn that an install script was blocked. That is harmless, the plugin
has already been built at that point. Run the same commands to update the plugin.

### Signal K directly on the host

```bash
cd ~/.signalk
npm install https://github.com/Noetskal/signalk-avnav-container.git
```

With npm 12 or newer, add `--allow-git=all`. Then restart Signal K.

### First start

Enable the plugin under *Server → Plugin Config → AvNav Daily Container*. The
first start downloads about 300 MB. AvNav then runs on port 8080. To open it from
other devices, enable *Bind to 0.0.0.0* or *Use host networking*.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| AvNav web port | `8080` | host port, bridge mode only |
| Expose OChartsNG port 8083 | off | needed for o-charts in bridge mode |
| Bind to 0.0.0.0 | off | reachable from other devices, bridge mode only |
| Use host networking | off | host mode; AvNav always uses 8080 and is reachable from other devices |
| AvNav data directory | `avnav-data` | relative to `~/.signalk/plugin-config-data/signalk-avnav-container/`, or absolute |
| Pass /dev to the container | off | for OchartsNG and external devices |
| AvNav image tag | `latest` | or a fixed build such as `20261112` |
| Update AvNav automatically | on | see below |

### Automatic updates

signalk-container checks shortly after the start, and then at its own interval
(set there, 24 hours by default), whether the chosen tag has a newer image, and
downloads it. This plugin then replaces the container. AvNav is unavailable for a
moment while that happens, also under way. Data and settings are kept. Without
internet, the installed version keeps running. If background update checks are
disabled in signalk-container, there are no automatic updates.

### Signal K handler

With *Manage Signal K handler* the plugin writes its settings to the
`<AVNSignalKHandler>` entry of `avnav_server.xml`, overriding what was set in
AvNav itself. AvNav is only restarted for this when something changes. The
previous file is kept as `backups/avnav_server.xml.bak`.

- Leave **Signal K host** empty for the Signal K server that runs this plugin. Its
  port is then detected as well.
- **Send data** needs the username and password of a Signal K user with write
  permission, because AvNav cannot read Signal K's credentials from inside its
  container. The password is stored in plain text in the plugin configuration
  and in `avnav_server.xml`.

### Data directory when Signal K runs in a container

The data directory must be on a host directory that is bind-mounted into the
Signal K container. The `~/.signalk` mount of signalk-universal-installer is fine.
Named volumes covering a parent directory do not work.

## Development

```bash
npm install
npm test
```

`src/handler.ts` edits `avnav_server.xml`, `src/index.ts` controls the container.

## License

MIT
