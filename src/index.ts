import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { Access } from './access';
import { queryAvnav } from './avnav';
import {
  CONFIG_FILE,
  DEFAULT_PORT,
  hasHandler,
  updateConfigFile,
  updateHandlerXml,
  updatePortXml,
  updateUsbXml,
  type SignalKConnection
} from './avnavconfig';
import { dongleCommand, parseDongle, type DongleState } from './dongle';
import { openGateway, type Gateway } from './gateway';
import {
  migrateOptions,
  type PluginOptions
} from './options';
import { RouteSync, type ResourcesApi } from './routesync';
import { SERIAL_DIR, listDevices, validDevices } from './usb';
import { listVersions } from './versions';
import { isCompleteConfig } from './xml';

const PLUGIN_ID = 'signalk-avnav-container';
const CONTAINER_NAME = 'avnav';
const IMAGE = 'xfreex/avnav-daily';
const DEFAULT_TAG = 'latest';
// Only reachable on this machine; the next free port is used.
const GATEWAY_PORT = 3081;
const GATEWAY_PORTS = 20;
const OCHARTS_PORT = 8083;
const DEFAULT_DATA_DIR = 'avnav-data';
const USB_DIR = '/dev/bus/usb';
// The panel asks every 3 s; each check starts a process in the container.
const DONGLE_CHECK_MS = 10_000;
const ROUTE_SYNC_MS = 15_000;
const UPDATE_POLL_MS = 60_000;
// Longer than the 10 s the runtime gives a container to stop.
const STOP_GRACE_MS = 20_000;
// About 1 kn; an older speed says nothing about now.
const MOVING_MS = 0.5;
const SPEED_MAX_AGE_MS = 10 * 60_000;

interface UpdateCheckResult {
  updateAvailable: boolean;
  lastSuccessfulCheckAt: string | null;
}

/** The part of the signalk-container API used here. */
interface ContainerManager {
  whenReady(): Promise<void>;
  getRuntime(): unknown;
  resolveHostPath(
    path: string
  ): Promise<{ source: string; subPath: string } | null>;
  ensureRunning(name: string, config: Record<string, unknown>): Promise<void>;
  start(name: string): Promise<void>;
  stop(name: string): Promise<void>;
  imageExists(image: string): Promise<boolean>;
  getState(name: string): Promise<string>;
  execInContainer(name: string, command: string[]): Promise<{ stdout: string }>;
  /** Missing before signalk-container 1.30. */
  probeHostDevice?(
    path: string
  ): Promise<{ exists: boolean; nodes: string[] } | null>;
  getLogs(name: string, options: { tail: number }): Promise<string[]>;
  updates: {
    register(registration: Record<string, unknown>): void;
    unregister(pluginId: string): void;
    getLastResult(pluginId: string): UpdateCheckResult | null;
    checkOne(pluginId: string): Promise<UpdateCheckResult>;
  };
}

interface SignalKApp {
  debug(message: string): void;
  error(message: string): void;
  setPluginStatus(message: string): void;
  setPluginError(message: string): void;
  getDataDirPath(): string;
  getSelfPath?(path: string): { value?: unknown; timestamp?: string } | undefined;
  /** Missing in servers before 2.0. */
  resourcesApi?: ResourcesApi;
  config?: { settings?: { port?: number } };
}

interface Request {
  is(type: string): unknown;
  body?: unknown;
}

interface Response {
  status(code: number): Response;
  json(body: unknown): void;
}

type Handler = (req: Request, res: Response) => void;

interface Router {
  get(path: string, handler: Handler): void;
  post(path: string, handler: Handler): void;
  /** Opens routes to users who are not admins; missing in older servers. */
  access?(level: 'readonly'): Pick<Router, 'get'>;
}

/** What the current start has brought up; used by the panel and by updates. */
interface Running {
  manager: ContainerManager;
  config: Record<string, unknown>;
  port: number;
  autoUpdate: boolean;
  signal: AbortSignal;
  routes?: { synced: number; error: string | null };
  dongle?: { checkedAt: number; state: Promise<DongleState> };
}

declare global {
  var __signalk_containerManager: ContainerManager | undefined;
}

const schema = {
  type: 'object',
  properties: {
    port: {
      type: 'integer',
      title: 'AvNav web port',
      description: `Change it if another program uses port ${DEFAULT_PORT}.`,
      default: DEFAULT_PORT,
      minimum: 1024,
      maximum: 65535
    },
    ocharts: {
      type: 'boolean',
      title: 'o-charts',
      description: 'Lets AvNav use o-charts and its USB dongle.',
      default: false
    },
    usbDevices: {
      type: 'array',
      title: 'USB devices',
      description:
        `Names in ${SERIAL_DIR} of the GPS, AIS and NMEA devices AvNav reads.`,
      items: { type: 'string' },
      default: []
    },
    imageTag: {
      type: 'string',
      title: 'AvNav version',
      description: `Tag of ${IMAGE}. A fixed version is not updated.`,
      default: DEFAULT_TAG
    },
    dataDir: {
      type: 'string',
      title: 'AvNav data directory',
      description:
        'Host directory mounted to /var/lib/avnav. Relative paths are ' +
        `resolved inside plugin-config-data/${PLUGIN_ID}/.`,
      default: DEFAULT_DATA_DIR
    },
    autoUpdate: {
      type: 'boolean',
      title: 'Update AvNav automatically',
      description:
        'AvNav restarts briefly for a new version, but not while the boat is moving.',
      default: true
    },
    syncRoutes: {
      type: 'boolean',
      title: 'Sync routes with Signal K',
      description:
        'Routes saved in AvNav appear in Signal K apps such as Freeboard, and ' +
        'the other way round. Nothing is deleted.',
      default: false
    },
    accessRequest: {
      type: 'boolean',
      title: 'Sign in without a password',
      description: 'Signal K asks an admin once to approve AvNav.',
      default: false
    },
    handler: {
      type: 'object',
      title: 'Connection to Signal K',
      properties: {
        manage: {
          type: 'boolean',
          title: 'Set up by this plugin',
          description:
            'AvNav gets position, instruments, AIS targets and charts from Signal K.',
          default: false
        },
        sendWp: {
          type: 'boolean',
          title: 'Send waypoints',
          description:
            'Signal K gets the waypoint AvNav is navigating to. This replaces ' +
            'a destination set in another app.',
          default: true
        },
        alarms: {
          type: 'boolean',
          title: 'Exchange alarms',
          description: 'AvNav shows alarms from Signal K, and the other way round.',
          default: true
        },
        userName: {
          type: 'string',
          title: 'Signal K username',
          description: 'A user with write permission.',
          default: 'admin'
        },
        password: {
          type: 'string',
          title: 'Signal K password',
          description:
            'Leave empty to preserve the existing password. AvNav shows it to ' +
            'anyone who can open AvNav, so use a separate Signal K user.',
          default: ''
        }
      }
    }
  }
};

const uiSchema = {
  handler: { password: { 'ui:widget': 'password' } }
};

/** Waits for signalk-container; the start order of plugins is not guaranteed. */
async function getManager(signal: AbortSignal): Promise<ContainerManager> {
  const deadline = Date.now() + 30_000;

  while (!globalThis.__signalk_containerManager) {
    if (Date.now() >= deadline) {
      throw new Error('signalk-container is not installed or not enabled');
    }
    await sleep(500, undefined, { signal });
  }

  const manager = globalThis.__signalk_containerManager;
  await manager.whenReady();

  if (!manager.getRuntime()) {
    throw new Error('No container runtime found (Podman or Docker)');
  }

  return manager;
}

/**
 * The data directory as the host sees it. Only differs when Signal K itself
 * runs in a container.
 */
async function getHostPath(
  manager: ContainerManager,
  dataDir: string
): Promise<string> {
  const resolved = await manager.resolveHostPath(dataDir);

  if (!resolved || resolved.subPath) {
    throw new Error(
      `${dataDir} is not on a host directory mounted into the Signal K ` +
        'container; bind-mount one and set it as AvNav data directory'
    );
  }

  return resolved.source;
}

/**
 * Devices for AvNav. Rootful runtimes only allow the device classes found
 * directly in a listed directory. USB devices such as the o-charts dongle are
 * further down, so one bus is listed as well; it opens the class for all.
 */
async function devices(): Promise<string[]> {
  const buses = await fs.readdir(USB_DIR).catch(() => []);
  return ['/dev', ...buses.sort().slice(0, 1).map(bus => `${USB_DIR}/${bus}`)];
}

function avnavPort({ port = DEFAULT_PORT }: PluginOptions): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid AvNav web port');
  }
  if (port === OCHARTS_PORT) {
    throw new Error(`Port ${OCHARTS_PORT} is reserved for o-charts`);
  }
  return port;
}

function chosenDevices({ usbDevices }: PluginOptions): string[] {
  return Array.isArray(usbDevices) ? validDevices(usbDevices) : [];
}

const needsDevices = (options: PluginOptions): boolean =>
  Boolean(options.ocharts) ||
  options.usbDevices === 'all' ||
  chosenDevices(options).length > 0;

async function containerConfig(
  options: PluginOptions,
  hostDataDir: string
): Promise<Record<string, unknown>> {
  const chosen = chosenDevices(options);

  return {
    image: IMAGE,
    tag: options.imageTag?.trim() || DEFAULT_TAG,
    volumes: { '/var/lib/avnav': hostDataDir },
    networkMode: 'host',
    ...(needsDevices(options) && {
      devices: await devices(),
      // AvNav does not run as root and needs the group for serial devices.
      groupAdd: ['dialout']
    }),
    // AvNav only opens the names it finds itself, such as /dev/ttyUSB0, and
    // those listed here.
    ...(chosen.length > 0 && {
      env: {
        AVNAV_ADDSERIAL: chosen.map(id => `${SERIAL_DIR}/${id}`).join(',')
      }
    })
  };
}

/** Same order as signalk-server; the installer sets PORT=80. */
function signalkPort(app: SignalKApp): number {
  return Number(process.env.PORT) || app.config?.settings?.port || 3000;
}

function connection(
  app: SignalKApp,
  { handler = {} }: PluginOptions,
  gateway: Gateway | null
): SignalKConnection {
  const { sendWp = true, alarms = true } = handler;
  return gateway
    ? {
        port: gateway.port,
        sendWp,
        alarms,
        // Placeholders: AvNav does not send anything without a login. They also
        // replace a real password entered before.
        userName: 'plugin',
        password: 'not-needed',
        proxyCharts: true
      }
    : {
        port: signalkPort(app),
        sendWp,
        alarms,
        userName: handler.userName ?? 'admin',
        password: handler.password ?? ''
      };
}

/** Opens the gateway on the first free port. */
async function openFreeGateway(
  target: number,
  avoid: number,
  getToken: () => string | null
): Promise<Gateway> {
  for (let port = GATEWAY_PORT; ; port++) {
    if (port === avoid) continue;
    try {
      return await openGateway(port, target, getToken);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'EADDRINUSE' || port >= GATEWAY_PORT + GATEWAY_PORTS) throw error;
    }
  }
}

/** Waits until AvNav has written its configuration on the first start. */
async function waitForConfig(
  dataDir: string,
  signal: AbortSignal,
  isReady: (xml: string) => boolean
): Promise<string> {
  const file = path.join(dataDir, CONFIG_FILE);
  const deadline = Date.now() + 60_000;

  while (Date.now() < deadline) {
    try {
      const xml = await fs.readFile(file, 'utf8');
      if (isReady(xml)) return xml;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await sleep(1000, undefined, { signal });
  }

  throw new Error(`AvNav has not written its settings to ${file}`);
}

const runningOn = (port: number) => `AvNav running on port ${port}`;

export = (app: SignalKApp) => {
  let enabled = false;
  let abort = new AbortController();
  let current: Promise<void> = Promise.resolve();
  let running: Running | null = null;
  let access: Access | null = null;
  let gateway: Gateway | null = null;
  let status = { text: 'Not started', failed: false };

  function setStatus(text: string): void {
    status = { text, failed: false };
    app.setPluginStatus(text);
  }

  function setError(text: string): void {
    status = { text, failed: true };
    app.error(text);
    app.setPluginError(text);
  }

  /** Runs after everything still in progress, so start and update never mix. */
  function enqueue(signal: AbortSignal, job: () => Promise<void>): Promise<void> {
    current = current.then(job).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (signal.aborted) {
        app.debug(`Cancelled: ${message}`);
        return;
      }
      setError(message);
    });
    return current;
  }

  /**
   * A stop requested before a server restart can still be in progress. The
   * container then counts as running at first and exits shortly after.
   */
  async function ensureStillRunning(active: Running): Promise<void> {
    const { manager, config, signal } = active;
    await sleep(STOP_GRACE_MS, undefined, { signal, ref: false });
    if ((await manager.getState(CONTAINER_NAME)) === 'running') return;

    await enqueue(signal, async () => {
      signal.throwIfAborted();
      try {
        await manager.ensureRunning(CONTAINER_NAME, config);
      } finally {
        if (!enabled) await manager.stop(CONTAINER_NAME);
      }
    });
  }

  /**
   * Pulls the image and replaces the container if it differs.
   *
   * updateAvailable cannot be relied on: signalk-container (1.38.4) looks the
   * container up without its "sk-" prefix and always reports "up-to-date".
   */
  function installUpdate(active: Running): Promise<void> {
    const { manager, config, port, signal } = active;

    return enqueue(signal, async () => {
      signal.throwIfAborted();
      try {
        await manager.ensureRunning(CONTAINER_NAME, {
          ...config,
          autoUpdateOnFloatingTag: true
        });
      } finally {
        if (!enabled) await manager.stop(CONTAINER_NAME);
      }
      signal.throwIfAborted();
      setStatus(runningOn(port));
    });
  }

  function isMoving(): boolean {
    const speed = app.getSelfPath?.('navigation.speedOverGround');
    return (
      typeof speed?.value === 'number' &&
      speed.value > MOVING_MS &&
      Date.now() - Date.parse(speed.timestamp ?? '') < SPEED_MAX_AGE_MS
    );
  }

  /**
   * signalk-container regularly checks for a new image but does not replace the
   * container itself. That happens here, after each of its checks.
   */
  async function followUpdates(active: Running): Promise<void> {
    const { manager, config, signal } = active;

    manager.updates.register({
      pluginId: PLUGIN_ID,
      containerName: CONTAINER_NAME,
      image: IMAGE,
      currentTag: () => config.tag,
      // Tags without a version number are compared by image ID.
      versionSource: { fetch: async () => ({ kind: 'digest', remoteDigest: '' }) }
    });

    const lastCheck = () => manager.updates.getLastResult(PLUGIN_ID);
    // A result stored by an earlier server run triggers nothing.
    let handled = lastCheck()?.lastSuccessfulCheckAt;

    for (;;) {
      await sleep(UPDATE_POLL_MS, undefined, { signal, ref: false });

      const checked = lastCheck()?.lastSuccessfulCheckAt;
      // Tried again every minute until the boat has stopped.
      if (!checked || checked === handled || isMoving()) continue;
      handled = checked;

      await installUpdate(active);

      // Refresh what signalk-container shows after the replacement.
      if (lastCheck()?.updateAvailable && !signal.aborted) {
        const result = await manager.updates.checkOne(PLUGIN_ID);
        handled = result.lastSuccessfulCheckAt;
      }
    }
  }

  /** Changes AvNav's configuration; only stops AvNav if something changes. */
  async function applyConfig(
    manager: ContainerManager,
    dataDir: string,
    xml: string,
    update: (xml: string) => string
  ): Promise<void> {
    if (update(xml) === xml) return;

    await manager.stop(CONTAINER_NAME);
    try {
      await updateConfigFile(dataDir, update);
    } finally {
      await manager.start(CONTAINER_NAME);
    }
    app.debug('AvNav configuration updated');
  }

  async function run(
    options: PluginOptions,
    signal: AbortSignal
  ): Promise<void> {
    await gateway?.close();
    gateway = null;
    signal.throwIfAborted();
    setStatus('Starting AvNav');

    const port = avnavPort(options);
    if (options.accessRequest && options.handler?.manage) {
      const target = signalkPort(app);
      const current = (access ??= new Access(app.getDataDirPath(), message =>
        app.debug(message)
      ));
      await fs.mkdir(app.getDataDirPath(), { recursive: true });
      const opened = await openFreeGateway(target, port, () => current.token);
      if (signal.aborted) {
        await opened.close();
        signal.throwIfAborted();
      }
      gateway = opened;
      current.onChange = opened.dropStreams;
      current.run(`http://127.0.0.1:${target}`, signal).catch(() => {
        // Only ends when the plugin stops.
      });
    }

    const manager = await getManager(signal);
    const dataDir = path.resolve(
      app.getDataDirPath(),
      options.dataDir?.trim() || DEFAULT_DATA_DIR
    );
    await fs.mkdir(dataDir, { recursive: true });
    const config = await containerConfig(
      options,
      await getHostPath(manager, dataDir)
    );
    signal.throwIfAborted();

    try {
      if (!(await manager.imageExists(`${IMAGE}:${config.tag}`))) {
        setStatus('Downloading AvNav, this can take a while');
      }
      await manager.ensureRunning(CONTAINER_NAME, config);
      signal.throwIfAborted();

      const managed = options.handler?.manage ?? false;
      const link = managed ? connection(app, options, gateway) : null;
      const withDevices = needsDevices(options);
      const update = (xml: string) => {
        let updated = updatePortXml(xml, port);
        if (options.usbDevices !== 'all') {
          updated = updateUsbXml(updated, chosenDevices(options), withDevices);
        }
        return link ? updateHandlerXml(updated, link) : updated;
      };

      if (managed || withDevices || port !== DEFAULT_PORT) {
        const isReady = (xml: string) =>
          isCompleteConfig(xml) && (!managed || hasHandler(xml));
        const xml = await waitForConfig(dataDir, signal, isReady);
        await applyConfig(manager, dataDir, xml, update);
      } else {
        // Nothing to set, but settings from before may have to be undone.
        const file = path.join(dataDir, CONFIG_FILE);
        const xml = await fs.readFile(file, 'utf8').catch(() => '');
        if (isCompleteConfig(xml)) {
          await applyConfig(manager, dataDir, xml, update);
        }
      }
    } finally {
      // Disabled during the start: the container must not keep running.
      if (!enabled) await manager.stop(CONTAINER_NAME);
    }

    signal.throwIfAborted();
    setStatus(runningOn(port));

    const autoUpdate = options.autoUpdate ?? true;
    const active: Running = { manager, config, port, autoUpdate, signal };
    running = active;

    ensureStillRunning(active).catch((error: unknown) => {
      if (!signal.aborted) app.error(`Container check failed: ${error}`);
    });

    if (options.syncRoutes) {
      if (app.resourcesApi) {
        const sync = new RouteSync(
          path.join(dataDir, 'routes'),
          app.getDataDirPath(),
          app.resourcesApi
        );
        followRoutes(active, sync).catch(() => {
          // Only ends when the plugin stops.
        });
      } else {
        active.routes = { synced: 0, error: 'Signal K 2.0 or newer is needed' };
      }
    }

    if (autoUpdate) {
      followUpdates(active).catch((error: unknown) => {
        if (!signal.aborted) app.error(`Automatic update stopped: ${error}`);
      });
    }
  }

  async function followRoutes(
    active: Running,
    sync: RouteSync
  ): Promise<void> {
    let logged = '';
    for (;;) {
      let error: string | null = null;
      try {
        const { synced, problems } = await sync.sync();
        error = problems.join('; ') || null;
        active.routes = { synced, error };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        error = /^ENOENT.*scandir/.test(message)
          ? 'Waiting for AvNav to create its routes folder'
          : /^No provider/.test(message)
          ? 'The plugin "Resources Provider (built-in)" is not enabled in Signal K'
          : message;
        active.routes = { synced: 0, error };
      }
      if (error && error !== logged) app.debug(`Route sync: ${error}`);
      logged = error ?? '';
      await sleep(ROUTE_SYNC_MS, undefined, { signal: active.signal, ref: false });
    }
  }

  function queryDongle(active: Running): Promise<DongleState> {
    if (
      !active.dongle ||
      Date.now() - active.dongle.checkedAt >= DONGLE_CHECK_MS
    ) {
      active.dongle = {
        checkedAt: Date.now(),
        state: active.manager
          .execInContainer(CONTAINER_NAME, dongleCommand())
          .then(
            ({ stdout }) => parseDongle(stdout),
            () => null
          )
      };
    }
    return active.dongle.state;
  }

  async function snapshot(): Promise<Record<string, unknown>> {
    if (!running) return { enabled, ...status };

    const { manager, port } = running;
    const [container, avnav, dongle] = await Promise.all([
      manager.getState(CONTAINER_NAME),
      queryAvnav(port),
      queryDongle(running)
    ]);

    return {
      enabled,
      ...status,
      container,
      port,
      ...avnav,
      dongle,
      routes: running?.routes ?? null,
      access: gateway && access ? access.info : null,
      updatesPaused: running?.autoUpdate === true && isMoving(),
      lastUpdateCheck:
        manager.updates.getLastResult(PLUGIN_ID)?.lastSuccessfulCheckAt ?? null
    };
  }

  /** What public/index.html needs to forward to AvNav. */
  async function webapp(): Promise<Record<string, unknown>> {
    if (!running) return { ready: false, text: status.text };

    const { port } = running;
    const { version } = await queryAvnav(port);
    return {
      port,
      ready: version !== null,
      text: status.failed ? status.text : 'Waiting for AvNav'
    };
  }

  return {
    id: PLUGIN_ID,
    name: 'AvNav Daily Container',
    description:
      'Runs AvNav Daily using signalk-container ' +
      'and optionally manages its Signal K handler.',
    schema,
    uiSchema,

    // Signal K does not wait for start(), so enqueue() handles the errors.
    start(saved: unknown = {}): void {
      const options = migrateOptions(saved);
      enabled = true;
      abort = new AbortController();
      const { signal } = abort;

      void enqueue(signal, () => run(options, signal));
    },

    async stop({ reason }: { reason?: string } = {}): Promise<void> {
      abort.abort();
      running = null;
      const closing = gateway?.close();
      gateway = null;
      const manager = globalThis.__signalk_containerManager;
      manager?.updates.unregister(PLUGIN_ID);

      // Saving the settings calls start() right after this; ensureRunning then
      // replaces the container itself if necessary.
      if (reason === 'restart') return closing;

      // AvNav keeps running while the server restarts. Stopping it takes longer
      // than the server has for its shutdown.
      if (reason === 'shutdown') return closing;

      enabled = false;
      status = { text: 'Stopped', failed: false };
      await closing;
      await manager?.stop(CONTAINER_NAME);
    },

    /** Routes for the pages in public/. */
    registerWithRouter(router: Router): void {
      const answer =
        (action: () => Promise<unknown>): Handler =>
        (_req, res) => {
          action().then(
            body => res.json(body),
            (error: unknown) => res.status(500).json({ message: String(error) })
          );
        };

      (router.access?.('readonly') ?? router).get('/webapp', answer(webapp));
      router.get(
        '/usb',
        answer(async () => ({
          devices: await listDevices(globalThis.__signalk_containerManager ?? {})
        }))
      );
      router.get(
        '/versions',
        answer(async () => ({ versions: await listVersions(IMAGE) }))
      );
      // The saved settings may be from an earlier version.
      router.post('/settings', (req, res) =>
        answer(async () => ({
          properties: schema.properties,
          options: migrateOptions(req.body)
        }))(req, res)
      );
      router.get('/state', answer(snapshot));
      router.get(
        '/log',
        answer(async () => ({
          lines: (await running?.manager.getLogs(CONTAINER_NAME, { tail: 50 })) ?? []
        }))
      );
      router.post('/update', (req, res) => {
        // Requiring JSON keeps other websites from posting forms to this route.
        if (!req.is('application/json')) {
          res.status(415).json({ message: 'JSON required' });
        } else if (!running) {
          res.status(503).json({ message: 'AvNav is not running' });
        } else {
          const active = running;
          answer(async () => {
            await installUpdate(active);
            return snapshot();
          })(req, res);
        }
      });
    }
  };
};
