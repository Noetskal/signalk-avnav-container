import fs from 'node:fs/promises';

/** Names here stay the same when devices are plugged in in another order. */
export const SERIAL_DIR = '/dev/serial/by-id';

export interface UsbDevice {
  id: string;
  title: string;
  /** Probably used by another program, not a source of NMEA data. */
  radio: boolean;
}

interface HostProbe {
  /** Missing before signalk-container 1.30; null means unknown. */
  probeHostDevice?(
    path: string
  ): Promise<{ exists: boolean; nodes: string[] } | null>;
}

const isDeviceId = (id: string) => /^[\w#+.:=@-]+$/.test(id) && !/^\.+$/.test(id);

/** Only names that cannot lead out of the directory. */
export function validDevices(ids: string[]): string[] {
  return [...new Set(ids)].filter(isDeviceId).sort();
}

/** "usb-u-blox_GNSS_receiver-if00" -> "u-blox GNSS receiver" */
export function deviceTitle(id: string): string {
  return (
    id
      .replace(/^usb-/, '')
      .replace(/-if\d+(-port\d+)?$/, '')
      .replace(/_+/g, ' ')
      .trim() || id
  );
}

export function describeDevice(id: string): UsbDevice {
  return {
    id,
    title: deviceTitle(id),
    radio: /zig-?bee|z-?wave|sonoff|conbee|skyconnect|slzb|thread/i.test(id)
  };
}

/**
 * The USB serial devices of the host, or null if that is unknown. Signal K may
 * itself run in a container that sees none; signalk-container then asks the host.
 */
export async function listDevices(
  host: HostProbe,
  directory = SERIAL_DIR
): Promise<UsbDevice[] | null> {
  let ids = await fs.readdir(directory).catch(() => [] as string[]);
  if (!ids.length) {
    const found = await host.probeHostDevice?.(directory).catch(() => null);
    if (!found) return null;
    ids = found.nodes;
  }
  return validDevices(ids).map(describeDevice);
}
