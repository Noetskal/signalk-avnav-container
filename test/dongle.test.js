const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { dongleCommand, parseDongle } = require('../dist/dongle.js');

/** Builds a sysfs and a device tree, and runs the check on them. */
function check(t, { vendor = '1547', mode } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sysfs = path.join(dir, 'devices');
  const nodes = path.join(dir, 'usb');
  // Interfaces such as 1-2:1.0 have no idVendor.
  fs.mkdirSync(path.join(sysfs, '1-2:1.0'), { recursive: true });
  const device = path.join(sysfs, '1-2');
  fs.mkdirSync(device);
  const values = { idVendor: vendor, idProduct: '1000', busnum: '1', devnum: '12' };
  for (const [name, value] of Object.entries(values)) {
    fs.writeFileSync(path.join(device, name), `${value}\n`);
  }
  if (mode === 'directory') {
    fs.mkdirSync(path.join(nodes, '001', '012'), { recursive: true });
  } else if (mode) {
    fs.mkdirSync(path.join(nodes, '001'), { recursive: true });
    fs.writeFileSync(path.join(nodes, '001', '012'), '');
  }
  const [command, ...args] = dongleCommand(sysfs, nodes);
  return parseDongle(execFileSync(command, args, { encoding: 'utf8' }));
}

test('recognizes the state of the dongle', t => {
  assert.equal(check(t, { vendor: '1d6b' }), 'none');
  assert.equal(check(t), 'hidden');
  assert.equal(check(t, { mode: 'file' }), 'ready');
  // A directory cannot be opened for writing, not even by root.
  assert.equal(check(t, { mode: 'directory' }), 'locked');
});

test('is unknown without USB information', () => {
  const [command, ...args] = dongleCommand('/nonexistent');
  assert.equal(parseDongle(execFileSync(command, args, { encoding: 'utf8' })), null);
});
