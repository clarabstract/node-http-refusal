import type { IncomingMessage, ServerResponse } from 'node:http';

// What can be learnt from a request before its body is read, and reading
// the body up to a limit.

/**
 * The path of a request target, to be compared exactly and case-sensitively:
 * only the query string is cut, nothing is decoded or normalised, so
 * `/%67raphql`, `//graphql`, `/graphql/` and `/GRAPHQL` are each their own
 * path. Only an origin-form target (starting with `/`) has a path; an
 * absolute-form target (`http://host/graphql`), `*` or none gets null.
 */
export function requestPath(target: string | undefined): string | null {
  if (typeof target !== 'string' || target[0] !== '/') return null;
  const query = target.indexOf('?');
  return query === -1 ? target : target.slice(0, query);
}

/** A request's headers read by name, in any case; a repeated header's values joined with `, `. A WHATWG `Headers` reads the same. */
export function headersOf(req: IncomingMessage): { get(name: string): string | null } {
  return {
    get(name: string) {
      const value = req.headers[name.toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value.join(', ') : value;
    },
  };
}

/** Whether the request says it has a body: chunked, or a length other than 0. */
export function hasBody(req: IncomingMessage): boolean {
  const length = req.headers['content-length'];
  return req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

// Node's own test for a request that waits for `100 Continue`.
const EXPECTS_CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i;

/**
 * Sends `100 Continue` to an HTTP/1.1 or HTTP/2 request that asked for it, unless an
 * answer has already been started. Call it once every check the headers
 * allow has passed: the server must route `checkContinue` to the same
 * listener as `request`, so that Node sends none by itself.
 */
export function sendContinueIfAsked(req: IncomingMessage, res: ServerResponse): void {
  if ((req.httpVersion !== '1.1' && req.httpVersionMajor !== 2) || !EXPECTS_CONTINUE.test(req.headers.expect ?? '')) return;
  if (res.headersSent || res.writableEnded) return;
  res.writeContinue();
}

/** The largest request body a service accepts unless its settings say otherwise: 1 MiB. */
export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;

/**
 * A `maxRequestBodySize` setting, or the default when it is left out. Adds a
 * line to `problems` unless it is a whole number of bytes, at least 1.
 */
export function readMaxRequestBodySize(given: unknown, problems: string[]): number {
  const size = given ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!Number.isSafeInteger(size) || (size as number) < 1) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  return size as number;
}

/** What `readBody` gives for a body over its limit. */
export const TOO_LARGE = Symbol('too large');

/**
 * The body, or `TOO_LARGE` as soon as it passes `limit` bytes, whether or not
 * a length was stated: reading then stops, and the request is left paused
 * for an answer that closes the connection. Rejects if the request closes
 * before its body ends (the client went away).
 */
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer | typeof TOO_LARGE> {
  return new Promise((resolve, reject) => {
    if (req.destroyed) {
      reject(new Error('the request closed before its body was read'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
      req.off('error', onClose);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > limit) {
        done();
        req.pause();
        resolve(TOO_LARGE);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      done();
      resolve(Buffer.concat(chunks));
    };
    const onClose = () => {
      done();
      reject(new Error('the request closed before its body ended'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
    req.on('error', onClose);
  });
}
