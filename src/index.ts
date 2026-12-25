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
}

interface SignalKApp {
  debug(message: string): void;
  error(message: string): void;
  setPluginStatus(message: string): void;
  setPluginError(message: string): void;
  getDataDirPath(): string;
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
      title: 'Update AvNav on start',
      description:
        'Look for a newer "latest" image whenever the plugin starts. ' +
        'When disabled, the downloaded image is kept.',
      default: false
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
    autoUpdateOnFloatingTag: options.autoUpdate ?? false,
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
 * Im Bridge-Modus ist localhost der AvNav-Container selbst. Leer und localhost
 * meinen deshalb dort den Host.
 */
function resolveHandlerOptions(options: PluginOptions): HandlerOptions {
  const host = String(options.handler?.host ?? '').trim();
  const isLocal = ['', 'localhost', '127.0.0.1'].includes(host);

  return {
    ...options.handler,
    host: !isLocal
      ? host
      : options.hostNetwork
        ? host || 'localhost'
        : 'host.containers.internal'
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
        const handler = resolveHandlerOptions(options);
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

      // Erst nach einem noch laufenden Start, damit sich beide nicht stören.
      current = current
        .then(() => run(options, signal))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          if (signal.aborted) {
            app.debug(`Start cancelled: ${message}`);
            return;
          }
          app.error(message);
          app.setPluginError(message);
        });
    },

    async stop({ reason }: { reason?: string } = {}): Promise<void> {
      abort.abort();

      // Beim Speichern der Einstellungen folgt sofort start(); ensureRunning
      // erneuert den Container dann selbst, falls es nötig ist.
      if (reason === 'restart') return;

      enabled = false;
      await globalThis.__signalk_containerManager?.stop(CONTAINER_NAME);
    }
  };
};
