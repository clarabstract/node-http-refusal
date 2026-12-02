import type { IncomingMessage, ServerResponse } from 'node:http';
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
 */
export function closeConnectionAfterAnswer(req: IncomingMessage, res: ServerResponse): void {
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
 */
export function takeRequestInTurn(req: IncomingMessage, res: ServerResponse, handle: () => void | Promise<void>): void | Promise<void> {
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
  res.writeHead(status, { ...headers, 'content-length': String(length), connection: 'close' });
  res.end(req.method === 'HEAD' ? undefined : body);
}
