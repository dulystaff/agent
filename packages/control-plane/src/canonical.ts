import { createHash } from 'node:crypto';

export const sha256hex = (s: string | Uint8Array): string => createHash('sha256').update(s).digest('hex');

// JSON with the keys sorted at every level and no whitespace: the same value always gives the same text, so it can be hashed.
// It takes null, booleans, strings, finite numbers, arrays and plain objects, and throws on anything else, undefined and
// NaN or Infinity included: JSON.stringify would drop or blank those, and the hash would then cover less than the entry says.
// The error names the place, never the value, so it is safe to log.
export function canonical(v: unknown): string {
  return walk(v, '$');
}

function walk(v: unknown, at: string): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'string': return JSON.stringify(v);
    case 'boolean': return v ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(v)) throw new Error(`canonical: ${at} is not a finite number`);
      return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) return `[${Array.from(v, (x: unknown, i) => walk(x, `${at}[${i}]`)).join(',')}]`; // a hole in the array reads as undefined
      const proto = Object.getPrototypeOf(v) as unknown;
      if (proto !== Object.prototype && proto !== null) throw new Error(`canonical: ${at} is not a plain object`); // a Date or a Map would be written as something else
      const o = v as Record<string, unknown>;
      return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${walk(o[k], `${at}.${k}`)}`).join(',')}}`;
    }
    default: throw new Error(`canonical: ${at} is ${typeof v}, which is not JSON`);
  }
}
