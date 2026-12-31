const assert = require('node:assert/strict');
const test = require('node:test');

const { updateUsbSerialXml } = require('../dist/usbserial.js');

const wrap = content => `<AVNServer>\n${content}\n</AVNServer>\n`;

test('turns the reader off and on again, keeping everything else', () => {
  const devices = '<!-- <UsbDevice/> --><UsbDevice usbid="1-1:1.0" type="reader"/>';
  const xml = wrap(`<AVNUsbSerialReader maxDevices="5"\n baud="38400">${devices}</AVNUsbSerialReader>`);
  const off = updateUsbSerialXml(xml, 'off');
  assert.equal(off, xml.replace('"38400"', '"38400" enabled="False"'));
  assert.equal(updateUsbSerialXml(off, 'off'), off);
  assert.equal(updateUsbSerialXml(off, 'on'), off.replace('False', 'True'));
  assert.equal(updateUsbSerialXml(off, 'keep'), off);
});

test('changes nothing if the value already fits, whatever the notation', () => {
  const plain = wrap('<AVNUsbSerialReader/>');
  assert.equal(updateUsbSerialXml(plain, 'on'), plain);
  const off = wrap("<AVNUsbSerialReader enabled='false' />");
  assert.equal(updateUsbSerialXml(off, 'off'), off);
  assert.equal(updateUsbSerialXml(off, 'on'), wrap('<AVNUsbSerialReader enabled="True" />'));
});

test('adds a missing reader and ignores commented-out ones', () => {
  const comment = '<!-- <AVNUsbSerialReader enabled="true"/> -->';
  assert.equal(
    updateUsbSerialXml(wrap(comment), 'off'),
    wrap(`${comment}\n<AVNUsbSerialReader enabled="False"/>`)
  );
  assert.throws(() => updateUsbSerialXml('<AVNServer>', 'off'), /No <\/AVNServer>/);
});
