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
    const items =
      handler?.find(entry => entry.configname === 'AVNSignalKHandler')?.info
        ?.items ?? [];

    // Pick the fields: AvNav's answer also contains the Signal K password.
    return {
      version,
      signalk: items.map(({ name, status, info }) => ({ name, status, info }))
    };
  } catch {
    return { version: null, signalk: [] };
  }
}
