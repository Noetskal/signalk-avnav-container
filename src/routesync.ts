import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { writeAtomic } from './avnavconfig';
import {
  fromResource,
  parseGpx,
  signature,
  toGpx,
  toResource,
  type RoutePoint,
  type RouteResource
} from './route';

const EXTENSION = '.gpx';
const STATE_FILE = 'route-sync.json';

/** The part of Signal K's resources API used here. */
export interface ResourcesApi {
  listResources(
    type: 'routes',
    query: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
  setResource(
    type: 'routes',
    id: string,
    data: Record<string, unknown>
  ): Promise<void>;
}

/** The same route on both sides, and its content after the last sync. */
interface Pair {
  file: string;
  id: string;
  signature: string;
}

interface Side {
  points: RoutePoint[];
  signature: string;
  changed: number;
}

export interface SyncResult {
  /** Routes that are the same on both sides. */
  synced: number;
  /** Messages about routes that could not be synced. */
  problems: string[];
}

/** A file name AvNav accepts (see its clean_filename), without extension. */
function fileName(name: string | undefined): string {
  const clean = (name ?? '')
    .replace(/[\u0000-\u001f\u007f"*/:<>?\\|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|^__avn\./, '')
    .slice(0, 80)
    .trim();
  return clean || 'Route';
}

/**
 * Keeps the routes of AvNav and Signal K the same.
 *
 * Nothing is ever deleted: a route removed on one side stays on the other and is
 * not copied back. If both sides changed, the newer one wins and the older one
 * is kept as a separate route. Names are only used for the first copy.
 */
export class RouteSync {
  private pairs: Pair[] | null = null;

  constructor(
    private readonly routesDir: string,
    private readonly stateDir: string,
    private readonly api: ResourcesApi
  ) {}

  async sync(): Promise<SyncResult> {
    this.pairs ??= await this.load();
    const before = JSON.stringify(this.pairs);

    const resources = (await this.api.listResources('routes', {})) as Record<
      string,
      RouteResource
    >;
    const { files, names } = await this.readFiles();
    const active = await this.activeRoute();
    const problems: string[] = [];
    let synced = 0;

    const attempt = async (name: string, job: () => Promise<boolean>) => {
      try {
        if (await job()) synced++;
      } catch (error) {
        problems.push(
          `${name}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    };

    // Pair new files with routes of the same name, so that they are not doubled.
    const pairedFiles = new Set(this.pairs.map(pair => pair.file));
    const pairedIds = new Set(this.pairs.map(pair => pair.id));
    for (const file of files.keys()) {
      if (pairedFiles.has(file)) continue;
      const match = Object.entries(resources).find(
        ([id, resource]) =>
          !pairedIds.has(id) &&
          fileName(resource.name) === file &&
          fromResource(resource)
      );
      if (!match) continue;
      this.pairs.push({ file, id: match[0], signature: '' });
      pairedFiles.add(file);
      pairedIds.add(match[0]);
    }

    for (const pair of this.pairs) {
      const file = files.get(pair.file);
      const resource = resources[pair.id];
      const other = resource && this.side(resource);
      // Deleted on one side, or not usable at the moment.
      if (!file || !other) continue;

      await attempt(pair.file, async () => {
        if (file.signature !== other.signature) {
          const fileChanged = file.signature !== pair.signature;
          const otherChanged = other.signature !== pair.signature;
          const useFile =
            fileChanged && (!otherChanged || file.changed >= other.changed);

          // AvNav would keep navigating by the old route.
          if (!useFile && pair.file === active) return false;

          if (fileChanged && otherChanged) {
            const old = useFile ? other : file;
            const date = new Date(old.changed).toISOString();
            const copy = this.freeName(
              `${pair.file} (old ${date.slice(0, 10)})`,
              names
            );
            // Reaches Signal K as a new route with the next sync.
            await this.writeFile(copy, old.points);
          }
          if (useFile) {
            await this.api.setResource(
              'routes',
              pair.id,
              toResource(pair.file, file.points, resource)
            );
          } else {
            await this.writeFile(pair.file, other.points);
          }
          pair.signature = useFile ? file.signature : other.signature;
        } else {
          pair.signature = file.signature;
        }
        return true;
      });
    }

    for (const [name, file] of files) {
      if (pairedFiles.has(name)) continue;
      await attempt(name, async () => {
        const id = randomUUID();
        await this.api.setResource('routes', id, toResource(name, file.points));
        this.pairs?.push({ file: name, id, signature: file.signature });
        return true;
      });
    }

    for (const [id, resource] of Object.entries(resources)) {
      const other = this.side(resource);
      if (pairedIds.has(id) || !other) continue;
      await attempt(resource.name ?? id, async () => {
        const name = this.freeName(fileName(resource.name), names);
        await this.writeFile(name, other.points);
        this.pairs?.push({ file: name, id, signature: other.signature });
        return true;
      });
    }

    // Forget what is gone on both sides. An empty list may also mean that the
    // provider of the routes is not ready yet.
    if (Object.keys(resources).length > 0) {
      this.pairs = this.pairs.filter(
        pair => names.has(pair.file) || pair.id in resources
      );
    }
    if (JSON.stringify(this.pairs) !== before) await this.save();
    return { synced, problems };
  }

  private side(resource: RouteResource): Side | null {
    const points = fromResource(resource);
    return (
      points && {
        points,
        signature: signature(points),
        changed: new Date(resource.timestamp ?? 0).getTime() || 0
      }
    );
  }

  /** `names` also contains the files that cannot be synced. */
  private async readFiles(): Promise<{
    files: Map<string, Side>;
    names: Set<string>;
  }> {
    const files = new Map<string, Side>();
    const names = new Set<string>();
    for (const entry of (await fs.readdir(this.routesDir)).sort()) {
      // AvNav's unfinished uploads start with "__avn.".
      if (!entry.endsWith(EXTENSION) || entry.startsWith('__avn.')) continue;
      const name = entry.slice(0, -EXTENSION.length);
      const file = path.join(this.routesDir, entry);
      names.add(name);
      const points = parseGpx(await fs.readFile(file, 'utf8'));
      if (!points) continue;
      const { mtimeMs } = await fs.stat(file);
      files.set(name, { points, signature: signature(points), changed: mtimeMs });
    }
    return { files, names };
  }

  /** The route AvNav currently navigates by. */
  private async activeRoute(): Promise<string | null> {
    try {
      const leg = JSON.parse(
        await fs.readFile(path.join(this.routesDir, 'currentLeg.json'), 'utf8')
      );
      const name = leg?.active && leg.currentRoute?.name;
      return typeof name === 'string' ? name.replace(/\.gpx$/, '') : null;
    } catch {
      return null;
    }
  }

  private freeName(wanted: string, names: Set<string>): string {
    let name = wanted;
    for (let i = 2; names.has(name); i++) name = `${wanted} (${i})`;
    names.add(name);
    return name;
  }

  private writeFile(name: string, points: RoutePoint[]): Promise<void> {
    return writeAtomic(
      path.join(this.routesDir, name + EXTENSION),
      toGpx(name, points),
      0o644
    );
  }

  private async load(): Promise<Pair[]> {
    try {
      const file = path.join(this.stateDir, STATE_FILE);
      const { pairs } = JSON.parse(await fs.readFile(file, 'utf8'));
      return Array.isArray(pairs) ? pairs : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private save(): Promise<void> {
    return writeAtomic(
      path.join(this.stateDir, STATE_FILE),
      JSON.stringify({ pairs: this.pairs }),
      0o600
    );
  }
}
