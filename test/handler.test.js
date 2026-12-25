const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  hasHandler,
  updateHandlerFile,
  updateHandlerXml
} = require('../dist/handler.js');

const wrap = handler => `<?xml version="1.0" ?><AVNServer>${handler}</AVNServer>`;

test('setzt Werte und behält unbekannte Attribute', () => {
  const xml = updateHandlerXml(
    wrap('<AVNSignalKHandler uuid="abc" port="1"/>'),
    { port: 3001, fetchAis: false }
  );
  assert.match(xml, / uuid="abc"/);
  assert.match(xml, / port="3001"/);
  assert.match(xml, / fetchAis="False"/);
  assert.match(xml, / decodeData="True"/);
});

test('zweiter Lauf ändert nichts, auch bei anderer Schreibweise', () => {
  const options = { password: `a'b"<&>$&`, notifyBlackList: "it's" };
  const xml = updateHandlerXml(wrap('<AVNSignalKHandler/>'), options);
  assert.equal(updateHandlerXml(xml, options), xml);

  const other = xml.replace('enabled="True"', 'enabled="true"').replace(/&#38;/g, '&amp;');
  assert.notEqual(other, xml);
  assert.equal(updateHandlerXml(other, options), other);
});

test('Passwort mit $-Zeichen bleibt unverfälscht', () => {
  const xml = updateHandlerXml(wrap('<AVNSignalKHandler/>'), {
    password: "$'$`$1$$"
  });
  assert.ok(xml.includes(` password="$'$\`$1$$"`));
});

test('leeres Passwort und leerer Name bleiben erhalten', () => {
  const xml = updateHandlerXml(
    wrap('<AVNSignalKHandler name="boot" password="geheim"/>'),
    { name: '', password: '' }
  );
  assert.match(xml, / name="boot" password="geheim"/);
});

test('erkennt Handler mit > im Wert und mit schließendem Tag', () => {
  const xml = updateHandlerXml(
    wrap('<AVNSignalKHandler name="a>b"></AVNSignalKHandler>'),
    {}
  );
  assert.match(xml, /name="a&#62;b"/);
  assert.match(xml, /"><\/AVNSignalKHandler>/);
});

test('ignoriert auskommentierte Handler', () => {
  const comment = '<!-- <AVNSignalKHandler port="1"/> -->';
  assert.equal(hasHandler(wrap(comment)), false);
  assert.ok(
    updateHandlerXml(wrap(`${comment}<AVNSignalKHandler/>`), {}).includes(comment)
  );
});

test('lehnt fehlende, doppelte und ungültige Angaben ab', () => {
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

test('schreibt Datei und Sicherung', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'avnav-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  const file = path.join(dir, 'avnav_server.xml');
  const original = wrap('<AVNSignalKHandler/>');
  await fs.writeFile(file, original, { mode: 0o640 });

  await updateHandlerFile(dir, { port: 3001 });

  const backup = path.join(dir, 'backups', 'avnav_server.xml.bak');
  assert.match(await fs.readFile(file, 'utf8'), /port="3001"/);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  assert.equal(await fs.readFile(backup, 'utf8'), original);
  assert.equal((await fs.stat(backup)).mode & 0o777, 0o600);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['avnav_server.xml', 'backups']);
});
