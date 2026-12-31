const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  hasHandler,
  updateConfigFile,
  updateHandlerXml
} = require('../dist/handler.js');

const wrap = handler => `<?xml version="1.0" ?><AVNServer>${handler}</AVNServer>`;

test('sets values and keeps unknown attributes', () => {
  const xml = updateHandlerXml(
    wrap('<AVNSignalKHandler uuid="abc" port="1"/>'),
    { port: 3001, fetchAis: false }
  );
  assert.match(xml, / uuid="abc"/);
  assert.match(xml, / port="3001"/);
  assert.match(xml, / fetchAis="False"/);
  assert.match(xml, / decodeData="True"/);
});

test('a second run changes nothing, whatever the notation', () => {
  const options = { password: `a'b"<&>$&`, notifyBlackList: "it's" };
  const xml = updateHandlerXml(wrap('<AVNSignalKHandler/>'), options);
  assert.equal(updateHandlerXml(xml, options), xml);

  const other = xml.replace('enabled="True"', 'enabled="true"').replace(/&#38;/g, '&amp;');
  assert.notEqual(other, xml);
  assert.equal(updateHandlerXml(other, options), other);
});

test('a password with $ characters stays intact', () => {
  const xml = updateHandlerXml(wrap('<AVNSignalKHandler/>'), {
    password: "$'$`$1$$"
  });
  assert.ok(xml.includes(` password="$'$\`$1$$"`));
});

test('an empty password or name keeps the existing one', () => {
  const xml = updateHandlerXml(
    wrap('<AVNSignalKHandler name="boot" password="secret"/>'),
    { name: '', password: '' }
  );
  assert.match(xml, / name="boot" password="secret"/);
});

test('finds a handler with > in a value and a closing tag', () => {
  const xml = updateHandlerXml(
    wrap('<AVNSignalKHandler name="a>b"></AVNSignalKHandler>'),
    {}
  );
  assert.match(xml, /name="a&#62;b"/);
  assert.match(xml, /"><\/AVNSignalKHandler>/);
});

test('ignores commented-out handlers', () => {
  const comment = '<!-- <AVNSignalKHandler port="1"/> -->';
  assert.equal(hasHandler(wrap(comment)), false);
  assert.ok(
    updateHandlerXml(wrap(`${comment}<AVNSignalKHandler/>`), {}).includes(comment)
  );
});

test('rejects missing, duplicate and invalid input', () => {
  assert.throws(() => updateHandlerXml(wrap(''), {}), /found 0/);
  assert.throws(
    () => updateHandlerXml(wrap('<AVNSignalKHandler/><AVNSignalKHandler/>'), {}),
    /found 2/
  );
  assert.throws(
    () => updateHandlerXml(wrap('<AVNSignalKHandler/>'), { port: 'x' }),
    /"port"/
  );
});

test('writes file and backup', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'avnav-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  const file = path.join(dir, 'avnav_server.xml');
  const original = wrap('<AVNSignalKHandler/>');
  await fs.writeFile(file, original, { mode: 0o640 });

  await updateConfigFile(dir, xml => updateHandlerXml(xml, { port: 3001 }));

  const backup = path.join(dir, 'backups', 'avnav_server.xml.bak');
  assert.match(await fs.readFile(file, 'utf8'), /port="3001"/);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  assert.equal(await fs.readFile(backup, 'utf8'), original);
  assert.equal((await fs.stat(backup)).mode & 0o777, 0o600);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['avnav_server.xml', 'backups']);
});
