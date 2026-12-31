/** Edits single elements of AvNav's configuration and keeps everything else. */

export type Attributes = Map<string, string>;

const ENTITIES: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>'
};
const CONFIG_END = /<\/AVNServer\s*>(?![\s\S]*<\/AVNServer\s*>)/;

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

function serialize(attributes: Attributes): string {
  return [...attributes]
    .map(([key, value]) => ` ${key}="${escapeXml(value)}"`)
    .join('');
}

/** Whether AvNav has written the file completely. */
export function isCompleteConfig(xml: string): boolean {
  return CONFIG_END.test(xml);
}

/**
 * Calls edit for every element with this name that is not commented out. An
 * element is only rewritten if edit returns other attributes; null removes it
 * (only for elements without content).
 */
export function editElements(
  xml: string,
  name: string,
  edit: (attributes: Attributes) => Attributes | null
): { xml: string; found: number } {
  // Also matches comments, so that commented-out elements do not count.
  const pattern = new RegExp(
    `<!--[\\s\\S]*?-->|<${name}((?:\\s+[\\w:.-]+\\s*=\\s*(?:"[^"]*"|'[^']*'))*)\\s*` +
      `(?:(/)>|>(\\s*</${name}\\s*>)?)`,
    'g'
  );
  let found = 0;

  const updated = xml.replace(
    pattern,
    (match: string, raw = '', slash = '', closing = '') => {
      if (match.startsWith('<!--')) return match;
      found++;

      const before: Attributes = new Map();
      for (const [, key, double, single] of raw.matchAll(
        /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
      )) {
        before.set(key, unescapeXml(double ?? single));
      }

      const after = edit(new Map(before));
      if (!after) return slash || closing ? '' : match;
      if (serialize(after) === serialize(before)) return match;
      return `<${name}${serialize(after)}${slash}>${closing}`;
    }
  );
  return { xml: updated, found };
}

export function addElement(
  xml: string,
  name: string,
  attributes: Attributes
): string {
  if (!isCompleteConfig(xml)) throw new Error('No </AVNServer> found');
  return xml.replace(
    CONFIG_END,
    end => `<${name}${serialize(attributes)}/>\n${end}`
  );
}

/** Sets attributes; AvNav's notation of a value that already fits is kept. */
export function setAttributes(
  attributes: Attributes,
  values: Record<string, string | number | boolean>
): Attributes {
  for (const [key, value] of Object.entries(values)) {
    const current = attributes.get(key);
    if (typeof value !== 'boolean') attributes.set(key, String(value));
    else if (current?.toLowerCase() !== String(value)) {
      attributes.set(key, value ? 'True' : 'False');
    }
  }
  return attributes;
}
