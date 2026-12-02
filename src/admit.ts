import type { IncomingMessage, ServerResponse } from 'node:http';
import { answerAndClose, takeRequestInTurn } from './connection.ts';
import { DEFAULT_MAX_REQUEST_BODY_SIZE, isBodySizeLimit, readBody, sendContinueIfAsked, TOO_LARGE } from './request.ts';

// The whole order in one function: a request's turn, the caller's check, a
// refusal or `100 Continue`, and only then its body.

/** An answer that refuses a request: sent whole, after which the connection (HTTP/1.1) or the stream (HTTP/2) is ended. */
export interface Refusal {
  status: number;
  headers?: Readonly<Record<string, string>>;
  body?: string | Uint8Array;
}

export interface AdmitOptions {
  /**
   * Decides from the request line and headers alone whether the request may
   * go on: return a `Refusal` to refuse it, nothing to admit it. It runs
   * before any of the body is read and before any `100 Continue`, may be
   * async, and must not read the body itself. If it throws, `admitRequest`
   * rejects and nothing has been answered.
   */
  check(req: IncomingMessage): Refusal | undefined | void | Promise<Refusal | undefined | void>;
  /**
   * What happens to the body of an admitted request:
   * - `'read'` (the default): it is read, up to `maxBodySize`.
   * - `'leave'`: it is left for the caller, or a library, to read; a stated
   *   length over `maxBodySize` is still refused, and `100 Continue` still
   *   sent if asked for.
   * - `'none'`: the request takes no body. Nothing is read and no
   *   `100 Continue` is sent; refuse a request that has a body in `check`.
   */
  body?: 'read' | 'leave' | 'none';
  /** The most bytes a body may have: a whole number, at least 1. `DEFAULT_MAX_REQUEST_BODY_SIZE` (1 MiB) when left out. */
  maxBodySize?: number;
  /** The refusal for a body over `maxBodySize`. A bare 413 when left out. */
  tooLarge?(req: IncomingMessage): Refusal;
}

/**
 * Admits a request or refuses it, doing the steps in the one order that
 * never reads a body it then refuses:
 *
 * 1. waits for the request's turn on its connection (HTTP/1.1 pipelining:
 *    nothing queued behind a refusal runs);
 * 2. runs `check`; a refusal is answered whole and the connection (HTTP/1.1)
 *    or the stream (HTTP/2) ended, with none of the body read;
 * 3. refuses a body whose stated length is over `maxBodySize`, the same way;
 * 4. sends `100 Continue` if the request asked for it;
 * 5. reads the body, and refuses it as soon as it passes `maxBodySize`.
 *
 * Resolves with the body (an empty Buffer when there is none) once the
 * request is admitted; with `true` for `body: 'leave'` or `'none'`; and with
 * `undefined` when the request has been dealt with and the caller must do
 * nothing more: it was refused, its client went away mid-body, or its
 * connection was dropped for holding too many requests in wait. It never
 * settles for a request whose connection closes before its turn comes.
 *
 * Works for Node's HTTP/1.1 server and for its HTTP/2 compatibility API. For
 * `100 Continue` to wait for `check`, route the server's `checkContinue`
 * event to the same listener as `request`.
 */
export function admitRequest(req: IncomingMessage, res: ServerResponse, options: AdmitOptions & { body?: 'read' }): Promise<Buffer | undefined>;
export function admitRequest(req: IncomingMessage, res: ServerResponse, options: AdmitOptions & { body: 'leave' | 'none' }): Promise<true | undefined>;
export function admitRequest(req: IncomingMessage, res: ServerResponse, options: AdmitOptions): Promise<Buffer | true | undefined>;
export function admitRequest(req: IncomingMessage, res: ServerResponse, options: AdmitOptions): Promise<Buffer | true | undefined> {
  const limit = options.maxBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!isBodySizeLimit(limit)) throw new TypeError('maxBodySize must be a whole number of bytes, at least 1');
  return new Promise((resolve, reject) => {
    let taken = false;
    const waiting = takeRequestInTurn(req, res, () => {
      taken = true;
      return admitInTurn(req, res, options, limit).then(resolve, reject);
    });
    // Not taken and not waiting: the connection was dropped, or had already gone.
    if (!taken && waiting === undefined) resolve(undefined);
  });
}

async function admitInTurn(req: IncomingMessage, res: ServerResponse, options: AdmitOptions, limit: number): Promise<Buffer | true | undefined> {
  const refuse = (refusal: Refusal): undefined => void answerAndClose(req, res, refusal.status, refusal.headers, refusal.body);
  const refusal = await options.check(req);
  if (refusal) return refuse(refusal);
  const mode = options.body ?? 'read';
  if (mode === 'none') return true;
  const tooLarge = () => refuse(options.tooLarge?.(req) ?? { status: 413 });
  if (Number(req.headers['content-length']) > limit) return tooLarge();
  sendContinueIfAsked(req, res);
  if (mode === 'leave') return true;
  let body: Buffer | typeof TOO_LARGE;
  try {
    body = await readBody(req, limit);
  } catch {
    // The client went away mid-body: nobody to answer.
    res.destroy();
    return undefined;
  }
  return body === TOO_LARGE ? tooLarge() : body;
}
