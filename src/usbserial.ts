import { CONFIG_FILE } from './handler';

/** What the plugin does with AvNav's reader for USB serial devices. */
export const USB_SERIAL_MODES = ['keep', 'on', 'off'] as const;
export type UsbSerialMode = (typeof USB_SERIAL_MODES)[number];

// Also matches comments, so that commented-out readers do not count.
const READER_PATTERN =
  /<!--[\s\S]*?-->|<AVNUsbSerialReader((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)(\s*\/?>)/g;
const ENABLED_PATTERN = /(\s)enabled\s*=\s*(?:"([^"]*)"|'([^']*)')/;
const CONFIG_END = /<\/AVNServer\s*>(?![\s\S]*<\/AVNServer\s*>)/;

export function isCompleteConfig(xml: string): boolean {
  return CONFIG_END.test(xml);
}

/**
 * Turns the whole reader on or off. By default AvNav opens every USB serial
 * device, also one that another program uses. allowUnknown="false" is not
 * enough: up to image 20261112, AvNav opens unknown devices nevertheless.
 */
export function updateUsbSerialXml(xml: string, mode: UsbSerialMode): string {
  if (mode === 'keep') return xml;

  const value = mode === 'on' ? 'True' : 'False';
  let found = false;

  const updated = xml.replace(
    READER_PATTERN,
    (match: string, attributes: string, end: string) => {
      if (match.startsWith('<!--')) return match;
      found = true;

      const enabled = ENABLED_PATTERN.exec(attributes);
      // AvNav treats a missing value as enabled.
      const current = enabled ? (enabled[2] ?? enabled[3]) : 'True';
      if (current.toLowerCase() === value.toLowerCase()) return match;

      const changed = enabled
        ? attributes.replace(ENABLED_PATTERN, `$1enabled="${value}"`)
        : `${attributes} enabled="${value}"`;
      return `<AVNUsbSerialReader${changed}${end}`;
    }
  );
  if (found) return updated;

  // Without an entry the default depends on the AvNav version.
  if (!isCompleteConfig(xml)) {
    throw new Error(`No </AVNServer> found in ${CONFIG_FILE}`);
  }
  return xml.replace(
    CONFIG_END,
    end => `<AVNUsbSerialReader enabled="${value}"/>\n${end}`
  );
}
