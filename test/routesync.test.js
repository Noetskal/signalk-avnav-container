const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { fromResource, parseGpx, toGpx, toResource } = require('../dist/route.js');
const { RouteSync } = require('../dist/routesync.js');

const points = (...lats) => lats.map(lat => ({ lat, lon: 10.5, name: `P${lat}` }));

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'routes-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const routes = path.join(dir, 'routes');
  await fs.mkdir(routes);
  const resources = {};
  const api = {
    listResources: async () => structuredClone(resources),
    setResource: async (_type, id, data) => {
      resources[id] = { ...data, timestamp: new Date().toISOString(), $source: 'x' };
    }
  };
  const create = () => new RouteSync(routes, dir, api);
  const sync = create();
  return {
    resources,
    create,
    sync: () => sync.sync(),
    files: async () => (await fs.readdir(routes)).filter(name => name.endsWith('.gpx')).sort(),
    read: async name => parseGpx(await fs.readFile(path.join(routes, `${name}.gpx`), 'utf8')),
    write: async (name, content, time) => {
      const file = path.join(routes, `${name}.gpx`);
      await fs.writeFile(file, typeof content === 'string' ? content : toGpx(name, content));
      if (time) await fs.utimes(file, time, time);
    },
    leg: value => fs.writeFile(path.join(routes, 'currentLeg.json'), JSON.stringify(value)),
    remove: name => fs.rm(path.join(routes, `${name}.gpx`)),
    /** Changes a route in Signal K. */
    put: (id, name, value, timestamp = new Date().toISOString()) => {
      resources[id] = { ...toResource(name, value, resources[id]), timestamp };
    }
  };
}

test('reads GPX files and skips what is more than one route', () => {
  const name = `A & "B" <c>`;
  const route = [{ lat: 54.1, lon: 10.1, name }, { lat: -1, lon: -2.5, name: '' }];
  assert.deepEqual(parseGpx(toGpx('x', route)), route);
  assert.deepEqual(
    parseGpx(`<gpx xmlns="x"><rte><!-- <rtept lat="1" lon="1"/> --><rtept lon='2' lat='1'/>
      <rtept lat="3" lon="4"><ele>1</ele><name><![CDATA[a<b]]></name></rtept></rte></gpx>`),
    [{ lat: 1, lon: 2, name: '' }, { lat: 3, lon: 4, name: 'a<b' }]
  );
  const rte = '<rte><rtept lat="1" lon="1"/><rtept lat="2" lon="1"/></rte>';
  assert.ok(parseGpx(`<gpx>${rte}</gpx>`));
  for (const other of [
    `<gpx>${rte}${rte}</gpx>`,
    `<gpx>${rte}<trk><name>t</name></trk></gpx>`,
    '<gpx><rte><rtept lat="1" lon="1"/></rte></gpx>',
    '<gpx><rte><rtept lat="1" lon="1"/><rtept lat="" lon="1"/></rte></gpx>',
    '<gpx><rte><rtept lat="1" lon="1"/><rtept lat="95" lon="1"/></rte></gpx>',
    ''
  ]) {
    assert.equal(parseGpx(other), null, other);
  }
});

test('keeps what only Signal K knows', () => {
  const existing = toResource('Kiel', points(54, 55));
  existing.description = 'nice';
  existing.feature.properties.coordinatesMeta[0].note = 'buoy';
  const next = toResource('file', points(54, 56), existing);
  assert.equal(next.name, 'Kiel');
  assert.equal(next.description, 'nice');
  assert.deepEqual(next.feature.properties.coordinatesMeta, [{ name: 'P54', note: 'buoy' }, { name: 'P56' }]);
  assert.ok(Math.abs(next.distance - 2 * 111195) < 10);
});

test('copies new routes and later changes in both directions', async t => {
  const s = await setup(t);
  await s.write('From AvNav', points(54, 55));
  s.put('id-1', 'From: Signal/K', points(50, 51));
  assert.deepEqual(await s.sync(), { synced: 2, problems: [] });
  assert.deepEqual(await s.files(), ['From AvNav.gpx', 'From Signal K.gpx']);
  assert.deepEqual(await s.read('From Signal K'), points(50, 51));
  const [id] = Object.keys(s.resources).filter(key => key !== 'id-1');
  assert.equal(s.resources[id].name, 'From AvNav');

  await s.write('From AvNav', points(54, 56));
  s.put('id-1', 'From: Signal/K', points(50, 52));
  await s.sync();
  assert.deepEqual(fromResource(s.resources[id]), points(54, 56));
  assert.deepEqual(await s.read('From Signal K'), points(50, 52));

  // Also after a restart nothing is copied again.
  await s.create().sync();
  assert.equal((await s.files()).length, 2);
  assert.equal(Object.keys(s.resources).length, 2);
});

test('keeps the older version if both sides changed', async t => {
  const s = await setup(t);
  await s.write('Kiel', points(1, 2));
  await s.sync();
  const [id] = Object.keys(s.resources);

  await s.write('Kiel', points(1, 3), new Date('2026-05-01'));
  s.put(id, 'Kiel', points(1, 4), '2026-05-02T00:00:00Z');
  await s.sync();
  assert.deepEqual(await s.read('Kiel'), points(1, 4));
  assert.deepEqual(await s.read('Kiel (old 2026-05-01)'), points(1, 3));

  await s.write('Kiel', points(1, 5), new Date('2026-05-04'));
  s.put(id, 'Kiel', points(1, 6), '2026-05-01T00:00:00Z');
  await s.sync();
  assert.deepEqual(fromResource(s.resources[id]), points(1, 5));
  assert.deepEqual(await s.read('Kiel (old 2026-05-01) (2)'), points(1, 6));

  await s.sync();
  assert.equal(Object.keys(s.resources).length, 3);
});

test('neither deletes nor restores routes', async t => {
  const s = await setup(t);
  await s.write('A', points(1, 2));
  await s.write('B', points(3, 4));
  await s.sync();
  const byName = name => Object.keys(s.resources).find(id => s.resources[id].name === name);
  await s.remove('A');
  delete s.resources[byName('B')];
  await s.sync();
  await s.create().sync();
  assert.deepEqual(await s.files(), ['B.gpx']);
  assert.equal(Object.keys(s.resources).length, 1);
});

test('pairs routes that already exist on both sides', async t => {
  const s = await setup(t);
  await s.write('Same', points(1, 2));
  s.put('id-1', 'Same', points(1, 2));
  assert.equal((await s.sync()).synced, 1);
  assert.equal((await s.files()).length, 1);
  assert.equal(Object.keys(s.resources).length, 1);
});

test('does not touch the active route or unreadable files', async t => {
  const s = await setup(t);
  await s.write('Active', points(1, 2));
  await s.write('Broken', '<gpx>');
  s.put('id-1', 'Broken', points(5, 6));
  await s.sync();
  assert.deepEqual(await s.files(), ['Active.gpx', 'Broken (2).gpx', 'Broken.gpx']);

  const id = Object.keys(s.resources).find(key => s.resources[key].name === 'Active');
  await s.leg({ active: true, currentRoute: { name: 'Active.gpx' } });
  s.put(id, 'Active', points(1, 3));
  await s.sync();
  assert.deepEqual(await s.read('Active'), points(1, 2));
  await s.leg({ active: false, currentRoute: { name: 'Active.gpx' } });
  await s.sync();
  assert.deepEqual(await s.read('Active'), points(1, 3));
});
