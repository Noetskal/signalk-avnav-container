import fs from 'node:fs/promises';
import path from 'node:path';

type Value = string | number | boolean;

interface Field {
  type: 'string' | 'integer' | 'boolean';
  title: string;
  default: Value;
  description?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
}

export type HandlerOptions = Record<string, Value | null | undefined>;

export const CONFIG_FILE = 'avnav_server.xml';

/**
 * All managed attributes of <AVNSignalKHandler>.
 *
 * Single source for form, defaults and XML; the key is the attribute name.
 */
export const HANDLER_FIELDS: Record<string, Field> = {
  name: {
    type: 'string',
    title: 'Handler name',
    description: 'Leave empty to preserve the existing name.',
    default: ''
  },
  enabled: { type: 'boolean', title: 'Enabled', default: true },
  decodeData: {
    type: 'boolean',
    title: 'Position and instruments',
    default: true
  },
  fetchAis: { type: 'boolean', title: 'AIS targets', default: true },
  priority: {
    type: 'integer',
    title: 'Priority',
    default: 40,
    minimum: 10,
    maximum: 100
  },
  port: {
    type: 'integer',
    title: 'Signal K port',
    description: 'Only used for a remote Signal K host.',
    default: 3000,
    minimum: 1,
    maximum: 65535
  },
  host: {
    type: 'string',
    title: 'Signal K host',
    description:
      'Leave empty for the Signal K server on this machine ' +
      '(bridge mode: host.containers.internal, host mode: localhost).',
    default: ''
  },
  aisQueryPeriod: {
    type: 'integer',
    title: 'AIS query period (s)',
    default: 10,
    minimum: 1,
    maximum: 100
  },
  period: {
    type: 'integer',
    title: 'Update period (ms)',
    default: 1000,
    minimum: 1
  },
  fetchCharts: { type: 'boolean', title: 'Charts', default: true },
  chartQueryPeriod: {
    type: 'integer',
    title: 'Chart query period (s)',
    default: 10,
    minimum: 1,
    maximum: 100
  },
  chartProxyMode: {
    type: 'string',
    title: 'Chart proxy mode',
    default: 'sameHost',
    enum: ['never', 'always', 'sameHost']
  },
  ignoreTimestamp: {
    type: 'boolean',
    title: 'Ignore timestamps',
    default: false
  },
  sendData: {
    type: 'boolean',
    title: 'Send waypoints and alarms',
    description: 'Needs a Signal K user with write permission.',
    default: true
  },
  userName: { type: 'string', title: 'Signal K username', default: 'admin' },
  password: {
    type: 'string',
    title: 'Signal K password',
    description:
      'Leave empty to preserve the existing password. AvNav shows it to ' +
      'anyone who can open AvNav, so use a separate Signal K user.',
    default: ''
  },
  sendWp: { type: 'boolean', title: 'Send waypoints', default: true },
  legPaths: {
    type: 'string',
    title: 'Leg paths',
    default: 'both',
    enum: ['v1', 'v2', 'both']
  },
  sendNotifications: {
    type: 'boolean',
    title: 'Send notifications',
    default: true
  },
  receiveNotifications: {
    type: 'boolean',
    title: 'Receive notifications',
    default: true
  },
  notifyWhiteList: {
    type: 'string',
    title: 'Notification whitelist',
    description: 'Comma separated. Empty: all notifications.',
    default: ''
  },
  notifyBlackList: {
    type: 'string',
    title: 'Notification blacklist',
    description: 'Comma separated.',
    default: 'server.newVersion'
  },
  notifyIgnoreMsg: {
    type: 'boolean',
    title: 'Ignore notification messages',
    default: false
  },
  websocketRetry: {
    type: 'integer',
    title: 'WebSocket retry (s)',
    default: 20,
    minimum: 1
  }
};

/** An empty value for these leaves the attribute in the XML as it is. */
const KEEP_IF_EMPTY = new Set(['name', 'password']);

// Also matches comments, so that commented-out handlers do not count.
const HANDLER_PATTERN =
  /<!--[\s\S]*?-->|<AVNSignalKHandler((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;

const ENTITIES: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>'
};

export function escapeXml(value: string): string {
  return value.replace(/[&"<>\t\n\r]/g, char => `&#${char.charCodeAt(0)};`);
}

export function unescapeXml(value: string): string {
  return value.replace(
    /&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi,
    (entity, hex, decimal, name) => {
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      if (decimal) return String.fromCodePoint(Number(decimal));
      return ENTITIES[name] ?? entity;
    }
  );
}

/** Attribute values in AvNav's format, using defaults for missing settings. */
function desiredAttributes(options: HandlerOptions): Map<string, string> {
  const attributes = new Map<string, string>();

  for (const [key, field] of Object.entries(HANDLER_FIELDS)) {
    const value = options[key] ?? field.default;

    if (
      typeof value !== typeof field.default ||
      (typeof value === 'number' && !Number.isFinite(value))
    ) {
      throw new Error(`Invalid value for handler option "${key}"`);
    }

    if (value === '' && KEEP_IF_EMPTY.has(key)) continue;

    attributes.set(
      key,
      typeof value === 'boolean' ? (value ? 'True' : 'False') : String(value)
    );
  }

  return attributes;
}

export function hasHandler(xml: string): boolean {
  return [...xml.matchAll(HANDLER_PATTERN)].some(
    match => !match[0].startsWith('<!--')
  );
}

/**
 * Sets the attributes of the Signal K handler. Unknown attributes are kept;
 * if no value changes, the text is returned untouched.
 */
export function updateHandlerXml(xml: string, options: HandlerOptions): string {
  const desired = desiredAttributes(options);
  let found = 0;

  const updated = xml.replace(
    HANDLER_PATTERN,
    (match: string, rawAttributes: string, slash: string) => {
      if (match.startsWith('<!--')) return match;
      found++;

      const attributes = new Map<string, string>();
      for (const [, key, double, single] of rawAttributes.matchAll(
        /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
      )) {
        attributes.set(key, unescapeXml(double ?? single));
      }

      let changed = false;
      for (const [key, value] of desired) {
        const current = attributes.get(key);
        const same =
          HANDLER_FIELDS[key].type === 'boolean'
            ? current?.toLowerCase() === value.toLowerCase()
            : current === value;

        if (!same) {
          attributes.set(key, value);
          changed = true;
        }
      }
      if (!changed) return match;

      const serialized = [...attributes]
        .map(([key, value]) => ` ${key}="${escapeXml(value)}"`)
        .join('');

      return `<AVNSignalKHandler${serialized}${slash}>`;
    }
  );

  if (found !== 1) {
    throw new Error(
      `Expected one AVNSignalKHandler in ${CONFIG_FILE}, found ${found}`
    );
  }

  return updated;
}

/** Writes through a temporary file, so a partial file is never left behind. */
export async function writeAtomic(
  file: string,
  content: string,
  mode: number
): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;

  try {
    await fs.writeFile(temporary, content);
    await fs.chmod(temporary, mode);
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Updates avnav_server.xml and keeps the previous version as
 * backups/avnav_server.xml.bak. AvNav must not be running.
 */
export async function updateHandlerFile(
  dataDir: string,
  options: HandlerOptions
): Promise<void> {
  const file = path.join(dataDir, CONFIG_FILE);
  const original = await fs.readFile(file, 'utf8');
  const updated = updateHandlerXml(original, options);

  if (updated === original) return;

  const backupDir = path.join(dataDir, 'backups');
  await fs.mkdir(backupDir, { recursive: true });
  // 0600: the file may contain the Signal K password.
  await writeAtomic(path.join(backupDir, `${CONFIG_FILE}.bak`), original, 0o600);

  const { mode } = await fs.stat(file);
  await writeAtomic(file, updated, mode & 0o777);
}
