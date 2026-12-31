import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { Access } from './access';
import { queryAvnav } from './avnav';
import { dongleCommand, parseDongle, type DongleState } from './dongle';
import { openGateway, type Gateway } from './gateway';
import {
  CONFIG_FILE,
  HANDLER_FIELDS,
  hasHandler,
  updateConfigFile,
  updateHandlerXml,
  type HandlerOptions
} from './handler';
import {
  isCompleteConfig,
  updateUsbSerialXml,
  USB_SERIAL_MODES,
  type UsbSerialMode
} from './usbserial';
import { RouteSync, type ResourcesApi } from './routesync';

const PLUGIN_ID = 'signalk-avnav-container';
const CONTAINER_NAME = 'avnav';
const IMAGE = 'xfreex/avnav-daily';
const DEFAULT_TAG = 'latest';
const DEFAULT_PORT = 8080;
const DEFAULT_GATEWAY_PORT = 3081;
const DEFAULT_DATA_DIR = 'avnav-data';
const USB_DIR = '/dev/bus/usb';
// The panel asks every 3 s; each check starts a process in the container.
const DONGLE_CHECK_MS = 10_000;
const ROUTE_SYNC_MS = 15_000;
const UPDATE_POLL_MS = 60_000;
// Longer than the 10 s the runtime gives a container to stop.
const STOP_GRACE_MS = 20_000;

interface PluginOptions {
  port?: number;
  mapOchartsPort?: boolean;
  bindAll?: boolean;
  hostNetwork?: boolean;
  dataDir?: string;
  passDev?: boolean;
  usbSerial?: UsbSerialMode;
  imageTag?: string;
  autoUpdate?: boolean;
  syncRoutes?: boolean;
  accessRequest?: boolean;
  gatewayPort?: number;
  handler?: HandlerOptions;
}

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
  /** Missing in servers before 2.0. */
  resourcesApi?: ResourcesApi;
  config?: { settings?: { port?: number } };
}

interface Request {
  is(type: string): unknown;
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
  localOnly: boolean;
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
      default: DEFAULT_PORT,
      minimum: 1,
      maximum: 65535
    },
    mapOchartsPort: {
      type: 'boolean',
      title: 'Open port 8083',
      description: 'Needed for o-charts.',
      default: false
    },
    bindAll: {
      type: 'boolean',
      title: 'Bind to 0.0.0.0',
      description:
        'Make AvNav reachable from other devices. ' +
        'When disabled, only this machine can open it. Ignored in host mode.',
      default: false
    },
    hostNetwork: {
      type: 'boolean',
      title: 'Use host networking',
      description: 'Use host mode instead of bridge mode.',
      default: false
    },
    dataDir: {
      type: 'string',
      title: 'AvNav data directory',
      description:
        'Host directory mounted to /var/lib/avnav. Relative paths are ' +
        `resolved inside plugin-config-data/${PLUGIN_ID}/.`,
      default: DEFAULT_DATA_DIR
    },
    passDev: {
      type: 'boolean',
      title: 'Access to devices (/dev)',
      description:
        'Needed for o-charts and devices connected to AvNav. An o-charts USB ' +
        'dongle also needs a udev rule on the host, see the README.',
      default: false
    },
    usbSerial: {
      type: 'string',
      title: 'USB serial devices in AvNav',
      description:
        'AvNav opens every USB serial device it finds, such as a GPS or AIS ' +
        'receiver, but also a Zigbee dongle another program needs. Choose ' +
        '"Do not use" to prevent that. An o-charts USB dongle keeps working.',
      default: 'keep',
      enum: [...USB_SERIAL_MODES],
      enumNames: ['As set in AvNav', 'Use', 'Do not use']
    },
    imageTag: {
      type: 'string',
      title: 'AvNav image tag',
      description: `Tag of ${IMAGE}: "latest" or a fixed build such as 20261112.`,
      default: DEFAULT_TAG
    },
    autoUpdate: {
      type: 'boolean',
      title: 'Update AvNav automatically',
      description:
        'AvNav restarts briefly when a new version is installed.',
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
      description:
        'Signal K asks an admin once to approve AvNav. Needs host ' +
        'networking and the managed Signal K handler.',
      default: false
    },
    gatewayPort: {
      type: 'integer',
      title: 'Internal port for signing in',
      description:
        'Only reachable on this machine. Change it if another program uses it.',
      default: DEFAULT_GATEWAY_PORT,
      minimum: 1024,
      maximum: 65535
    },
    handler: {
      type: 'object',
      title: 'AvNav Signal K handler',
      properties: {
        manage: {
          type: 'boolean',
          title: 'Manage Signal K handler',
          description:
            'Master switch. When disabled, the plugin does not modify ' +
            `${CONFIG_FILE}.`,
          default: false
        },
        ...HANDLER_FIELDS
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

async function containerConfig(
  options: PluginOptions,
  hostDataDir: string
): Promise<Record<string, unknown>> {
  const config: Record<string, unknown> = {
    image: IMAGE,
    tag: options.imageTag?.trim() || DEFAULT_TAG,
    volumes: { '/var/lib/avnav': hostDataDir }
  };

  if (options.hostNetwork) {
    config.networkMode = 'host';
  } else {
    const port = options.port ?? DEFAULT_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid AvNav web port');
    }

    const address = options.bindAll ? '0.0.0.0' : '127.0.0.1';
    config.ports = {
      '8080/tcp': `${address}:${port}`,
      ...(options.mapOchartsPort && { '8083/tcp': `${address}:8083` })
    };
  }

  if (options.passDev) {
    config.devices = await devices();
    // AvNav does not run as root and needs the group for serial devices.
    config.groupAdd = ['dialout'];
  }

  return config;
}

/** Names for the machine Signal K runs on, some only valid in a container. */
const LOCAL_HOSTS = [
  '',
  'localhost',
  '127.0.0.1',
  'host.containers.internal',
  'host.docker.internal'
];

function isLocalHost(options: PluginOptions): boolean {
  const host = String(options.handler?.host ?? '').trim();
  return LOCAL_HOSTS.includes(host);
}

/** In bridge mode AvNav cannot reach the loopback address of the host. */
function usesGateway(options: PluginOptions): boolean {
  return Boolean(
    options.accessRequest &&
      options.hostNetwork &&
      options.handler?.manage &&
      isLocalHost(options)
  );
}

/** Same order as signalk-server; the installer sets PORT=80. */
function signalkPort(app: SignalKApp): number {
  return Number(process.env.PORT) || app.config?.settings?.port || 3000;
}

/**
 * An empty or local host means this Signal K server. Its port is known, and in
 * bridge mode localhost would be the AvNav container itself.
 */
function resolveHandlerOptions(
  app: SignalKApp,
  options: PluginOptions
): HandlerOptions {
  if (!isLocalHost(options)) {
    return { ...options.handler, host: String(options.handler?.host).trim() };
  }

  if (usesGateway(options)) {
    return {
      ...options.handler,
      host: 'localhost',
      port: options.gatewayPort ?? DEFAULT_GATEWAY_PORT,
      // Placeholders: AvNav does not send anything without a login. They also
      // replace a real password entered before.
      userName: 'plugin',
      password: 'not-needed',
      // Browsers cannot reach the gateway, so AvNav has to fetch the tiles.
      chartProxyMode: 'always'
    };
  }

  return {
    ...options.handler,
    host: options.hostNetwork ? 'localhost' : 'host.containers.internal',
    // Same order as signalk-server; the installer sets PORT=80.
    port: signalkPort(app)
  };
}

/** Waits until AvNav has written its configuration on the first start. */
async function waitForConfig(
  dataDir: string,
  signal: AbortSignal,
  isReady: (xml: string) => boolean,
  missing: string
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

  throw new Error(`${missing} in ${file}`);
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
      if (!checked || checked === handled) continue;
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

    if (usesGateway(options)) {
      const target = signalkPort(app);
      const current = (access ??= new Access(app.getDataDirPath(), message =>
        app.debug(message)
      ));
      await fs.mkdir(app.getDataDirPath(), { recursive: true });
      const opened = await openGateway(
        options.gatewayPort ?? DEFAULT_GATEWAY_PORT,
        target,
        () => current.token
      );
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

      const usbSerial = options.usbSerial ?? 'keep';
      if (usbSerial !== 'keep') {
        await applyConfig(
          manager,
          dataDir,
          await waitForConfig(dataDir, signal, isCompleteConfig, 'No configuration'),
          xml => updateUsbSerialXml(xml, usbSerial)
        );
      }

      if (options.handler?.manage) {
        const handler = resolveHandlerOptions(app, options);
        await applyConfig(
          manager,
          dataDir,
          await waitForConfig(dataDir, signal, hasHandler, 'No Signal K handler'),
          xml => updateHandlerXml(xml, handler)
        );
      }
    } finally {
      // Disabled during the start: the container must not keep running.
      if (!enabled) await manager.stop(CONTAINER_NAME);
    }

    signal.throwIfAborted();
    const port = options.hostNetwork
      ? DEFAULT_PORT
      : (options.port ?? DEFAULT_PORT);
    setStatus(runningOn(port));

    const localOnly = !options.hostNetwork && !options.bindAll;
    const active: Running = { manager, config, port, localOnly, signal };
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

    if (options.autoUpdate ?? true) {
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
      lastUpdateCheck:
        manager.updates.getLastResult(PLUGIN_ID)?.lastSuccessfulCheckAt ?? null
    };
  }

  /** What public/index.html needs to forward to AvNav. */
  async function webapp(): Promise<Record<string, unknown>> {
    if (!running) return { ready: false, text: status.text };

    const { port, localOnly } = running;
    const { version } = await queryAvnav(port);
    return {
      port,
      localOnly,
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
    start(options: PluginOptions = {}): void {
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
      router.get('/schema', answer(async () => schema));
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
