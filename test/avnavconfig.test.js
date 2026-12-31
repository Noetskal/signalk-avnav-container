const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  hasHandler,
  updateConfigFile,
  updateHandlerXml,
  updatePortXml,
  updateUsbXml
} = require('../dist/avnavconfig.js');

const wrap = content => `<?xml version="1.0" ?><AVNServer>${content}</AVNServer>`;
const connection = { port: 3000, sendWp: true, alarms: true, userName: 'boat', password: '' };

test('sets values and keeps what can be changed in AvNav', () => {
  const xml = updateHandlerXml(
    wrap('<AVNSignalKHandler uuid="abc" priority="70" port="1" fetchAis="False"/>'),
    { ...connection, port: 3001 }
  );
  assert.match(xml, / uuid="abc" priority="70" port="3001" fetchAis="True"/);
  assert.match(xml, / decodeData="True"/);
  assert.doesNotMatch(xml, /period|legPaths|chartProxyMode/);
});

test('waypoints and alarms are independent', () => {
  const set = values => updateHandlerXml(wrap('<AVNSignalKHandler/>'), { ...connection, ...values });
  assert.match(set({ sendWp: false }), /sendData="True" sendWp="False" sendNotifications="True" receiveNotifications="True"/);
  assert.match(set({ alarms: false }), /sendData="True" sendWp="True" sendNotifications="False" receiveNotifications="False"/);
  assert.match(set({ sendWp: false, alarms: false }), /sendData="False"/);
});

test('a second run changes nothing, whatever the notation', () => {
  const options = { ...connection, password: `a'b"<&>$&` };
  const xml = updateHandlerXml(wrap('<AVNSignalKHandler/>'), options);
  assert.equal(updateHandlerXml(xml, options), xml);

  const other = xml.replace('enabled="True"', "enabled='true'").replace(/&#38;/g, '&amp;');
  assert.notEqual(other, xml);
  assert.equal(updateHandlerXml(other, options), other);
});

test('a password with $ characters stays intact, an empty one keeps the old', () => {
  const xml = updateHandlerXml(wrap('<AVNSignalKHandler/>'), { ...connection, password: "$'$`$1$$" });
  assert.ok(xml.includes(` password="$'$\`$1$$"`));
  assert.equal(updateHandlerXml(xml, connection), xml);
});

test('finds a handler with > in a value and a closing tag', () => {
  const xml = updateHandlerXml(wrap('<AVNSignalKHandler name="a>b"></AVNSignalKHandler>'), connection);
  assert.match(xml, /name="a&#62;b"/);
  assert.match(xml, /"><\/AVNSignalKHandler>/);
});

test('ignores commented-out handlers, rejects missing and duplicate ones', () => {
  const comment = '<!-- <AVNSignalKHandler port="1"/> -->';
  assert.equal(hasHandler(wrap(comment)), false);
  assert.ok(updateHandlerXml(wrap(`${comment}<AVNSignalKHandler/>`), connection).includes(comment));
  assert.throws(() => updateHandlerXml(wrap(''), connection), /found 0/);
  assert.throws(
    () => updateHandlerXml(wrap('<AVNSignalKHandler/><AVNSignalKHandler/>'), connection),
    /found 2/
  );
});

test('sets the port only if it differs', () => {
  const plain = wrap('<AVNHttpServer/>');
  assert.equal(updatePortXml(plain, 8080), plain);
  assert.equal(updatePortXml(wrap(''), 8080), wrap(''));
  assert.match(updatePortXml(plain, 8085), /<AVNHttpServer httpPort="8085"\/>/);
  assert.match(updatePortXml(wrap(''), 8085), /<AVNHttpServer httpPort="8085"\/>/);
});

test('USB: reads the chosen devices only', () => {
  const own = '<AVNSerialReader port="/dev/ttyAMA0"/>';
  const child = '<UsbDevice usbid="1-1:1.0" type="reader"/>';
  const xml = wrap(`<AVNUsbSerialReader maxDevices="5">${child}</AVNUsbSerialReader>${own}`);

  const two = updateUsbXml(xml, ['usb-A_B-if00', 'usb-C-if00-port0'], true);
  assert.ok(two.includes(`<AVNUsbSerialReader maxDevices="5" enabled="False">${child}</AVNUsbSerialReader>${own}`));
  assert.ok(two.includes('<AVNSerialReader name="A B" port="/dev/serial/by-id/usb-A_B-if00" baud="115200" minbaud="4800"/>'));
  assert.equal(updateUsbXml(two, ['usb-A_B-if00', 'usb-C-if00-port0'], true), two);

  // Changes made in AvNav stay, whatever way it writes the element.
  const changed = two.replace(/baud="115200" minbaud="4800"\/>/, 'baud="4800"></AVNSerialReader>');
  assert.equal(updateUsbXml(changed, ['usb-A_B-if00', 'usb-C-if00-port0'], true), changed);
  const none = updateUsbXml(changed, [], true);
  assert.doesNotMatch(none, /by-id/);
  assert.ok(none.includes(own));
});

test('USB: a missing reader is added turned off, but not without devices', () => {
  assert.match(updateUsbXml(wrap(''), [], true), /<AVNUsbSerialReader enabled="False"\/>/);
  assert.equal(updateUsbXml(wrap(''), [], false), wrap(''));
  assert.throws(() => updateUsbXml('<AVNServer>', [], true), /No <\/AVNServer>/);
});

test('writes file and backup', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'avnav-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  const file = path.join(dir, 'avnav_server.xml');
  const original = wrap('<AVNSignalKHandler/>');
  await fs.writeFile(file, original, { mode: 0o640 });

  await updateConfigFile(dir, xml => updateHandlerXml(xml, { ...connection, port: 3001 }));

  const backup = path.join(dir, 'backups', 'avnav_server.xml.bak');
  assert.match(await fs.readFile(file, 'utf8'), /port="3001"/);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  assert.equal(await fs.readFile(backup, 'utf8'), original);
  assert.equal((await fs.stat(backup)).mode & 0o777, 0o600);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['avnav_server.xml', 'backups']);
});
