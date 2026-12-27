import { createHash } from 'node:crypto';

import { escapeXml, unescapeXml } from './handler';

/** What AvNav and Signal K both know about a route. */
export interface RoutePoint {
  lat: number;
  lon: number;
  name: string;
}

interface PointMeta {
  name?: string;
  href?: string;
  [key: string]: unknown;
}

/** A route as the resources API returns it. */
export interface RouteResource {
  name?: string;
  description?: string;
  distance?: number;
  timestamp?: string | Date;
  $source?: string;
  feature?: {
    type?: string;
    geometry?: { type?: string; coordinates?: number[][] };
    properties?: { coordinatesMeta?: PointMeta[]; [key: string]: unknown };
  };
  [key: string]: unknown;
}

const cleanName = (name: unknown) =>
  typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';

/** null for anything that is not a usable position. */
function toPoint(lat: number, lon: number, name: unknown): RoutePoint | null {
  const valid =
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180;
  return valid ? { lat, lon, name: cleanName(name) } : null;
}

/** A route needs two points; incomplete ones are not synced. */
function complete(points: (RoutePoint | null)[]): RoutePoint[] | null {
  return points.length >= 2 && points.every(point => point !== null)
    ? (points as RoutePoint[])
    : null;
}

/**
 * The points of a GPX file, or null if it does not hold exactly one valid
 * route. Writing such a file back would lose the rest of it.
 */
export function parseGpx(xml: string): RoutePoint[] | null {
  const text = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_all, raw: string) =>
      escapeXml(raw)
    );
  if (/<(?:\w+:)?(trk|wpt)[\s>]/.test(text)) return null;

  const routes = [
    ...text.matchAll(/<((?:\w+:)?rte)(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/g)
  ];
  if (routes.length !== 1) return null;

  const points = [
    ...routes[0][2].matchAll(
      /<((?:\w+:)?rtept)(\s[^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>)/g
    )
  ].map(([, , attributes, body]) => {
    const attribute = (key: string) => {
      const match = new RegExp(`\\s${key}\\s*=\\s*["']([^"']*)["']`).exec(
        attributes
      );
      return match?.[1].trim() ? Number(match[1]) : NaN;
    };
    const name = /<((?:\w+:)?name)>([\s\S]*?)<\/\1\s*>/.exec(body ?? '');
    return toPoint(
      attribute('lat'),
      attribute('lon'),
      unescapeXml(name?.[2] ?? '')
    );
  });
  return complete(points);
}

/** The same elements as in the files AvNav writes itself. */
export function toGpx(name: string, points: RoutePoint[]): string {
  const rows = points.map(
    point =>
      `        <rtept lon="${point.lon}" lat="${point.lat}">\n` +
      `            <name>${escapeXml(point.name)}</name>\n` +
      '        </rtept>\n'
  );
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<gpx>\n    <rte>\n' +
    `        <name>${escapeXml(name)}</name>\n${rows.join('')}` +
    '    </rte>\n</gpx>\n'
  );
}

export function fromResource(resource: RouteResource): RoutePoint[] | null {
  const { geometry, properties } = resource.feature ?? {};
  const coordinates = geometry?.coordinates;
  if (geometry?.type !== 'LineString' || !Array.isArray(coordinates)) {
    return null;
  }
  return complete(
    coordinates.map(([lon, lat], index) =>
      toPoint(lat, lon, properties?.coordinatesMeta?.[index]?.name)
    )
  );
}

function distance(points: RoutePoint[]): number {
  const rad = Math.PI / 180;
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]];
    const h =
      Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
      Math.cos(a.lat * rad) *
        Math.cos(b.lat * rad) *
        Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
    sum += 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  return Math.round(sum);
}

/**
 * The route for Signal K. What AvNav does not know, such as the description, is
 * taken from the existing route; notes on a point only if it is unchanged.
 */
export function toResource(
  name: string,
  points: RoutePoint[],
  existing: RouteResource = {}
): RouteResource {
  const { timestamp, $source, ...rest } = existing;
  const properties = existing.feature?.properties ?? {};
  const known = new Map(
    (fromResource(existing) ?? []).map((point, index) => [
      signature([point]),
      properties.coordinatesMeta?.[index]
    ])
  );

  return {
    ...rest,
    name: existing.name ?? name,
    distance: distance(points),
    feature: {
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: points.map(point => [point.lon, point.lat])
      },
      properties: {
        ...properties,
        coordinatesMeta: points.map(
          point => known.get(signature([point])) ?? { name: point.name }
        )
      }
    }
  };
}

/** Equal for routes with the same points; six decimals are about 0.1 m. */
export function signature(points: RoutePoint[]): string {
  const content = points.map(({ lat, lon, name }) => [
    lat.toFixed(6),
    lon.toFixed(6),
    name
  ]);
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}
