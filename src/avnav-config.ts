
import fs from 'node:fs/promises';
import path from 'node:path';

export interface SignalKHandlerOptions {
  manage: boolean;
  name: string;
  enabled: boolean;
  decodeData: boolean;
  fetchAis: boolean;
  priority: number;
  port: number;
  host: string;
  aisQueryPeriod: number;
  period: number;
  fetchCharts: boolean;
  chartQueryPeriod: number;
  chartProxyMode: 'never' | 'always' | 'sameHost';
  ignoreTimestamp: boolean;
  sendData: boolean;
  userName: string;
  password: string;
  sendWp: boolean;
  legPaths: 'v1' | 'v2' | 'both';
  sendNotifications: boolean;
  receiveNotifications: boolean;
  notifyWhiteList: string;
  notifyBlackList: string;
  notifyIgnoreMsg: boolean;
  websocketRetry: number;
}

/**
 * Zentrale Standardwerte.
 *
 * Diese werden sowohl für das Signal-K-Formular
 * als auch für die XML-Konfiguration verwendet.
 */
export const DEFAULT_HANDLER_OPTIONS: SignalKHandlerOptions = {
  manage: false,
  name: '',
  enabled: true,
  decodeData: true,
  fetchAis: true,
  priority: 40,
  port: 3000,
  host: 'localhost',
  aisQueryPeriod: 10,
  period: 1000,
  fetchCharts: true,
  chartQueryPeriod: 10,
  chartProxyMode: 'sameHost',
  ignoreTimestamp: false,
  sendData: true,
  userName: 'admin',
  password: '',
  sendWp: true,
  legPaths: 'both',
  sendNotifications: true,
  receiveNotifications: true,
  notifyWhiteList: '',
  notifyBlackList: 'server.newVersion',
  notifyIgnoreMsg: false,
  websocketRetry: 20
};

export interface UpdateResult {
  changed: boolean;
  file: string;
  backup?: string;
}

const CONFIG_FILE = 'avnav_server.xml';

/**
 * Ergänzt fehlende Einstellungen mit den Standardwerten.
 * Explizite false-Werte werden beibehalten.
 */
export function resolveHandlerOptions(
  options?: Partial<SignalKHandlerOptions>
): SignalKHandlerOptions {
  const supplied = Object.fromEntries(
    Object.entries(options ?? {}).filter(
      ([, value]) =>
        value !== undefined && value !== null
    )
  );

  return {
    ...DEFAULT_HANDLER_OPTIONS,
    ...supplied
  };
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseAttributes(
  tag: string
): Map<string, string> {
  const attributes = new Map<string, string>();

  const pattern =
    /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

  for (const match of tag.matchAll(pattern)) {
    attributes.set(
      match[1],
      xmlUnescape(match[2] ?? match[3] ?? '')
    );
  }

  return attributes;
}

function serializeValue(value: string | number | boolean): string {
  if (typeof value === 'boolean') {
    return value ? 'True' : 'False';
  }

  return String(value);
}

/**
 * Aktualisiert die Attribute und behält unbekannte
 * AvNav-Attribute bei.
 */
function buildHandlerTag(
  originalTag: string,
  options: SignalKHandlerOptions
): string {
  const attributes = parseAttributes(originalTag);

  const updates: Record<
    string,
    string | number | boolean
  > = {
    name: options.name,
    enabled: options.enabled,
    decodeData: options.decodeData,
    fetchAis: options.fetchAis,
    priority: options.priority,
    port: options.port,
    host: options.host,
    aisQueryPeriod: options.aisQueryPeriod,
    period: options.period,
    fetchCharts: options.fetchCharts,
    chartQueryPeriod: options.chartQueryPeriod,
    chartProxyMode: options.chartProxyMode,
    ignoreTimestamp: options.ignoreTimestamp,
    sendData: options.sendData,
    userName: options.userName,
    sendWp: options.sendWp,
    legPaths: options.legPaths,
    sendNotifications: options.sendNotifications,
    receiveNotifications: options.receiveNotifications,
    notifyWhiteList: options.notifyWhiteList,
    notifyBlackList: options.notifyBlackList,
    notifyIgnoreMsg: options.notifyIgnoreMsg,
    websocketRetry: options.websocketRetry
  };

  // Leeres Passwort: bestehendes Passwort erhalten.
  if (options.password !== '') {
    updates.password = options.password;
  }

  for (const [key, value] of Object.entries(updates)) {
    if (
      typeof value === 'number' &&
      !Number.isFinite(value)
    ) {
      throw new Error(
        `Invalid numeric value for ${key}`
      );
    }

    attributes.set(key, serializeValue(value));
  }

  const serialized = [...attributes.entries()]
    .map(
      ([key, value]) =>
        ` ${key}="${xmlEscape(value)}"`
    )
    .join('');

  return `<AVNSignalKHandler${serialized}/>`;
}

/**
 * Ersetzt eine Datei atomar über eine temporäre Datei.
 *
 * Bei fehlenden Schreibrechten wird ein Fehler gemeldet,
 * statt die XML-Datei unsicher zu überschreiben.
 */
async function replaceFile(
  file: string,
  content: string
): Promise<void> {
  const stat = await fs.stat(file);

  const temporary = path.join(
    path.dirname(file),
    `.${CONFIG_FILE}.${process.pid}.${Date.now()}.tmp`
  );

  try {
    await fs.writeFile(temporary, content, {
      encoding: 'utf8',
      mode: stat.mode & 0o777
    });

    await fs.chmod(
      temporary,
      stat.mode & 0o777
    );

    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, {
      force: true
    }).catch(() => {});

    throw error;
  }
}

/**
 * Aktualisiert die AvNav-Konfiguration.
 *
 * <dataDirectory>/
 *   avnav_server.xml
 *   backups/
 *     avnav_server.xml.bak
 */
export async function updateSignalKHandler(
  dataDirectory: string,
  options: SignalKHandlerOptions
): Promise<UpdateResult> {
  if (!path.isAbsolute(dataDirectory)) {
    throw new Error(
      'AvNav data directory must be absolute'
    );
  }

  const file = path.join(
    dataDirectory,
    CONFIG_FILE
  );

  const backupDirectory = path.join(
    dataDirectory,
    'backups'
  );

  const original = await fs.readFile(file, 'utf8');

  const pattern =
    /<AVNSignalKHandler\b[^>]*\/>/g;

  const matches = [...original.matchAll(pattern)];

  if (matches.length !== 1) {
    throw new Error(
      `Expected one AVNSignalKHandler in ${file}, ` +
      `found ${matches.length}`
    );
  }

  const oldTag = matches[0][0];
  const newTag = buildHandlerTag(oldTag, options);

  if (oldTag === newTag) {
    return {
      changed: false,
      file
    };
  }

  const updated = original.replace(
    oldTag,
    newTag
  );

  await fs.mkdir(backupDirectory, {
    recursive: true
  });

  const backup = path.join(
    backupDirectory,
    `${CONFIG_FILE}.bak`
  );

  const temporaryBackup = path.join(
    backupDirectory,
    `.${CONFIG_FILE}.${process.pid}.bak.tmp`
  );

  // Backup erstellen, bevor die XML verändert wird.
  try {
    await fs.writeFile(
      temporaryBackup,
      original,
      {
        encoding: 'utf8',
        mode: 0o600
      }
    );

    await fs.rename(
      temporaryBackup,
      backup
    );
  } catch (error) {
    await fs.rm(temporaryBackup, {
      force: true
    }).catch(() => {});

    throw error;
  }

  await replaceFile(file, updated);

  return {
    changed: true,
    file,
    backup
  };
}
