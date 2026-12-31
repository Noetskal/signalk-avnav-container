const assert = require('node:assert/strict');
const test = require('node:test');

const { migrateOptions } = require('../dist/options.js');

const migrate = saved => {
  const options = migrateOptions(saved);
  assert.deepEqual(migrateOptions(options), options, 'converting twice');
  return options;
};

test('nothing saved', () => {
  const expected = {
    ocharts: false,
    usbDevices: [],
    handler: { manage: false, sendWp: true, alarms: true }
  };
  assert.deepEqual(migrate(undefined), expected);
  assert.deepEqual(migrate({}), expected);
});

test('settings of 0.9 with o-charts, access without a password and routes', () => {
  assert.deepEqual(
    migrate({
      port: 8085,
      hostNetwork: true,
      bindAll: false,
      passDev: true,
      usbSerial: 'off',
      imageTag: '20261112',
      autoUpdate: false,
      syncRoutes: true,
      accessRequest: true,
      gatewayPort: 3081,
      handler: { manage: true, host: 'x', port: 1, period: 5, fetchAis: false }
    }),
    {
      ocharts: true,
      usbDevices: [],
      imageTag: '20261112',
      autoUpdate: false,
      syncRoutes: true,
      accessRequest: true,
      handler: { manage: true, sendWp: true, alarms: true }
    }
  );
});

test('the port, the password and open USB devices are kept', () => {
  const options = migrate({
    port: 8085,
    hostNetwork: false,
    accessRequest: true,
    passDev: true,
    handler: { manage: true, userName: 'boat', password: 'secret' }
  });
  assert.equal(options.port, 8085);
  assert.equal(options.accessRequest, undefined);
  assert.equal(options.usbDevices, 'all');
  assert.equal(options.handler.password, 'secret');
});

test('the switches for sending', () => {
  const handler = values => migrate({ handler: { manage: true, ...values } }).handler;
  assert.deepEqual(handler({ sendData: false }), { manage: true, sendWp: false, alarms: false });
  assert.deepEqual(handler({ sendWp: false }), { manage: true, sendWp: false, alarms: true });
  assert.equal(handler({ sendNotifications: false, receiveNotifications: false }).alarms, false);
  assert.equal(handler({ enabled: false }).manage, false);
});
