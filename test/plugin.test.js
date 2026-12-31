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
    if (/^(Starting|Downloading)/.test(message)) return;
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
    imageExists: async () => true,
    getState: async () => 'running',
    getLogs: async () => ['line'],
    execInContainer: async () => ({ stdout: 'locked\n' }),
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

test('bridge mode publishes the ports', async t => {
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

test('host mode without ports, with devices', async t => {
  const { calls, start } = await setup(t);
  await start({ hostNetwork: true, passDev: true, imageTag: '20261112' });
  const config = calls[0][1];
  assert.equal(config.networkMode, 'host');
  assert.equal(config.ports, undefined);
  assert.equal(config.tag, '20261112');
  assert.equal(config.devices[0], '/dev');
});

test('handler: AvNav is only stopped when something changes', async t => {
  const { dir, calls, start, plugin, names } = await setup(t);
  const file = path.join(dir, 'avnav-data', 'avnav_server.xml');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, '<AVNServer><AVNSignalKHandler/></AVNServer>');

  // In bridge mode localhost would be the AvNav container itself.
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

test('USB serial devices are left alone when set', async t => {
  const { dir, calls, start, plugin, names } = await setup(t);
  const file = path.join(dir, 'avnav-data', 'avnav_server.xml');
  await fs.mkdir(path.dirname(file));
  const original = '<AVNServer><AVNUsbSerialReader allowUnknown="true"/></AVNServer>';
  await fs.writeFile(file, original);

  await start({ passDev: true });
  assert.deepEqual(names(), ['ensureRunning']);
  assert.equal(await fs.readFile(file, 'utf8'), original);

  for (const expected of [['ensureRunning', 'stop', 'start'], ['ensureRunning']]) {
    calls.length = 0;
    await plugin.stop({ reason: 'restart' });
    await start({ passDev: true, usbSerial: 'off' });
    assert.deepEqual(names(), expected);
    assert.match(await fs.readFile(file, 'utf8'), /<AVNUsbSerialReader allowUnknown="true" enabled="False"\/>/);
  }
});

test('without a password AvNav only knows the gateway', async t => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('not started');
  });
  const { dir, start } = await setup(t);
  const file = path.join(dir, 'avnav-data', 'avnav_server.xml');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, '<AVNServer><AVNSignalKHandler password="old"/></AVNServer>');

  const gatewayPort = 20000 + (process.pid % 10000);
  // The host an earlier version of the plugin asked for.
  const handler = {
    manage: true,
    host: 'host.containers.internal',
    userName: 'admin',
    password: 'secret'
  };
  await start({ hostNetwork: true, accessRequest: true, gatewayPort, handler });
  const xml = await fs.readFile(file, 'utf8');
  assert.match(xml, new RegExp(`port="${gatewayPort}" host="localhost"`));
  assert.match(xml, /chartProxyMode="always"/);
  assert.doesNotMatch(xml, /old|secret|admin/);
  assert.equal((await fetchStatus(gatewayPort)), 403);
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
  const { names, calls, start, plugin } = await setup(t, {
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
  const { start, plugin } = await setup(t);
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
    lastUpdateCheck: null
  });
  assert.deepEqual((await request('GET /log')).body, { lines: ['line'] });
  assert.deepEqual((await request('GET /webapp')).body, {
    port: 8085,
    localOnly: true,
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
