// The Content-Type and Accept checks an endpoint makes before reading a body.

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
 * The first of `mediaTypes` (lowercase `type/subtype`, in the order the server
 * prefers them) that an Accept header lets the answer be, or null when it
 * rules them all out. For each, the most specific range that covers it
 * (`type/subtype`, then `type/*`, then `*\/*`; the first of equals) must have
 * a q above 0; a q that isn't a number counts as 0. No header, or an empty
 * one, lets the answer be the first.
 */
export function answerMediaType(header: string | undefined, mediaTypes: readonly string[]): string | null {
  if (header === undefined || header.trim() === '') return mediaTypes[0] ?? null;
  const ranges = header.split(',').map((range) => {
    const [type = '', ...params] = range.split(';').map((part) => part.trim().toLowerCase());
    let q = 1;
    for (const param of params) {
      const [name, value] = param.split('=').map((part) => part.trim());
      if (name === 'q') q = Number(value);
    }
    return { type, q: Number.isNaN(q) ? 0 : q };
  });
  for (const mediaType of mediaTypes) {
    const wildcard = `${mediaType.split('/')[0]}/*`;
    let best: { specificity: number; q: number } | undefined;
    for (const { type, q } of ranges) {
      const specificity = type === mediaType ? 3 : type === wildcard ? 2 : type === '*/*' ? 1 : 0;
      if (specificity > (best?.specificity ?? 0)) best = { specificity, q };
    }
    if (best !== undefined && best.q > 0) return mediaType;
  }
  return null;
}
