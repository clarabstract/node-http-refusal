// The Content-Type and Accept checks a JSON endpoint makes before reading a body.

/**
 * The media type of a Content-Type header, lowercased and without its
 * parameters; null when there is none, or when it names a charset other than
 * UTF-8 (quoted or not, in any case).
 */
export function utf8MediaType(header: string | undefined): string | null {
  if (!header) return null;
  const [type = '', ...params] = header.split(';').map((part) => part.trim().toLowerCase());
  for (const param of params) {
    const [name, value] = param.split('=').map((part) => part.trim());
    if (name === 'charset' && value?.replace(/^"|"$/g, '') !== 'utf-8') return null;
  }
  return type;
}

/**
 * Whether an Accept header lets the answer be `application/json`: the most
 * specific range that covers it (`application/json`, `application/*`, `*\/*`)
 * must have a q above 0. No header, or an empty one, accepts anything.
 */
export function acceptsJson(header: string | undefined): boolean {
  if (header === undefined || header.trim() === '') return true;
  let best: { specificity: number; q: number } | undefined;
  for (const range of header.split(',')) {
    const [type = '', ...params] = range.split(';').map((part) => part.trim().toLowerCase());
    const specificity = type === 'application/json' ? 3 : type === 'application/*' ? 2 : type === '*/*' ? 1 : 0;
    if (specificity === 0) continue;
    let q = 1;
    for (const param of params) {
      const [name, value] = param.split('=').map((part) => part.trim());
      if (name === 'q') q = Number(value);
    }
    if (Number.isNaN(q)) q = 0;
    if (!best || specificity > best.specificity) best = { specificity, q };
  }
  return best !== undefined && best.q > 0;
}
