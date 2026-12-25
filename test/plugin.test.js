const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const createPlugin = require('../dist/index.js');

async function setup(t, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'avnav-'));
  const calls = [];
  const waiters = [];
  const report = kind => message => {
    if (message === 'Starting AvNav') return;
    waiters.shift()?.({ kind, message });
  };
  const app = {
    debug() {},
    error() {},
    setPluginStatus: report('status'),
    setPluginError: report('error'),
    getDataDirPath: () => dir
  };
  globalThis.__signalk_containerManager = {
    whenReady: async () => {},
    getRuntime: () => ({}),
    resolveHostPath: async source => ({ source, subPath: '' }),
    ensureRunning: async (name, config) => {
      calls.push(['ensureRunning', config]);
    },
    start: async () => void calls.push(['start']),
    stop: async () => void calls.push(['stop']),
    updates: {
      register: () => {},
      unregister: () => {},
      getLastResult: () => null
    },
    ...overrides
  };
  const plugin = createPlugin(app);
  t.after(async () => {
    await plugin.stop();
    delete globalThis.__signalk_containerManager;
    await fs.rm(dir, { recursive: true, force: true });
  });
  const start = options =>
    new Promise(resolve => {
      waiters.push(resolve);
      plugin.start(options);
    });
  return { dir, calls, plugin, start, names: () => calls.map(([name]) => name) };
}

test('Bridge-Modus veröffentlicht die Ports', async t => {
  const { dir, calls, start } = await setup(t);
  const result = await start({ port: 8085, bindAll: true, mapOchartsPort: true });
  assert.deepEqual(result, {
    kind: 'status',
    message: 'AvNav running on port 8085'
  });
  assert.deepEqual(calls[0][1], {
    image: 'xfreex/avnav-daily',
    tag: 'latest',
    volumes: { '/var/lib/avnav': path.join(dir, 'avnav-data') },
    ports: { '8080/tcp': '0.0.0.0:8085', '8083/tcp': '0.0.0.0:8083' }
  });
});

test('Host-Modus ohne Ports, mit Geräten', async t => {
  const { calls, start } = await setup(t);
  await start({ hostNetwork: true, passDev: true, imageTag: '20261112' });
  const config = calls[0][1];
  assert.equal(config.networkMode, 'host');
  assert.equal(config.ports, undefined);
  assert.equal(config.tag, '20261112');
  assert.deepEqual(config.devices, ['/dev']);
});

test('Handler: AvNav wird nur bei Änderungen angehalten', async t => {
  const { dir, calls, start, plugin, names } = await setup(t);
  const file = path.join(dir, 'avnav-data', 'avnav_server.xml');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, '<AVNServer><AVNSignalKHandler/></AVNServer>');

  // localhost wäre im Bridge-Modus der AvNav-Container selbst.
  const options = { handler: { manage: true, host: 'localhost', port: 3000 } };
  process.env.PORT = '80';
  t.after(() => delete process.env.PORT);
  await start(options);
  assert.deepEqual(names(), ['ensureRunning', 'stop', 'start']);
  assert.match(await fs.readFile(file, 'utf8'), /port="80" host="host.containers.internal"/);

  calls.length = 0;
  await plugin.stop({ reason: 'restart' });
  await start(options);
  assert.deepEqual(names(), ['ensureRunning']);
});

test('Deaktivieren während des Starts lässt keinen Container laufen', async t => {
  let release;
  const { plugin, names, calls } = await setup(t, {
    ensureRunning: () =>
      new Promise(resolve => {
        calls.push(['ensureRunning']);
        release = resolve;
      })
  });
  plugin.start({});
  while (!release) await new Promise(setImmediate);
  await plugin.stop({ reason: 'disable' });
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(names(), ['ensureRunning', 'stop', 'stop']);
});

test('meldet Fehler im Plugin-Status', async t => {
  const { start } = await setup(t, { getRuntime: () => null });
  const result = await start({});
  assert.equal(result.kind, 'error');
  assert.match(result.message, /Podman or Docker/);
});

test('meldet ein für den Host unerreichbares Datenverzeichnis', async t => {
  const { start } = await setup(t, {
    resolveHostPath: async () => ({ source: 'volume', subPath: 'x' })
  });
  assert.match((await start({})).message, /bind-mount/);
});

test('lässt nach jeder Prüfung des Container-Managers aktualisieren', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = (lastSuccessfulCheckAt, updateAvailable = false) => ({
    lastSuccessfulCheckAt,
    updateAvailable
  });
  let last = result('gespeichert', true);
  let registered = 0;
  const { names, calls, start, plugin } = await setup(t, {
    updates: {
      register: () => registered++,
      unregister: () => registered--,
      getLastResult: () => last,
      checkOne: async () => (last = result('aufgefrischt'))
    }
  });
  const minute = async () => {
    t.mock.timers.tick(60_000);
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  };

  await start({});
  await new Promise(setImmediate);
  assert.equal(registered, 1);
  await minute();
  assert.equal(calls.length, 1);

  // Prüfung 1 ohne, Prüfung 2 mit gemeldetem Update: je genau ein Aufruf.
  last = result('1');
  await minute();
  await minute();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1][1], { ...calls[0][1], autoUpdateOnFloatingTag: true });
  last = result('2', true);
  await minute();
  await minute();
  assert.deepEqual(names(), Array(3).fill('ensureRunning'));

  await plugin.stop({ reason: 'disable' });
  assert.equal(registered, 0);
  last = result('3', true);
  await minute();
  assert.equal(names().at(-1), 'stop');
  assert.equal(calls.length, 4);
});

test('ohne automatische Updates wird nicht geprüft', async t => {
  let registered = false;
  const { start } = await setup(t, {
    updates: { register: () => (registered = true), unregister() {} }
  });
  await start({ autoUpdate: false });
  await new Promise(setImmediate);
  assert.equal(registered, false);
});
