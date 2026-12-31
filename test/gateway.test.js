const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const test = require('node:test');

const { openGateway } = require('../dist/gateway.js');

const listen = server =>
  new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function setup(t) {
  const seen = [];
  const signalk = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.setHeader('Set-Cookie', 'secret=1');
      res.end('{"ok":true}');
    });
  });
  signalk.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, headers: req.headers });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhello');
    socket.on('data', data => socket.write(data));
    socket.on('error', () => {});
  });
  const port = await freePort();
  const gateway = await openGateway(port, await listen(signalk), () => 'token');
  t.after(async () => {
    await gateway.close();
    signalk.closeAllConnections();
    signalk.close();
  });

  const request = (method, path, { body, ...headers } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, method, path, headers: { host: `localhost:${port}`, ...headers } },
        res => {
          let text = '';
          res.on('data', chunk => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        }
      );
      req.on('error', reject);
      req.end(body);
    });
  return { port, seen, request, gateway };
}

test('adds the token to what AvNav reads and writes', async t => {
  const { port, seen, request } = await setup(t);
  const reply = await request('GET', '/signalk/v1/api/vessels/self', { authorization: 'Bearer x', cookie: 'a=b' });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers['set-cookie'], undefined);
  assert.equal(seen[0].headers.authorization, 'Bearer token');
  assert.equal(seen[0].headers.cookie, undefined);
  assert.equal(seen[0].headers.host, `localhost:${port}`);

  await request('PUT', '/signalk/v2/api/notifications/1', { body: '{"a":1}' });
  assert.equal(seen[1].body, '{"a":1}');
});

test('answers the login itself', async t => {
  const { seen, request } = await setup(t);
  const reply = await request('POST', '/signalk/v1/auth/login', { body: '{}' });
  assert.ok(JSON.parse(reply.text).token);
  assert.equal(seen.length, 0);
});

test('keeps everything else closed', async t => {
  const { seen, request } = await setup(t);
  for (const [method, path, headers] of [
    ['GET', '/skServer/security/users'],
    ['GET', '/signalk/v1/api/vessels/../../../../skServer/security/users'],
    ['GET', '/signalk/v1/api/vessels/%2e%2e/%2e%2e/%2e%2e/%2e%2e/skServer/plugins'],
    ['GET', '/plugins/signalk-avnav-container/state'],
    ['GET', '/signalk/chart-tiles/cache/jobs'],
    ['POST', '/signalk/v2/api/notifications/mob'],
    ['PUT', '/signalk/v1/api/vessels/self/steering/rudderAngle'],
    ['GET', '/signalk/v1/api/vessels/self', { origin: 'http://example.com' }],
    ['GET', '/signalk/v1/api/vessels/self', { host: 'example.com' }]
  ]) {
    assert.equal((await request(method, path, headers)).status, 403, path);
  }
  assert.equal(seen.length, 0);
});

test('passes the stream on in both directions', async t => {
  const { port, seen } = await setup(t);
  const open = path =>
    new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1');
      let text = '';
      socket.on('data', data => {
        text += data;
        if (text.endsWith('hello')) socket.write('ping');
        if (/ping$|403/.test(text)) {
          resolve(text);
          socket.destroy();
        }
      });
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    });
  assert.match(await open('/signalk/v1/stream?subscribe=none&token=x'), /101[\s\S]*helloping$/);
  assert.equal(seen[0].url, '/signalk/v1/stream?subscribe=none');
  assert.equal(seen[0].headers.authorization, 'Bearer token');
  assert.match(await open('/other'), /403/);
});

test('ends open streams for a new token', async t => {
  const { port, gateway } = await setup(t);
  const socket = net.connect(port, '127.0.0.1');
  socket.write(`GET /signalk/v1/stream HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
  await new Promise(resolve => socket.once('data', resolve));
  const closed = new Promise(resolve => socket.once('close', resolve));
  gateway.dropStreams();
  await closed;
});

test('names the port if it is in use', async t => {
  const { port } = await setup(t);
  await assert.rejects(openGateway(port, 1, () => null), new RegExp(`Port ${port}`));
});
