const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { Access } = require('../dist/access.js');

/** Answers like Signal K; `server` can be changed during the test. */
async function setup(t, server) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'access-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, { method, headers = {}, body } = {}) => {
    const { pathname } = new URL(url);
    if (pathname === '/skServer/loginStatus') {
      const known = server.valid && headers.Authorization === `Bearer ${server.valid}`;
      return Response.json({
        authenticationRequired: server.security ?? true,
        readOnlyAccess: false,
        status: known ? 'loggedIn' : 'notLoggedIn',
        userLevel: known ? (server.level ?? 'readwrite') : undefined
      });
    }
    if (method === 'POST') {
      posts.push(JSON.parse(body));
      if (server.blocked) return Response.json({ state: 'COMPLETED' }, { status: 403 });
      return Response.json({ state: 'PENDING', requestId: 'r1' }, { status: 202 });
    }
    assert.equal(pathname, '/signalk/v1/requests/r1');
    return Response.json(server.decision ?? { state: 'PENDING', requestId: 'r1' });
  });
  const access = new Access(dir, () => {});
  /** One round of the loop, as after a start of the plugin. */
  const round = async (instance = access) => {
    const abort = new AbortController();
    const running = instance.run('http://sk', abort.signal).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 30));
    abort.abort();
    await running;
    return instance.info.state;
  };
  return { dir, access, round, posts };
}

test('asks once, keeps the token and notices when it is revoked', async t => {
  const server = {};
  const { dir, access, round, posts } = await setup(t, server);
  assert.equal(await round(), 'pending');
  assert.equal(await round(), 'pending');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].permissions, 'readwrite');

  server.decision = { state: 'COMPLETED', accessRequest: { permission: 'APPROVED', token: 't1' } };
  server.valid = 't1';
  assert.equal(await round(), 'approved');
  assert.equal(access.token, 't1');
  const file = path.join(dir, 'access-token.json');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  // After a restart of Signal K.
  const next = new Access(dir, () => {});
  assert.equal(await round(next), 'approved');
  assert.equal(posts.length, 1);

  server.level = 'readonly';
  assert.equal(await round(next), 'readonly');

  server.valid = null;
  server.decision = undefined;
  assert.equal(await round(next), 'pending');
  assert.equal(next.token, null);
  await assert.rejects(fs.stat(file));
});

test('reports a refusal, blocked requests and missing security', async t => {
  const server = {};
  const { round, posts } = await setup(t, server);
  await round();
  server.decision = { state: 'COMPLETED', accessRequest: { permission: 'DENIED' } };
  assert.equal(await round(), 'denied');
  // Saving the settings starts the plugin again, which asks again.
  assert.equal(await round(), 'pending');
  assert.equal(posts.length, 2);

  server.decision = { state: 'COMPLETED', accessRequest: { permission: 'DENIED' } };
  await round();
  server.blocked = true;
  assert.equal(await round(), 'blocked');
  server.security = false;
  assert.equal(await round(), 'unsecured');
});
