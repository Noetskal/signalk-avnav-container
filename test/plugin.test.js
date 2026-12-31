const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const createPlugin = require('../dist/index.js');

async function setup(t, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'avnav-'));
  const calls = [];
  const self = {};
  const waiters = [];
  const report = kind => message => {
    if (/^(Starting|Downloading)/.test(message)) return;
    waiters.shift()?.({ kind, message });
  };
  const app = {
    debug() {},
    error() {},
    setPluginStatus: report('status'),
    setPluginError: report('error'),
    getDataDirPath: () => dir,
    getSelfPath: () => self.speed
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
    imageExists: async () => true,
    getState: async () => 'running',
    getLogs: async () => ['line'],
    execInContainer: async () => ({ stdout: 'locked\n' }),
    probeHostDevice: async () => ({ exists: true, nodes: ['usb-GPS-if00'] }),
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
  return { dir, self, calls, plugin, start, names: () => calls.map(([name]) => name) };
}

const CONFIG = '<AVNServer><AVNHttpServer httpPort="8080"/><AVNUsbSerialReader allowUnknown="true"/><AVNSignalKHandler/></AVNServer>';

/** Also returns functions that start with a configuration and read it. */
async function setupConfig(t, overrides) {
  const result = await setup(t, overrides);
  const file = path.join(result.dir, 'avnav-data', 'avnav_server.xml');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, CONFIG);
  return {
    ...result,
    read: () => fs.readFile(file, 'utf8'),
    restart: async options => {
      result.calls.length = 0;
      await result.plugin.stop({ reason: 'restart' });
      return result.start(options);
    }
  };
}

test('uses host networking and no devices by default', async t => {
  const { dir, calls, start } = await setup(t);
  assert.deepEqual(await start({}), { kind: 'status', message: 'AvNav running on port 8080' });
  assert.deepEqual(calls[0][1], {
    image: 'xfreex/avnav-daily',
    tag: 'latest',
    volumes: { '/var/lib/avnav': path.join(dir, 'avnav-data') },
    networkMode: 'host'
  });
});

test('another port is set in AvNav and taken back', async t => {
  const { start, restart, read, names } = await setupConfig(t);
  assert.equal((await start({ port: 8085 })).message, 'AvNav running on port 8085');
  assert.match(await read(), /httpPort="8085"/);
  await restart({});
  assert.equal(await read(), CONFIG);
  await restart({});
  assert.deepEqual(names(), ['ensureRunning']);
  assert.match((await restart({ port: 8083 })).message, /reserved for o-charts/);
});

test('AvNav only gets the chosen USB devices', async t => {
  const { calls, start, restart, read, names } = await setupConfig(t);
  const options = { usbDevices: ['usb-GPS-if00', '../../sda'] };
  await start(options);
  const config = calls[0][1];
  assert.equal(config.devices[0], '/dev');
  assert.deepEqual(config.env, { AVNAV_ADDSERIAL: '/dev/serial/by-id/usb-GPS-if00' });
  assert.match(await read(), /<AVNUsbSerialReader allowUnknown="true" enabled="False"\/>/);
  assert.match(await read(), /<AVNSerialReader name="GPS" port="\/dev\/serial\/by-id\/usb-GPS-if00"/);
  await restart(options);
  assert.deepEqual(names(), ['ensureRunning']);

  await restart({ ocharts: true });
  assert.equal(calls[0][1].env, undefined);
  assert.equal(calls[0][1].devices[0], '/dev');
  assert.doesNotMatch(await read(), /AVNSerialReader/);
});

test('settings from before 0.10 leave the USB devices as they are', async t => {
  const { calls, start, read, names } = await setupConfig(t);
  await start({ hostNetwork: true, passDev: true, port: 1 });
  assert.equal(calls[0][1].devices[0], '/dev');
  assert.deepEqual(names(), ['ensureRunning']);
  assert.equal(await read(), CONFIG);
});

test('connection: AvNav is only stopped when something changes', async t => {
  const { start, restart, read, names } = await setupConfig(t);
  const options = { handler: { manage: true, host: 'boat', port: 3000 } };
  process.env.PORT = '80';
  t.after(() => delete process.env.PORT);
  await start(options);
  assert.deepEqual(names(), ['ensureRunning', 'stop', 'start']);
  assert.match(await read(), / host="localhost" port="80"/);
  await restart(options);
  assert.deepEqual(names(), ['ensureRunning']);
});

test('without a password AvNav only knows the gateway', async t => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('not started');
  });
  // The first port is taken, so the next one has to be used.
  const blocker = require('node:http').createServer();
  await new Promise(resolve => blocker.once('error', resolve).listen(3081, '127.0.0.1', resolve));
  t.after(() => blocker.close());

  const { start, read } = await setupConfig(t);
  await start({
    accessRequest: true,
    handler: { manage: true, userName: 'admin', password: 'secret' }
  });
  const xml = await read();
  const port = Number(/host="localhost" port="(\d+)"/.exec(xml)[1]);
  assert.ok(port > 3081);
  assert.match(xml, /chartProxyMode="always"/);
  assert.doesNotMatch(xml, /secret|admin/);
  assert.equal(await fetchStatus(port), 403);
});

function fetchStatus(port) {
  return new Promise((resolve, reject) => {
    require('node:http')
      .get({ host: '127.0.0.1', port, path: '/' }, res => {
        res.resume();
        resolve(res.statusCode);
      })
      .on('error', reject);
  });
}

test('disabling during the start leaves no container running', async t => {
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

test('reports errors in the plugin status', async t => {
  const { start } = await setup(t, { getRuntime: () => null });
  const result = await start({});
  assert.equal(result.kind, 'error');
  assert.match(result.message, /Podman or Docker/);
});

test('reports a data directory the host cannot reach', async t => {
  const { start } = await setup(t, {
    resolveHostPath: async () => ({ source: 'volume', subPath: 'x' })
  });
  assert.match((await start({})).message, /bind-mount/);
});

test('updates after each check by the container manager', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = (lastSuccessfulCheckAt, updateAvailable = false) => ({
    lastSuccessfulCheckAt,
    updateAvailable
  });
  let last = result('stored', true);
  let registered = 0;
  const { self, names, calls, start, plugin } = await setup(t, {
    updates: {
      register: () => registered++,
      unregister: () => registered--,
      getLastResult: () => last,
      checkOne: async () => (last = result('refreshed'))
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

  // Check 1 without, check 2 with a reported update: exactly one call each.
  last = result('1');
  await minute();
  await minute();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1][1], { ...calls[0][1], autoUpdateOnFloatingTag: true });
  last = result('2', true);
  // Not under way; an old speed does not count.
  const now = new Date().toISOString();
  self.speed = { value: 3, timestamp: now };
  await minute();
  assert.equal(calls.length, 2);
  self.speed = { value: 3, timestamp: '2026-01-01T00:00:00Z' };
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

test('without automatic updates nothing is checked', async t => {
  let registered = false;
  const { start } = await setup(t, {
    updates: { register: () => (registered = true), unregister() {} }
  });
  await start({ autoUpdate: false });
  await new Promise(setImmediate);
  assert.equal(registered, false);
});

function routes(plugin) {
  const handlers = {};
  plugin.registerWithRouter({
    get: (path, handler) => (handlers[`GET ${path}`] = handler),
    post: (path, handler) => (handlers[`POST ${path}`] = handler)
  });
  return (route, json = true) =>
    new Promise(resolve => {
      let code = 200;
      const res = {
        status: value => ((code = value), res),
        json: body => resolve({ code, body })
      };
      handlers[route]({ is: () => json }, res);
    });
}

test('panel state shows AvNav without passing on the password', async t => {
  const answers = {
    '/api/version': { version: '20261112' },
    '/api/config/status': {
      handler: [
        {
          configname: 'AVNSignalKHandler',
          config: { password: 'secret' },
          info: { items: [{ name: 'main', status: 'NMEA', info: 'connected', x: 1 }] }
        },
        {
          configname: 'AVNPluginHandler',
          info: {
            items: [{ name: 'system-ochartsng', info: 'provider restarted with pid 400' }]
          }
        }
      ]
    }
  };
  t.mock.method(globalThis, 'fetch', async url =>
    Response.json(answers[new URL(url).pathname])
  );
  const { start, plugin } = await setupConfig(t);
  const request = routes(plugin);

  assert.equal((await request('GET /state')).body.enabled, false);
  await start({ port: 8085 });
  assert.deepEqual((await request('GET /state')).body, {
    enabled: true,
    text: 'AvNav running on port 8085',
    failed: false,
    container: 'running',
    port: 8085,
    version: '20261112',
    signalk: [{ name: 'main', status: 'NMEA', info: 'connected' }],
    ochartsFailing: true,
    dongle: 'locked',
    routes: null,
    access: null,
    updatesPaused: false,
    lastUpdateCheck: null
  });
  // This machine may have devices of its own.
  const { readdir } = fs;
  t.mock.method(fs, 'readdir', async (dir, ...rest) =>
    dir === '/dev/serial/by-id' ? [] : readdir(dir, ...rest)
  );
  assert.deepEqual((await request('GET /usb')).body, {
    devices: [{ id: 'usb-GPS-if00', title: 'GPS', radio: false }]
  });
  assert.deepEqual((await request('GET /log')).body, { lines: ['line'] });
  assert.deepEqual((await request('GET /webapp')).body, {
    port: 8085,
    ready: true,
    text: 'Waiting for AvNav'
  });
});

test('update from the panel', async t => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('not reachable');
  });
  const { start, plugin, calls } = await setup(t);
  const request = routes(plugin);

  assert.equal((await request('POST /update')).code, 503);
  await start({ autoUpdate: false });
  assert.equal((await request('POST /update', false)).code, 415);
  const { code, body } = await request('POST /update');
  assert.equal(code, 200);
  assert.equal(body.version, null);
  assert.equal(calls[1][1].autoUpdateOnFloatingTag, true);
});

test('AvNav keeps running when the server shuts down', async t => {
  const { start, plugin, names } = await setup(t);
  await start({});
  await plugin.stop({ reason: 'shutdown' });
  assert.deepEqual(names(), ['ensureRunning']);
});

test('starts AvNav again if an earlier stop still takes effect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let state = 'running';
  const { start, names } = await setup(t, { getState: async () => state });
  await start({ autoUpdate: false });
  await new Promise(setImmediate);
  state = 'stopped';
  t.mock.timers.tick(20_000);
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.deepEqual(names(), ['ensureRunning', 'ensureRunning']);
});

test('the panel gets converted settings and the versions', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json({
      results: ['latest', '20261106', '20261112', 'test'].map(name => ({ name }))
    });
  });
  const { plugin } = await setup(t);
  const request = routes(plugin);
  const { options, properties } = (await request('POST /settings')).body;
  assert.equal(options.ocharts, false);
  assert.equal(properties.port.default, 8080);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await request('GET /versions')).body, { versions: ['20261112', '20261106'] });
  }
  assert.equal(requests, 1);
});
