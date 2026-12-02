import type { IncomingMessage, ServerResponse } from 'node:http';
import { constants, type Http2ServerResponse } from 'node:http2';
import type { Socket } from 'node:net';

// How a connection ends after a refusal, and which requests a connection
// takes.

/**
 * The most requests that may wait on one connection behind a request not yet
 * answered. One more and the connection is dropped at once, unanswered.
 */
export const MAX_WAITING_REQUESTS = 8;

/**
 * Destroys the connection once the answer now being written (which must carry
 * `Connection: close`) has been handed to the operating system. Nothing more
 * is read from it: a client still sending its body may see a reset instead of
 * the answer.
 *
 * Over HTTP/2 the connection is every caller's, so only this request's stream
 * ends: once the whole answer is written, a request still open is reset with
 * NO_ERROR (RFC 9113 section 8.1), which tells the client to send no more of
 * its body, and whatever of the body Node already holds is dropped. The
 * session stays open, and its other streams are untouched. An answer that
 * can have no body (to a HEAD, or a 204 or 304) is not followed by a reset.
 */
export function closeConnectionAfterAnswer(req: IncomingMessage, res: ServerResponse): void {
  if (req.httpVersionMajor === 2) {
    const stream = (res as unknown as Http2ServerResponse).stream;
    // The answer ends with its trailers, which Node's compatibility response sends on setImmediate from its own
    // 'wantTrailers' listener, added before this one; so this setImmediate runs after that, and the reset follows the
    // whole answer. Node's docs don't promise that order (connect-node leans on it too); test/http2.test.ts pins it.
    stream.once('wantTrailers', () => {
      setImmediate(() => {
        if (stream.destroyed) return;
        // A request that has already ended has nothing left to stop.
        if (stream.state.remoteClose === 0) stream.close(constants.NGHTTP2_NO_ERROR);
        // Drops what of the body Node already holds, a flow-control window at most: Node never destroys a stream
        // whose paused request still holds part of its body.
        req.resume();
      });
    });
    return;
  }
  const socket = req.socket;
  // Node's own 'finish' listener runs first and only starts a graceful close.
  res.once('finish', () => socket.destroy());
}

/** Requests waiting on each connection; a count, so a closed connection leaves nothing behind. */
const waiting = new WeakMap<Socket, number>();

/**
 * Runs `handle` for a request only when it is this connection's turn.
 *
 * Node parses requests pipelined on one connection as they arrive and hands
 * each to the server at once, before the one ahead of it is answered. So a
 * request whose answer is queued behind another waits until Node gives it the
 * connection, which Node never does after an answer that closes it: nothing
 * pipelined behind a refusal runs. At most `MAX_WAITING_REQUESTS` wait on one
 * connection; one more drops the connection at once, unanswered.
 *
 * HTTP/2 has no pipelining: its streams are independent, so each runs at
 * once. The server's `maxConcurrentStreams` bounds them.
 */
export function takeRequestInTurn(req: IncomingMessage, res: ServerResponse, handle: () => void | Promise<void>): void | Promise<void> {
  if (req.httpVersionMajor === 2) return handle();
  const socket = req.socket as Socket;
  if (socket.destroyed) return;
  if (res.socket) return handle();
  const count = (waiting.get(socket) ?? 0) + 1;
  if (count > MAX_WAITING_REQUESTS) {
    socket.destroy();
    return;
  }
  waiting.set(socket, count);
  // Never settles if the connection closes first; it is collected with it.
  return new Promise<void>((resolve, reject) => {
    res.once('socket', () => {
      waiting.set(socket, (waiting.get(socket) ?? 1) - 1);
      try {
        resolve(handle());
      } catch (error) {
        reject(error);
      }
    });
  });
}

/**
 * Answers and ends the connection: writes `status`, `headers` and `body` with
 * `Content-Length` and `Connection: close`, then destroys the connection once
 * the answer is written, so nothing more of the request is read. A HEAD gets
 * the headers only. When an answer has already been started, the connection
 * is destroyed at once instead.
 *
 * Over HTTP/2 it ends the request's stream where HTTP/1.1 ends the
 * connection (see `closeConnectionAfterAnswer`), and sends no `Connection`
 * header, which HTTP/2 forbids.
 */
export function answerAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: Readonly<Record<string, string>> = {},
  body: string | Uint8Array = '',
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    res.destroy();
    return;
  }
  closeConnectionAfterAnswer(req, res);
  const length = typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength;
  res.writeHead(status, { ...headers, 'content-length': String(length), ...(req.httpVersionMajor === 2 ? {} : { connection: 'close' }) });
  res.end(req.method === 'HEAD' ? undefined : body);
}
