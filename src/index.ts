
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_HANDLER_OPTIONS,
  resolveHandlerOptions,
  updateSignalKHandler,
  type SignalKHandlerOptions
} from './avnav-config';

const PLUGIN_ID = 'signalk-avnav-container';
const CONTAINER_NAME = 'avnav';

const IMAGE = 'xfreex/avnav-daily';
const IMAGE_TAG = 'latest';

const DEFAULT_DATA_DIR = 'avnav-data';

interface PluginOptions {
  port?: number;
  bindAll?: boolean;
  hostNetwork?: boolean;
  mapOchartsPort?: boolean;
  dataDir?: string;
  passDev?: boolean;
  handler?: Partial<SignalKHandlerOptions>;
}

interface ContainerManager {
  whenReady(): Promise<void>;
  getRuntime(): unknown | null;

  ensureRunning(
    name: string,
    config: Record<string, unknown>
  ): Promise<void>;

  start(name: string): Promise<void>;
  stop(name: string): Promise<void>;
}

interface SignalKApp {
  debug(message: string): void;
  error(message: string): void;
  setPluginStatus(message: string): void;
  setPluginError(message: string): void;

  getDataDirPath?: () => string;
  getDataDir?: () => string;
}

declare global {
  var __signalk_containerManager:
    | ContainerManager
    | undefined;
}

const sleep = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Ermittelt das Plugin-Datenverzeichnis.
 *
 * Ziel:
 * ~/.signalk/plugin-config-data/signalk-avnav-container
 *
 * Verhindert eine doppelte Verschachtelung.
 */
function getPluginDataDirectory(app: SignalKApp): string {
  const reported =
    app.getDataDirPath?.() ??
    app.getDataDir?.() ??
    path.join(os.homedir(), '.signalk');

  const directory = path.resolve(reported);

  if (
    path.basename(directory) === PLUGIN_ID &&
    path.basename(path.dirname(directory)) ===
      'plugin-config-data'
  ) {
    return directory;
  }

  if (
    path.basename(directory) === 'plugin-config-data'
  ) {
    return path.join(directory, PLUGIN_ID);
  }

  return path.join(
    directory,
    'plugin-config-data',
    PLUGIN_ID
  );
}

/**
 * dataDir ist immer ein Verzeichnispfad.
 *
 * Relative Pfade:
 * <pluginDataDirectory>/<dataDir>
 *
 * Absolute Pfade:
 * unverändert
 */
function resolveDataDirectory(
  pluginDataDirectory: string,
  configuredPath?: string
): string {
  const value =
    configuredPath?.trim() || DEFAULT_DATA_DIR;

  return path.resolve(
    pluginDataDirectory,
    value
  );
}

async function prepareDataDirectory(
  directory: string
): Promise<void> {
  await fs.mkdir(directory, {
    recursive: true
  });

  await fs.mkdir(
    path.join(directory, 'backups'),
    {
      recursive: true
    }
  );
}

/**
 * Wartet auf die von AvNav erzeugte XML-Konfiguration.
 */
async function waitForConfig(
  dataDirectory: string,
  timeoutMs = 60000
): Promise<void> {
  const file = path.join(
    dataDirectory,
    'avnav_server.xml'
  );

  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const content = await fs.readFile(
        file,
        'utf8'
      );

      if (content.includes('<AVNSignalKHandler')) {
        return;
      }
    } catch (error: unknown) {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT'
      ) {
        throw error;
      }
    }

    await sleep(1000);
  }

  throw new Error(
    `AvNav configuration not ready: ${file}`
  );
}

/**
 * Wartet auf den signalk-container Manager.
 */
async function getManager(): Promise<ContainerManager> {
  const deadline = Date.now() + 30000;

  while (Date.now() < deadline) {
    const manager =
      globalThis.__signalk_containerManager;

    if (manager) {
      await manager.whenReady();

      if (!manager.getRuntime()) {
        throw new Error(
          'Container runtime detection failed'
        );
      }

      return manager;
    }

    await sleep(500);
  }

  throw new Error(
    'signalk-container manager not available'
  );
}

/**
 * Konfiguriert den AvNav-Container.
 *
 * dataDirectory wird immer als Bind-Mount eingebunden.
 */
function containerConfig(
  options: PluginOptions,
  dataDirectory: string
): Record<string, unknown> {
  const port = options.port ?? 8080;

  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error('Invalid AvNav web port');
  }

  const config: Record<string, unknown> = {
    image: IMAGE,
    tag: IMAGE_TAG,
    restart: 'unless-stopped',

    volumes: {
      '/var/lib/avnav': dataDirectory
    }
  };

  if (options.hostNetwork) {
    config.networkMode = 'host';
  } else {
    const address = options.bindAll
      ? '0.0.0.0'
      : '127.0.0.1';

    const ports: Record<string, string> = {
      '8080/tcp': `${address}:${port}`
    };

    if (options.mapOchartsPort) {
      ports['8083/tcp'] = `${address}:8083`;
    }

    config.ports = ports;
  }

  if (options.passDev) {
    config.devices = ['/dev'];
  }

  return config;
}

/**
 * JSON-Schema-Helfer:
 * Standardwerte stammen ausschließlich aus
 * DEFAULT_HANDLER_OPTIONS.
 */
function handlerField(
  key: keyof SignalKHandlerOptions,
  schema: Record<string, unknown>
): Record<string, unknown> {
  return {
    ...schema,
    default: DEFAULT_HANDLER_OPTIONS[key]
  };
}

module.exports = (app: SignalKApp) => {
  let manager: ContainerManager | null = null;
  let stopped = false;

  return {
    id: PLUGIN_ID,
    name: 'AvNav Daily Container',

    description:
      'Runs AvNav Daily using signalk-container ' +
      'and optionally manages its Signal K handler.',

    schema() {
      return {
        type: 'object',

        properties: {
          port: {
            type: 'integer',
            title: 'AvNav web port',
            default: 8080,
            minimum: 1,
            maximum: 65535
          },

          mapOchartsPort: {
            type: 'boolean',
            title: 'Expose OChartsNG port 8083',
            description:
              'In bridge mode, maps host port 8083 ' +
              'to container port 8083. ' +
              'Ignored in host mode.',
            default: false
          },

          bindAll: {
            type: 'boolean',
            title: 'Bind to 0.0.0.0',
            description: 'publish AvNav to Network.',
            default: false
          },

          hostNetwork: {
            type: 'boolean',
            title: 'Use host networking',
            description: 'use host mode instead of bridge mode.',
            default: false
          },

          dataDir: {
            type: 'string',
            title: 'AvNav data directory',
            description:
              'Host directory mounted to /var/lib/avnav. ' +
              'Relative paths are resolved inside ' +
              'plugin-config-data/signalk-avnav-container/. ' +
              'Backups are stored inside this directory.',
            default: DEFAULT_DATA_DIR
          },

          passDev: {
            type: 'boolean',
            title: 'Pass /dev to /dev',
            description: 'needed for OchartsNG Plugin in AvNav and for data from external devices.',
            default: false
          },

          handler: {
            type: 'object',
            title: 'AvNav Signal K handler',

            // Vollständiger Default für das Formular.
            default: {
              ...DEFAULT_HANDLER_OPTIONS
            },

            properties: {
              manage: handlerField('manage', {
                type: 'boolean',
                title: 'Manage Signal K handler',
                description:
                  'Master switch. When disabled, the plugin ' +
                  'does not modify avnav_server.xml.'
              }),

              name: handlerField('name', {
                type: 'string',
                title: 'Handler name'
              }),

              enabled: handlerField('enabled', {
                type: 'boolean',
                title: 'Enabled'
              }),

              decodeData: handlerField('decodeData', {
                type: 'boolean',
                title: 'Decode data'
              }),

              fetchAis: handlerField('fetchAis', {
                type: 'boolean',
                title: 'Fetch AIS'
              }),

              priority: handlerField('priority', {
                type: 'integer',
                title: 'Priority'
              }),

              port: handlerField('port', {
                type: 'integer',
                title: 'Signal K port',
                minimum: 1,
                maximum: 65535
              }),

              host: handlerField('host', {
                type: 'string',
                title: 'Signal K host',
                description:
                  'Bridge mode: host.containers.internal\n' +
                  'Host mode: localhost'
              }),

              aisQueryPeriod: handlerField(
                'aisQueryPeriod',
                {
                  type: 'integer',
                  title: 'AIS query period'
                }
              ),

              period: handlerField('period', {
                type: 'integer',
                title: 'Update period'
              }),

              fetchCharts: handlerField(
                'fetchCharts',
                {
                  type: 'boolean',
                  title: 'Fetch charts'
                }
              ),

              chartQueryPeriod: handlerField(
                'chartQueryPeriod',
                {
                  type: 'integer',
                  title: 'Chart query period'
                }
              ),

              chartProxyMode: handlerField(
                'chartProxyMode',
                {
                  type: 'string',
                  title: 'Chart proxy mode',
                  enum: [
                    'never',
                    'always',
                    'sameHost'
                  ]
                }
              ),

              ignoreTimestamp: handlerField(
                'ignoreTimestamp',
                {
                  type: 'boolean',
                  title: 'Ignore timestamps'
                }
              ),

              sendData: handlerField('sendData', {
                type: 'boolean',
                title: 'Send data'
              }),

              userName: handlerField('userName', {
                type: 'string',
                title: 'Signal K username'
              }),

              password: handlerField('password', {
                type: 'string',
                title: 'Signal K password',
                description:
                  'Leave empty to preserve the existing password.'
              }),

              sendWp: handlerField('sendWp', {
                type: 'boolean',
                title: 'Send waypoints'
              }),

              legPaths: handlerField('legPaths', {
                type: 'string',
                title: 'Leg paths',
                enum: [
                  'v1',
                  'v2',
                  'both'
                ]
              }),

              sendNotifications: handlerField(
                'sendNotifications',
                {
                  type: 'boolean',
                  title: 'Send notifications'
                }
              ),

              receiveNotifications: handlerField(
                'receiveNotifications',
                {
                  type: 'boolean',
                  title: 'Receive notifications'
                }
              ),

              notifyWhiteList: handlerField(
                'notifyWhiteList',
                {
                  type: 'string',
                  title: 'Notification whitelist'
                }
              ),

              notifyBlackList: handlerField(
                'notifyBlackList',
                {
                  type: 'string',
                  title: 'Notification blacklist'
                }
              ),

              notifyIgnoreMsg: handlerField(
                'notifyIgnoreMsg',
                {
                  type: 'boolean',
                  title: 'Ignore notification messages'
                }
              ),

              websocketRetry: handlerField(
                'websocketRetry',
                {
                  type: 'integer',
                  title: 'WebSocket retry'
                }
              )
            }
          }
        }
      };
    },

    async start(options: PluginOptions = {}) {
      stopped = false;

      try {
        manager = await getManager();

        if (stopped) {
          return;
        }

        const pluginDataDirectory =
          getPluginDataDirectory(app);

        const dataDirectory =
          resolveDataDirectory(
            pluginDataDirectory,
            options.dataDir
          );

        await prepareDataDirectory(dataDirectory);

        app.debug(
          `AvNav data directory: ${dataDirectory}`
        );

        const config = containerConfig(
          options,
          dataDirectory
        );

        await manager.ensureRunning(
          CONTAINER_NAME,
          config
        );

        if (stopped) {
          return;
        }

        const handlerOptions =
          resolveHandlerOptions(options.handler);

        // Master-Switch standardmäßig deaktiviert.
        if (!handlerOptions.manage) {
          app.setPluginStatus(
            'AvNav Daily running; handler management disabled'
          );
          return;
        }

        await waitForConfig(dataDirectory);

        if (stopped) {
          return;
        }

        // AvNav stoppen, bevor die XML bearbeitet wird.
        await manager.stop(CONTAINER_NAME);

        try {
          const result =
            await updateSignalKHandler(
              dataDirectory,
              handlerOptions
            );

          app.debug(
            result.changed
              ? `AvNav handler updated; backup: ${result.backup}`
              : 'AvNav handler unchanged'
          );
        } finally {
          if (!stopped) {
            await manager.start(CONTAINER_NAME);
          }
        }

        if (!stopped) {
          app.setPluginStatus(
            'AvNav Daily running; Signal K handler managed'
          );
        }
      } catch (error: unknown) {
        const message =
          error instanceof Error
            ? error.message
            : String(error);

        app.error(message);
        app.setPluginError(message);
      }
    },

    async stop() {
      stopped = true;

      if (manager) {
        await manager.stop(CONTAINER_NAME);
      }

      manager = null;
    }
  };
};

export {};
