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
first start downloads about 300 MB. Then press *Open AvNav*. AvNav is also listed
under *Webapps* in Signal K.

AvNav uses host networking and has no login: every device on your network can
open it.

## Settings

The panel shows the state of AvNav, its version and its connection to Signal K,
and offers *Open AvNav*, *Update now* and *Show log*.

| Setting | Default | Meaning |
| --- | --- | --- |
| Set up by this plugin | off | connect AvNav to Signal K, see below |
| Send waypoints | on | Signal K gets the waypoint AvNav is navigating to; this replaces a destination set in another app |
| Exchange alarms | on | in both directions |
| Sign in | username and password | or without a password, see below |
| Sync routes with Signal K | off | see below |
| o-charts | off | for o-charts and its USB dongle, see below |
| USB devices | none | the GPS, AIS and NMEA devices AvNav reads itself, see below |
| Update AvNav automatically | on | see below |
| AvNav version | newest | or a fixed build; the list comes from Docker Hub |
| AvNav web port | `8080` | o-charts always uses 8083 |
| AvNav data directory | `avnav-data` | relative to `~/.signalk/plugin-config-data/signalk-avnav-container/`, or absolute |

### Updating from a version before 0.10

Your settings are converted. What is different:

- AvNav is always reachable from the whole network. *Only this Signal K device* no
  longer exists.
- AvNav always connects to the Signal K server that runs this plugin.
- Position, instruments, AIS targets and charts are always read. Turning off AIS
  targets or charts made AvNav (up to image `20261112`) ask for them every second.
- The advanced connection settings are gone from the panel. AvNav keeps their
  values, and you can change them in AvNav.

### Start and stop

AvNav keeps running while Signal K restarts or is stopped. To stop AvNav, disable
the plugin.

### Automatic updates

signalk-container checks shortly after the start, and then at its own interval
(set there, 24 hours by default), whether the chosen tag has a newer image, and
downloads it. This plugin then replaces the container. AvNav is unavailable for a
moment while that happens, so the plugin waits while the boat is moving (speed over
ground above 1 kn). *Update now* does not wait. Data and settings are kept. Without
internet, the installed version keeps running. If background update checks are
disabled in signalk-container, there are no automatic updates.

### Connection to Signal K

With *Set up by this plugin* the plugin writes the settings of the panel to the
`<AVNSignalKHandler>` entry of `avnav_server.xml`. Everything else there, such as
priority or filters for notifications, can be changed in AvNav. AvNav is only
restarted when something changes. The previous file is kept as
`backups/avnav_server.xml.bak`.

- If AIS, charts or position fail with `HTTP Error 401`, enable *Allow Readonly
  Access* under *Security → Settings* in Signal K. AvNav reads data without its
  login and only uses it for sending. Everyone on your network can then read
  Signal K data without logging in.
- *With username and password*, sending waypoints and alarms needs a Signal K user
  with write permission, because AvNav cannot read Signal K's credentials from
  inside its container. The password is stored in plain text in the plugin
  configuration and in `avnav_server.xml`, and AvNav's status API returns it to
  everyone who can open AvNav. Use a separate Signal K user instead of your admin
  account.

### Signing in without a password

AvNav reads Signal K without a login and needs a username and password to send
anything. With *Sign in: Without a password* the plugin asks Signal K for access
instead:

1. Turn on *Set up by this plugin*, set *Sign in* to *Without a password*, and save.
2. Approve *AvNav* in Signal K under *Security → Access Requests*. The panel shows
   whether that worked.
3. If no other device reads Signal K without a login, turn off *Allow Readonly
   Access* under *Security → Settings*.

AvNav then talks to a small gateway in this plugin, which adds the access token.
It listens on this machine only, on port 3081 or the next free one, and
passes on just what AvNav's Signal K connection needs. The token is stored in
`plugin-config-data/signalk-avnav-container/access-token.json`, not in AvNav. To
withdraw it, remove the device under *Security → Devices*.

- AvNav itself has no login. Whoever can open AvNav sees its data and can also
  read vessel data, AIS targets, notifications and charts of Signal K through
  AvNav's built-in proxy, but not change anything in Signal K that way.
- The *SignalK* button inside AvNav points to the gateway and does not work.
- Going back to a password: change *Sign in* and enter username and password
  again.

### Route sync

With *Sync routes with Signal K* the plugin compares AvNav's routes with those in
Signal K every 15 seconds and copies what is new or changed. Signal K stores routes
with its built-in plugin *Resources Provider*, which has to be enabled.

- Nothing is deleted. A route deleted on one side stays on the other and does not
  come back; delete it on both sides to get rid of it.
- If a route was changed on both sides, the newer version wins. The older one is
  kept as a route named *… (old 2026-05-01)*.
- Renaming is not carried over. AvNav saves a renamed route as a new one.
- Position and name of the points are synced, plus the route name for new routes.
- The route AvNav is navigating by is not changed until navigation has ended.
- GPX files with several routes, tracks or waypoints are left out.

### o-charts and the USB dongle

1. Turn on *o-charts*. AvNav's o-charts plugin crashes again and again if it cannot
   see any USB devices, even without a dongle.
2. For a USB dongle, allow access to it on the host (not in a container):

   ```sh
   echo 'SUBSYSTEM=="usb", ATTR{idVendor}=="1547", ATTR{idProduct}=="1000", MODE="0666"' | sudo tee /etc/udev/rules.d/98-sglock.rules
   sudo udevadm control --reload-rules
   ```

   Then unplug the dongle and plug it in again. Without this rule only root may
   use the dongle, and o-charts reports that none is present.

While the dongle is plugged in, the panel shows whether AvNav may use it.

### USB devices

The panel lists the USB serial devices that are plugged in. AvNav only reads those
you choose, so a Zigbee dongle used by Zigbee2MQTT is left alone. Leave out devices
Signal K reads itself, too.

- Each chosen device gets its own `<AVNSerialReader>` in AvNav, which finds the baud
  rate itself. You can change its settings there. The device is recognized in every
  USB port.
- AvNav's `<AVNUsbSerialReader>`, which opens every device it finds, is turned off.
  `allowUnknown="false"` is not enough: up to image `20261112`, AvNav opens the
  devices nevertheless.
- After updating from a version before 0.10, AvNav may still open every device.
  The panel then says so; press *Choose devices* and save.
- If AvNav used a Zigbee dongle before, unplug it, plug it in again and restart
  Zigbee2MQTT.
- If Signal K runs in a container, the list needs signalk-container 1.30 or newer.

### Data directory when Signal K runs in a container

The data directory must be on a host directory that is bind-mounted into the
Signal K container. The `~/.signalk` mount of signalk-universal-installer is fine.
Named volumes covering a parent directory do not work.

## Development

```bash
npm install
npm test
```

`src/avnavconfig.ts` edits `avnav_server.xml`, `src/options.ts` converts settings of
earlier versions, `src/index.ts` controls the container and
`public/remoteEntry.js` is the configuration panel. `public/index.html` is the
entry under *Webapps* and forwards to AvNav.

## License

MIT. `public/icon.png` is the icon of
[AvNav](https://github.com/wellenvogel/avnav), Copyright (c) 2013-2016 Andreas
Vogel, also under the MIT License.
