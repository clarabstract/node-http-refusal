import type { IncomingMessage, ServerResponse } from 'node:http';
import { constants, type Http2ServerResponse } from 'node:http2';
import type { Socket } from 'node:net';
import type { NodeRequest, NodeResponse } from './types.ts';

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
 * session stays open, and its other streams are untouched. For a HEAD over
 * HTTP/2, call this after the answer has been ended, not before: Node gives
 * no sign that a HEAD's answer is out.
 */
export function closeConnectionAfterAnswer(req: NodeRequest, res: NodeResponse): void {
  if (req.httpVersionMajor === 2) {
    const stream = (res as Http2ServerResponse).stream;
    // Never stream.close() in the tick that ends the answer, or on process.nextTick after it: with the request
    // already ended and an empty answer, Node 26 aborts the process (Http2Stream::OnTrailers). Hence setImmediate.
    const endStream = (unlessTrailersToCome = false) =>
      setImmediate(() => {
        if (stream.destroyed || (unlessTrailersToCome && stream.state.localClose !== 1)) return;
        // A request that has already ended has nothing left to stop.
        if (stream.state.remoteClose === 0) stream.close(constants.NGHTTP2_NO_ERROR);
        // Drops what of the body Node already holds, a flow-control window at most: Node never destroys a stream
        // whose paused request still holds part of its body.
        req.resume();
      });
    // A HEAD's answer ends with its headers and no event says so: the stream's 'finish' comes only as it closes.
    // So for a HEAD this must be called once the answer has been ended, as answerAndClose does.
    if (req.method === 'HEAD') {
      if (res.writableEnded) endStream();
      return;
    }
    // An answer that ended with its headers (a 204, 205 or 304, or one ended with nothing written) has no trailers
    // and the stream's 'finish' follows it: our side of the stream is then closed, as it never is with trailers
    // still to come.
    stream.once('finish', () => endStream(true));
    // Any other answer ends with its trailers, which Node's compatibility response sends on setImmediate from its own
    // 'wantTrailers' listener, added before this one; so this setImmediate runs after that, and the reset follows the
    // whole answer. ('finish' comes before the trailers: a reset queued from it overtakes them.) Node's docs don't
    // promise that order (connect-node leans on it too); test/http2.test.ts pins it.
    stream.once('wantTrailers', () => endStream());
    return;
  }
  const socket = req.socket;
  // Node's own 'finish' listener runs first and only starts a graceful close.
  (res as ServerResponse).once('finish', () => socket.destroy());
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
export function takeRequestInTurn(req: NodeRequest, given: NodeResponse, handle: () => void | Promise<void>): void | Promise<void> {
  if (req.httpVersionMajor === 2) return handle();
  const res = given as ServerResponse;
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
 * the headers only, and a 204 or 304 no body and no `Content-Length`. Header
 * names are sent in lowercase; `Content-Length`, `Connection` and
 * `Transfer-Encoding` among `headers` are dropped, in any case. When an
 * answer has already been started, the connection is destroyed at once
 * instead.
 *
 * Over HTTP/2 it ends the request's stream where HTTP/1.1 ends the
 * connection (see `closeConnectionAfterAnswer`), and sends no `Connection`
 * header, which HTTP/2 forbids.
 */
export function answerAndClose(
  req: NodeRequest,
  given: NodeResponse,
  status: number,
  headers: Readonly<Record<string, string>> = {},
  body: string | Uint8Array = '',
): void {
  const res = given as ServerResponse;
  if (res.headersSent || res.writableEnded || res.destroyed) {
    res.destroy();
    return;
  }
  closeConnectionAfterAnswer(req, res);
  // The caller's headers by lowercase name, without the three this function decides: a second Content-Length or
  // Connection in another case would go out beside ours.
  const sent: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower !== 'content-length' && lower !== 'connection' && lower !== 'transfer-encoding') sent[lower] = value;
  }
  // A 204 or 304 has no body, and says nothing of one.
  const bodiless = status === 204 || status === 304;
  if (!bodiless) sent['content-length'] = String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);
  if (req.httpVersionMajor !== 2) sent['connection'] = 'close';
  res.writeHead(status, sent);
  res.end(bodiless || req.method === 'HEAD' ? undefined : body);
  // Over HTTP/2 a HEAD's stream can only be ended once its answer has been.
  if (req.httpVersionMajor === 2 && req.method === 'HEAD') closeConnectionAfterAnswer(req, res);
}
