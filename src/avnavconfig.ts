import fs from 'node:fs/promises';
import path from 'node:path';

import { SERIAL_DIR, deviceTitle } from './usb';
import {
  addElement,
  editElements,
  setAttributes,
  type Attributes
} from './xml';

export const CONFIG_FILE = 'avnav_server.xml';
export const DEFAULT_PORT = 8080;

const HANDLER = 'AVNSignalKHandler';
const HTTP_SERVER = 'AVNHttpServer';
/** Opens every USB serial device it finds. */
const USB_READER = 'AVNUsbSerialReader';
/** Opens one serial device. */
const SERIAL_READER = 'AVNSerialReader';

export interface SignalKConnection {
  port: number;
  sendWp: boolean;
  alarms: boolean;
  userName: string;
  /** Empty: keep the password AvNav already has. */
  password: string;
  /** AvNav fetches chart tiles itself, browsers cannot reach this port. */
  proxyCharts?: boolean;
}

export function hasHandler(xml: string): boolean {
  return editElements(xml, HANDLER, attributes => attributes).found > 0;
}

/**
 * Sets up AvNav's connection to Signal K. Everything not set here, such as
 * priority or filters for notifications, can be changed in AvNav.
 */
export function updateHandlerXml(
  xml: string,
  connection: SignalKConnection
): string {
  const { port, sendWp, alarms, userName, password, proxyCharts } = connection;
  const { xml: updated, found } = editElements(xml, HANDLER, attributes =>
    setAttributes(attributes, {
      enabled: true,
      host: 'localhost',
      port,
      decodeData: true,
      // Never off: up to image 20261112, AvNav then asks for AIS targets and
      // charts every second and uses them nevertheless.
      fetchAis: true,
      fetchCharts: true,
      // AvNav also needs this to receive alarms.
      sendData: sendWp || alarms,
      sendWp,
      sendNotifications: alarms,
      receiveNotifications: alarms,
      userName,
      ...(password && { password }),
      ...(proxyCharts && { chartProxyMode: 'always' })
    })
  );

  if (found !== 1) {
    throw new Error(`Expected one ${HANDLER} in ${CONFIG_FILE}, found ${found}`);
  }
  return updated;
}

export function updatePortXml(xml: string, port: number): string {
  const set = (attributes: Attributes) =>
    Number(attributes.get('httpPort') ?? DEFAULT_PORT) === port
      ? attributes
      : setAttributes(attributes, { httpPort: port });
  const { xml: updated, found } = editElements(xml, HTTP_SERVER, set);
  return found || port === DEFAULT_PORT
    ? updated
    : addElement(xml, HTTP_SERVER, set(new Map()));
}

/**
 * Lets AvNav read exactly these devices. Its reader for all USB devices is
 * turned off, as it cannot be limited: up to image 20261112, it opens unknown
 * devices even with allowUnknown="false". Each device gets its own reader
 * instead, whose other settings can be changed in AvNav.
 */
export function updateUsbXml(
  xml: string,
  ids: string[],
  hasDevices: boolean
): string {
  const missing = new Set(ids.map(id => `${SERIAL_DIR}/${id}`));
  let updated = editElements(xml, SERIAL_READER, attributes => {
    const port = attributes.get('port') ?? '';
    // Only the plugin uses these names; AvNav itself offers /dev/ttyUSB0 etc.
    if (!port.startsWith(`${SERIAL_DIR}/`)) return attributes;
    return missing.delete(port) ? attributes : null;
  }).xml;

  for (const port of missing) {
    updated = addElement(
      updated,
      SERIAL_READER,
      setAttributes(new Map(), {
        name: deviceTitle(path.posix.basename(port)),
        port,
        baud: 115200,
        minbaud: 4800
      })
    );
  }
  // Without devices in the container there is nothing it could open.
  if (!hasDevices) return updated;

  const reader = editElements(updated, USB_READER, attributes =>
    setAttributes(attributes, { enabled: false })
  );
  // Without an entry the default depends on the AvNav version.
  return reader.found
    ? reader.xml
    : addElement(updated, USB_READER, new Map([['enabled', 'False']]));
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
 * Applies a change to avnav_server.xml and keeps the previous version as
 * backups/avnav_server.xml.bak. AvNav must not be running.
 */
export async function updateConfigFile(
  dataDir: string,
  update: (xml: string) => string
): Promise<void> {
  const file = path.join(dataDir, CONFIG_FILE);
  const original = await fs.readFile(file, 'utf8');
  const updated = update(original);

  if (updated === original) return;

  const backupDir = path.join(dataDir, 'backups');
  await fs.mkdir(backupDir, { recursive: true });
  // 0600: the file may contain the Signal K password.
  await writeAtomic(path.join(backupDir, `${CONFIG_FILE}.bak`), original, 0o600);

  const { mode } = await fs.stat(file);
  await writeAtomic(file, updated, mode & 0o777);
}
