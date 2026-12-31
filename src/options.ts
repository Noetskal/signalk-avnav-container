/** Settings of AvNav's connection to Signal K. */
export interface HandlerOptions {
  manage?: boolean;
  /** Send the active waypoint to Signal K. */
  sendWp?: boolean;
  /** Exchange alarms in both directions. */
  alarms?: boolean;
  userName?: string;
  password?: string;
}

export interface PluginOptions {
  port?: number;
  ocharts?: boolean;
  /**
   * Names in /dev/serial/by-id of the devices AvNav reads. "all" stands for
   * settings from before 0.10: AvNav opens every USB serial device it finds.
   */
  usbDevices?: string[] | 'all';
  dataDir?: string;
  imageTag?: string;
  autoUpdate?: boolean;
  syncRoutes?: boolean;
  accessRequest?: boolean;
  handler?: HandlerOptions;
}

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Drops missing values, so that they do not count as a change in the panel. */
function compact<T extends object>(values: T): T {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined)
  ) as T;
}

/**
 * Converts settings saved by any earlier version. Settings that no longer exist
 * are dropped; converting twice changes nothing.
 */
export function migrateOptions(saved: unknown): PluginOptions {
  const raw = isObject(saved) ? saved : {};
  const old = isObject(raw.handler) ? raw.handler : {};
  const flag = (value: unknown, fallback: boolean) =>
    typeof value === 'boolean' ? value : fallback;
  const text = (value: unknown) =>
    typeof value === 'string' ? value : undefined;
  const optional = (value: unknown) =>
    typeof value === 'boolean' ? value : undefined;

  const sending = flag(old.sendData, true);
  const devices = flag(raw.passDev, false);

  return compact<PluginOptions>({
    // With host networking the port was fixed, whatever was entered before.
    port:
      raw.hostNetwork === true || typeof raw.port !== 'number'
        ? undefined
        : raw.port,
    ocharts: flag(raw.ocharts, devices),
    usbDevices: Array.isArray(raw.usbDevices)
      ? raw.usbDevices.filter(id => typeof id === 'string')
      : raw.usbDevices === 'all' || (devices && raw.usbSerial !== 'off')
        ? 'all'
        : [],
    dataDir: text(raw.dataDir),
    imageTag: text(raw.imageTag),
    autoUpdate: optional(raw.autoUpdate),
    syncRoutes: optional(raw.syncRoutes),
    // Without host networking the password was used nevertheless.
    accessRequest:
      raw.hostNetwork === false ? undefined : optional(raw.accessRequest),
    handler: compact<HandlerOptions>({
      manage: flag(old.manage, false) && flag(old.enabled, true),
      sendWp: sending && flag(old.sendWp, true),
      alarms: flag(
        old.alarms,
        sending &&
          (flag(old.sendNotifications, true) ||
            flag(old.receiveNotifications, true))
      ),
      userName: text(old.userName),
      password: text(old.password)
    })
  });
}
