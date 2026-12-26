/** Fields of AvNav's /api/config/status used here. */
interface AvnavStatus {
  handler?: {
    configname?: string;
    info?: { items?: { name: string; status: string; info: string }[] };
  }[];
}

export interface AvnavInfo {
  /** null while AvNav does not answer. */
  version: string | null;
  /** What AvNav reports about its connection to Signal K. */
  signalk: { name: string; status: string; info: string }[];
  /** The o-charts provider crashes and AvNav starts it again and again. */
  ochartsFailing: boolean;
}

async function get<T>(port: number, path: string): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: AbortSignal.timeout(2000)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
}

export async function queryAvnav(port: number): Promise<AvnavInfo> {
  try {
    const [{ version }, { handler }] = await Promise.all([
      get<{ version: string }>(port, '/api/version'),
      get<AvnavStatus>(port, '/api/config/status')
    ]);
    const itemsOf = (name: string) =>
      handler?.find(entry => entry.configname === name)?.info?.items ?? [];
    const ocharts = itemsOf('AVNPluginHandler').find(
      item => item.name === 'system-ochartsng'
    );

    // Pick the fields: AvNav's answer also contains the Signal K password.
    return {
      version,
      signalk: itemsOf('AVNSignalKHandler').map(({ name, status, info }) => ({
        name,
        status,
        info
      })),
      ochartsFailing: /^provider restarted/.test(ocharts?.info ?? '')
    };
  } catch {
    return { version: null, signalk: [], ochartsFailing: false };
  }
}
