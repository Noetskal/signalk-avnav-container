import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  CONFIG_FILE,
  HANDLER_FIELDS,
  hasHandler,
  updateHandlerFile,
  updateHandlerXml,
  type HandlerOptions
} from './handler';

const PLUGIN_ID = 'signalk-avnav-container';
const CONTAINER_NAME = 'avnav';
const IMAGE = 'xfreex/avnav-daily';
const DEFAULT_TAG = 'latest';
const DEFAULT_PORT = 8080;
const DEFAULT_DATA_DIR = 'avnav-data';
const UPDATE_POLL_MS = 60_000;

interface PluginOptions {
  port?: number;
  mapOchartsPort?: boolean;
  bindAll?: boolean;
  hostNetwork?: boolean;
  dataDir?: string;
  passDev?: boolean;
  imageTag?: string;
  autoUpdate?: boolean;
  handler?: HandlerOptions;
}

interface UpdateCheckResult {
  updateAvailable: boolean;
  lastSuccessfulCheckAt: string | null;
}

/** Der hier genutzte Teil der API von signalk-container. */
interface ContainerManager {
  whenReady(): Promise<void>;
  getRuntime(): unknown;
  resolveHostPath(
    path: string
  ): Promise<{ source: string; subPath: string } | null>;
  ensureRunning(name: string, config: Record<string, unknown>): Promise<void>;
  start(name: string): Promise<void>;
  stop(name: string): Promise<void>;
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
  config?: { settings?: { port?: number } };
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
      description: 'Ignored in host mode, where AvNav always uses 8080.',
      default: DEFAULT_PORT,
      minimum: 1,
      maximum: 65535
    },
    mapOchartsPort: {
      type: 'boolean',
      title: 'Expose OChartsNG port 8083',
      description: 'Needed for o-charts in bridge mode. Ignored in host mode.',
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
      title: 'Pass /dev to the container',
      description:
        'Needed for the OchartsNG plugin in AvNav and for data from ' +
        'external devices.',
      default: false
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
        'signalk-container looks for a newer image at its update check ' +
        'interval; AvNav restarts briefly when one is installed. ' +
        'When disabled, the downloaded image is kept.',
      default: true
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

/** Wartet auf signalk-container; die Startreihenfolge ist nicht garantiert. */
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
 * Pfad des Datenverzeichnisses aus Sicht des Hosts. Weicht nur ab, wenn
 * Signal K selbst in einem Container läuft.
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

function containerConfig(
  options: PluginOptions,
  hostDataDir: string
): Record<string, unknown> {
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
    config.devices = ['/dev'];
    // AvNav läuft nicht als root und braucht die Gruppe für serielle Geräte.
    config.groupAdd = ['dialout'];
  }

  return config;
}

/**
 * An empty or local host means this Signal K server. Its port is known, and in
 * bridge mode localhost would be the AvNav container itself.
 */
function resolveHandlerOptions(
  app: SignalKApp,
  options: PluginOptions
): HandlerOptions {
  const host = String(options.handler?.host ?? '').trim();
  if (!['', 'localhost', '127.0.0.1'].includes(host)) {
    return { ...options.handler, host };
  }

  return {
    ...options.handler,
    host: options.hostNetwork ? 'localhost' : 'host.containers.internal',
    // Same order as signalk-server; the installer sets PORT=80.
    port:
      Number(process.env.PORT) || app.config?.settings?.port || 3000
  };
}

/** Wartet, bis AvNav beim ersten Start seine Konfiguration geschrieben hat. */
async function waitForConfig(
  dataDir: string,
  signal: AbortSignal
): Promise<string> {
  const file = path.join(dataDir, CONFIG_FILE);
  const deadline = Date.now() + 60_000;

  while (Date.now() < deadline) {
    try {
      const xml = await fs.readFile(file, 'utf8');
      if (hasHandler(xml)) return xml;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await sleep(1000, undefined, { signal });
  }

  throw new Error(`No Signal K handler found in ${file}`);
}

export = (app: SignalKApp) => {
  let enabled = false;
  let abort = new AbortController();
  let current: Promise<void> = Promise.resolve();

  /** Nach allem, was noch läuft, damit sich Start und Update nicht stören. */
  function enqueue(signal: AbortSignal, job: () => Promise<void>): Promise<void> {
    current = current.then(job).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (signal.aborted) {
        app.debug(`Cancelled: ${message}`);
        return;
      }
      app.error(message);
      app.setPluginError(message);
    });
    return current;
  }

  /**
   * signalk-container prüft regelmäßig auf ein neues Image, tauscht den
   * Container aber nicht selbst aus. Nach jeder Prüfung übernimmt das
   * ensureRunning, das nur bei einem anderen Image etwas tut.
   *
   * Auf updateAvailable ist kein Verlass: signalk-container (1.38.4) sucht den
   * Container dafür ohne sein Präfix "sk-" und meldet immer "up-to-date".
   */
  async function followUpdates(
    manager: ContainerManager,
    config: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<void> {
    manager.updates.register({
      pluginId: PLUGIN_ID,
      containerName: CONTAINER_NAME,
      image: IMAGE,
      currentTag: () => config.tag,
      // Tags ohne Versionsnummer vergleicht signalk-container per Image-ID.
      versionSource: { fetch: async () => ({ kind: 'digest', remoteDigest: '' }) }
    });

    const lastCheck = () => manager.updates.getLastResult(PLUGIN_ID);
    // Ein gespeichertes Ergebnis von früher löst nichts aus.
    let handled = lastCheck()?.lastSuccessfulCheckAt;

    for (;;) {
      await sleep(UPDATE_POLL_MS, undefined, { signal, ref: false });

      const checked = lastCheck()?.lastSuccessfulCheckAt;
      if (!checked || checked === handled) continue;
      handled = checked;

      await enqueue(signal, async () => {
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

        // Anzeige in signalk-container nach dem Austausch auffrischen.
        if (lastCheck()?.updateAvailable) {
          const result = await manager.updates.checkOne(PLUGIN_ID);
          handled = result.lastSuccessfulCheckAt;
        }
      });
    }
  }

  async function run(
    options: PluginOptions,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted();
    app.setPluginStatus('Starting AvNav');

    const manager = await getManager(signal);
    const dataDir = path.resolve(
      app.getDataDirPath(),
      options.dataDir?.trim() || DEFAULT_DATA_DIR
    );
    await fs.mkdir(dataDir, { recursive: true });
    const config = containerConfig(options, await getHostPath(manager, dataDir));
    signal.throwIfAborted();

    try {
      await manager.ensureRunning(CONTAINER_NAME, config);
      signal.throwIfAborted();

      if (options.handler?.manage) {
        const handler = resolveHandlerOptions(app, options);
        const xml = await waitForConfig(dataDir, signal);

        // AvNav nur anhalten, wenn sich wirklich etwas ändert.
        if (updateHandlerXml(xml, handler) !== xml) {
          await manager.stop(CONTAINER_NAME);
          try {
            await updateHandlerFile(dataDir, handler);
          } finally {
            await manager.start(CONTAINER_NAME);
          }
          app.debug('AvNav Signal K handler updated');
        }
      }
    } finally {
      // Während des Starts deaktiviert: Der Container darf nicht weiterlaufen.
      if (!enabled) await manager.stop(CONTAINER_NAME);
    }

    signal.throwIfAborted();
    app.setPluginStatus(
      `AvNav running on port ${
        options.hostNetwork ? DEFAULT_PORT : (options.port ?? DEFAULT_PORT)
      }`
    );

    if (options.autoUpdate ?? true) {
      followUpdates(manager, config, signal).catch((error: unknown) => {
        if (!signal.aborted) app.error(`Automatic update stopped: ${error}`);
      });
    }
  }

  return {
    id: PLUGIN_ID,
    name: 'AvNav Daily Container',
    description:
      'Runs AvNav Daily using signalk-container ' +
      'and optionally manages its Signal K handler.',
    schema,
    uiSchema,

    // Signal K wartet nicht auf start(); Fehler müssen hier behandelt werden.
    start(options: PluginOptions = {}): void {
      enabled = true;
      abort = new AbortController();
      const { signal } = abort;

      void enqueue(signal, () => run(options, signal));
    },

    async stop({ reason }: { reason?: string } = {}): Promise<void> {
      abort.abort();
      const manager = globalThis.__signalk_containerManager;
      manager?.updates.unregister(PLUGIN_ID);

      // Beim Speichern der Einstellungen folgt sofort start(); ensureRunning
      // erneuert den Container dann selbst, falls es nötig ist.
      if (reason === 'restart') return;

      enabled = false;
      await manager?.stop(CONTAINER_NAME);
    }
  };
};
