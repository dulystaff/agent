// Reads the plists the installer writes: dict, array, string, true and false. Anything else throws, so a new kind is noticed.
export function parsePlist(xml: string): Record<string, unknown> {
  // Tags and the text between them; text that is only white space is dropped.
  const tokens = [...xml.replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>/g, '').matchAll(/<(\/?)([a-z]+)(?:\s[^>]*)?(\/?)>|([^<]+)/g)].filter((t) => t[4] === undefined || t[4].trim() !== '');
  let i = 0;
  const must = (ok: boolean) => { if (!ok) throw new Error(`plist: not what was expected at token ${i}`); };
  const unescape = (s: string) => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  const closes = (name: string) => tokens[i]?.[1] === '/' && tokens[i]?.[2] === name;
  const value = (): unknown => {
    const t = tokens[i++]!;
    const name = t[2]!;
    if (t[3] === '/') { if (name === 'true' || name === 'false') return name === 'true'; throw new Error(`plist: <${name}/> is not read`); }
    if (name === 'string') {
      const text = tokens[i]?.[4] !== undefined ? tokens[i++]![4]! : '';
      must(closes('string')); i++;
      return unescape(text);
    }
    if (name === 'array') { const out: unknown[] = []; while (!closes('array')) out.push(value()); i++; return out; }
    if (name === 'dict') {
      const out: Record<string, unknown> = {};
      while (!closes('dict')) {
        must(tokens[i]?.[2] === 'key'); i++;
        const key = unescape(tokens[i++]![4]!);
        must(closes('key')); i++;
        out[key] = value();
      }
      i++;
      return out;
    }
    if (name === 'plist') { const v = value(); must(closes('plist')); i++; return v; }
    throw new Error(`plist: <${name}> is not read`);
  };
  return value() as Record<string, unknown>;
}
