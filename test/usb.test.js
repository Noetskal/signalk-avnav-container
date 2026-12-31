const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { deviceTitle, listDevices, validDevices } = require('../dist/usb.js');

test('readable titles', () => {
  assert.equal(deviceTitle('usb-u-blox_AG_GNSS_receiver-if00'), 'u-blox AG GNSS receiver');
  assert.equal(deviceTitle('usb-FTDI_FT232R_A50285BI-if00-port0'), 'FTDI FT232R A50285BI');
  assert.deepEqual(validDevices(['usb-b', '..', 'a/b', 'a,b', 'usb-a', 'usb-b']), ['usb-a', 'usb-b']);
});

test('asks the host only if nothing is visible here', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'avnav-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  const nodes = ['usb-ITead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_1-if00-port0'];
  const host = { probeHostDevice: async () => ({ exists: true, nodes }) };

  const [zigbee] = await listDevices(host, dir);
  assert.equal(zigbee.title, 'ITead Sonoff Zigbee 3.0 USB Dongle Plus 1');
  assert.equal(zigbee.radio, true);
  assert.deepEqual(await listDevices({ probeHostDevice: async () => ({ exists: false, nodes: [] }) }, dir), []);
  assert.equal(await listDevices({ probeHostDevice: async () => null }, dir), null);
  assert.equal(await listDevices({}, dir), null);

  await fs.writeFile(path.join(dir, 'usb-GPS-if00'), '');
  assert.deepEqual((await listDevices(host, dir)).map(({ id }) => id), ['usb-GPS-if00']);
});
