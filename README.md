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
first start downloads about 300 MB. Then set *Reachable from* to *Whole network*
to open AvNav from other devices, and press *Open AvNav*. AvNav is also listed
under *Webapps* in Signal K.

## Settings

The panel shows the state of AvNav, its version and its connection to Signal K,
and offers *Open AvNav*, *Update now* and *Show log*.

| Setting | Default | Meaning |
| --- | --- | --- |
| Reachable from | only this device | *Whole network* uses host networking with the fixed port 8080 (o-charts 8083); the other two choices use bridge networking |
| AvNav web port | `8080` | not with *Whole network (recommended)* |
| Open port 8083 | off | needed for o-charts, not with *Whole network (recommended)* |
| Set up by this plugin | off | connect AvNav to Signal K, see below |
| Update AvNav automatically | on | see below |
| Access to devices (/dev) | off | for o-charts, see below, and devices connected to AvNav |
| USB serial devices in AvNav | as set in AvNav | *Do not use* leaves them to other programs, see below |
| AvNav image tag | `latest` | or a fixed build such as `20261112` |
| AvNav data directory | `avnav-data` | relative to `~/.signalk/plugin-config-data/signalk-avnav-container/`, or absolute |

### Start and stop

AvNav keeps running while Signal K restarts or is stopped. To stop AvNav, disable
the plugin.

### Automatic updates

signalk-container checks shortly after the start, and then at its own interval
(set there, 24 hours by default), whether the chosen tag has a newer image, and
downloads it. This plugin then replaces the container. AvNav is unavailable for a
moment while that happens, also under way. Data and settings are kept. Without
internet, the installed version keeps running. If background update checks are
disabled in signalk-container, there are no automatic updates.

### Connection to Signal K

With *Set up by this plugin* the plugin writes its settings to the
`<AVNSignalKHandler>` entry of `avnav_server.xml`, overriding what was set in
AvNav itself. AvNav is only restarted for this when something changes. The
previous file is kept as `backups/avnav_server.xml.bak`.

- Leave **Signal K host** empty for the Signal K server that runs this plugin. Its
  port is then detected as well.
- If AIS, charts or position fail with `HTTP Error 401`, enable *Allow Readonly
  Access* under *Security → Settings* in Signal K. AvNav reads data without its
  login and only uses it for sending. Everyone on your network can then read
  Signal K data without logging in.
- **Send waypoints and alarms** needs the username and password of a Signal K user with write
  permission, because AvNav cannot read Signal K's credentials from inside its
  container. The password is stored in plain text in the plugin configuration
  and in `avnav_server.xml`, and AvNav's status API returns it to everyone who can
  open AvNav. Use a separate Signal K user instead of your admin account.

### o-charts and the USB dongle

1. Turn on *Access to devices (/dev)*. AvNav's o-charts plugin crashes again and
   again if it cannot see any USB devices, even without a dongle.
2. Without *Whole network (recommended)*, also turn on *Open port 8083*.
3. For a USB dongle, allow access to it on the host (not in a container):

   ```sh
   echo 'SUBSYSTEM=="usb", ATTR{idVendor}=="1547", ATTR{idProduct}=="1000", MODE="0666"' | sudo tee /etc/udev/rules.d/98-sglock.rules
   sudo udevadm control --reload-rules
   ```

   Then unplug the dongle and plug it in again. Without this rule only root may
   use the dongle, and o-charts reports that none is present.

While the dongle is plugged in, the panel shows whether AvNav may use it.

### Zigbee dongles and other USB serial devices

With *Access to devices (/dev)*, AvNav opens every USB serial device it finds and
tries to read NMEA data from it. A Zigbee dongle used by Zigbee2MQTT then stops
working. Set *USB serial devices in AvNav* to *Do not use* and save. The plugin turns off
the `<AVNUsbSerialReader>` entry of `avnav_server.xml` and restarts AvNav once. Then unplug
the Zigbee dongle, plug it in again and restart Zigbee2MQTT.

- An o-charts USB dongle keeps working, it is not a serial device.
- AvNav then also ignores a GPS or AIS receiver connected by USB. Connect it to
  Signal K instead.
- `allowUnknown="false"` in AvNav is not enough: up to image `20261112`, AvNav opens
  the devices nevertheless.

### Data directory when Signal K runs in a container

The data directory must be on a host directory that is bind-mounted into the
Signal K container. The `~/.signalk` mount of signalk-universal-installer is fine.
Named volumes covering a parent directory do not work.

## Development

```bash
npm install
npm test
```

`src/handler.ts` and `src/usbserial.ts` edit `avnav_server.xml`, `src/index.ts` controls the container and
`public/remoteEntry.js` is the configuration panel. `public/index.html` is the
entry under *Webapps* and forwards to AvNav.

## License

MIT. `public/icon.png` is the icon of
[AvNav](https://github.com/wellenvogel/avnav), Copyright (c) 2013-2016 Andreas
Vogel, also under the MIT License.
