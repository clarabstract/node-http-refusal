# node-http-refusal

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions from briefs; no human has read it. It has tests
> over raw sockets and hand-written HTTP/2 frames, but treat it as
> unaudited. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

Refuse an HTTP request in Node without reading its body.

A server that checks something before it accepts a request (a credential, a
method, a content type, a size) should not have to take in a body it is
about to turn away. Node's `http` and `http2` servers make that easy to get
wrong: the body is already arriving when the listener runs; a keep-alive
connection goes on reading it after the answer unless the connection is
closed; requests pipelined behind a refused one are handed to the listener
anyway; Node sends `100 Continue` by itself unless told not to; and on
HTTP/2 the answer has to be followed by a stream reset, at the right moment.
This package does those steps, in the right order, for a check you write.

No dependencies but Node (22.15 or later). It knows nothing about what the
server serves or how it decides.

## `admitRequest`

```ts
import http from 'node:http';
import { admitRequest } from 'node-http-refusal';

const listener = async (req: http.IncomingMessage, res: http.ServerResponse) => {
  const body = await admitRequest(req, res, {
    check: (request) => (request.headers['x-api-key'] === process.env.API_KEY ? undefined : { status: 401, body: 'no key' }),
    maxBodySize: 64 * 1024,
  });
  if (body === undefined) return; // refused and answered: nothing more to do
  res.end(`got ${body.byteLength} bytes`);
};
const server = http.createServer(listener);
server.on('checkContinue', listener); // so that 100 Continue waits for the check
server.listen(8080);
```

```ts
function admitRequest(req, res, options: AdmitOptions): Promise<Buffer | true | undefined>;

interface AdmitOptions {
  check(req: IncomingMessage): Refusal | undefined | void | Promise<Refusal | undefined | void>;
  body?: 'read' | 'leave' | 'none'; // 'read' when left out
  maxBodySize?: number;             // DEFAULT_MAX_REQUEST_BODY_SIZE (1 MiB) when left out
  tooLarge?(req: IncomingMessage): Refusal; // a bare 413 when left out
}
interface Refusal {
  status: number;
  headers?: Readonly<Record<string, string>>;
  body?: string | Uint8Array;
}
```

It does these steps, in this order:

1. **Waits for the request's turn** on its connection. Over HTTP/1.1 Node
   hands pipelined requests to the listener before the one ahead is
   answered; nothing queued behind a refusal is checked or run. (HTTP/2
   streams are independent: each goes at once.)
2. **Runs `check`**, with the request line and headers readable and the body
   untouched. Return a `Refusal` to refuse, nothing to admit. It may be
   async. It must not read the body.
3. **A refusal is answered whole and the request ended**, with none of its
   body read: over HTTP/1.1 with `Connection: close` and the connection
   destroyed once the answer is written; over HTTP/2 with the stream reset
   (`NO_ERROR`) after the answer, the session kept. A HEAD gets the headers
   only, on either.
4. **A body whose stated length is over `maxBodySize` is refused** the same
   way, with `tooLarge`'s answer.
5. **`100 Continue` is sent** if the request asked for it. Only now: a
   client that waits for it never sends a body that would be refused.
6. **The body is read**, and refused with `tooLarge`'s answer as soon as it
   passes `maxBodySize`, whether or not its length was stated.

It resolves with:

- the body, a `Buffer` (empty when there is none), for an admitted request;
- `true` for an admitted request with `body: 'leave'` or `'none'`;
- `undefined` when the request has been dealt with and you must do nothing
  more: it was refused, its client went away mid-body, or its connection
  was dropped for holding more than `MAX_WAITING_REQUESTS` (8) in wait.

It never settles for a request whose connection closes before its turn
comes. If `check` throws, it rejects and nothing has been answered: answer
it yourself (`answerAndClose` with a 500, say). It throws a `TypeError` for a
`maxBodySize` that isn't a whole number of bytes, at least 1.

**`body`** says what happens to an admitted request's body:

- `'read'`: steps 4 to 6.
- `'leave'`: steps 4 and 5, then the body is yours, or a library's, to read.
  For a framework that reads the request itself.
- `'none'`: the request takes no body (a GET, say). Nothing after step 3:
  nothing is read and no `100 Continue` is sent. Refuse a request that has a
  body in `check` (`hasBody`).

**Why the check returns a refusal and not a boolean.** The answer to a
refused request is the caller's (a 401 with a challenge, a 405 with `Allow`,
a 415), so the check says what it is; the function only decides when and how
it is sent. What the check learns on the way (who the caller is, which route
matched) it keeps in variables of the enclosing function: there is no second
return value to learn.

**What you still have to do yourself:** route the server's `checkContinue`
event to the same listener as `request`. Without that Node answers
`Expect: 100-continue` itself, before the listener runs.

## The pieces

`admitRequest` is made of these, exported for a server that writes its
answers some other way (through a framework, say) and has to do the steps
itself:

```ts
// Answering and closing
function answerAndClose(req, res, status: number, headers?: Record<string, string>, body?: string | Uint8Array): void;
function closeConnectionAfterAnswer(req, res): void;
function takeRequestInTurn(req, res, handle: () => void | Promise<void>): void | Promise<void>;
const MAX_WAITING_REQUESTS = 8;

// The request, before its body
function requestPath(target: string | undefined): string | null;
function headersOf(req): { get(name: string): string | null };
function hasBody(req): boolean;
function sendContinueIfAsked(req, res): void;
function utf8MediaType(header: string | undefined): string | null;
function answerMediaType(header: string | undefined, mediaTypes: readonly string[]): string | null;

// The body
function readBody(req, limit: number): Promise<Buffer | typeof TOO_LARGE>;
const TOO_LARGE: unique symbol;
function isBodySizeLimit(value: unknown): value is number;
const DEFAULT_MAX_REQUEST_BODY_SIZE = 1048576; // 1 MiB
```

- **`answerAndClose`** writes the status, headers and body with
  `Content-Length` and `Connection: close` (headers only for a HEAD), then
  destroys the connection once the answer is written, so nothing more of the
  request is read. If an answer has already started, it destroys the
  connection at once.
- **`closeConnectionAfterAnswer`** is that last step alone, for an answer
  written some other way: it must carry `Connection: close`. A client still
  sending its body may see a reset instead of the answer. Over HTTP/2, for a
  HEAD, call it after the answer has been ended (see below).
- **`takeRequestInTurn`** runs `handle` only when it is the request's turn on
  its connection. Node hands pipelined requests to the server before the one
  ahead is answered; this holds each back until Node gives it the
  connection, which it never does after an answer that closes it, so nothing
  pipelined behind a refusal runs. At most `MAX_WAITING_REQUESTS` wait on one
  connection; one more drops it at once, unanswered.
- **`requestPath`** cuts the query string and nothing else, for exact,
  case-sensitive comparison: nothing is decoded or normalised. Only an
  origin-form target has a path; `http://host/x`, `*` or none gives null.
- **`headersOf`** reads a request's headers by name, any case, joining a
  repeated one with `, `: the shape of a WHATWG `Headers` `get`.
- **`hasBody`**: chunked, or a `Content-Length` other than 0.
- **`sendContinueIfAsked`** sends `100 Continue` to an HTTP/1.1 or HTTP/2
  request with `Expect: 100-continue` (Node's own test), unless an answer
  has started.
- **`utf8MediaType`**: a Content-Type's media type, lowercased, without
  parameters; null when absent or when it names a charset other than UTF-8.
- **`answerMediaType`**: the first of `mediaTypes` (in the server's order of
  preference) that an Accept header lets the answer be, or null. For each,
  the most specific range covering it (`application/json`, then
  `application/*`, then `*/*`) must have a q above 0; a q that isn't a number
  counts as 0. No header lets the answer be the first.
- **`readBody`** reads the body, or gives `TOO_LARGE` as soon as it passes
  `limit` bytes, whether or not a length was stated; reading then stops and
  the request is left paused for an answer that closes the connection. It
  rejects if the request closes before its body ends.
- **`isBodySizeLimit`**: whether a value can be a body size limit, a whole
  number of bytes, at least 1. For checking a setting before the server
  starts.

The two constants are defaults, not rules: `DEFAULT_MAX_REQUEST_BODY_SIZE`
is what `admitRequest` uses when given no `maxBodySize`, and
`MAX_WAITING_REQUESTS` is how many pipelined requests one connection may
hold in wait (not configurable: a client that pipelines more than eight
requests behind an unanswered one is not one worth keeping).

## HTTP/1.1 and HTTP/2

The same functions serve both, telling them apart by the request's
`httpVersionMajor`. Over HTTP/2 they take Node's compatibility request and
response (`http2.createServer` or `createSecureServer` with a `request`
listener), and use only documented APIs. This package only has what a
refusal does: the listeners, their timeouts and the server's limits
(`maxConcurrentStreams` and the like) are the server's own.

| | HTTP/1.1 | HTTP/2 |
| --- | --- | --- |
| `admitRequest` | the steps above | the same steps; a refusal ends the stream, not the session |
| `answerAndClose` | answers with `Connection: close`, then destroys the connection | answers with no `Connection` header (HTTP/2 forbids it), then resets the request's stream with `NO_ERROR` if the request is still open |
| `closeConnectionAfterAnswer` | destroys the connection once the answer is written | once the whole answer is written (its END_STREAM included, whether that is on trailers or on the headers; for a HEAD, call it after the answer is ended): resets the stream with `NO_ERROR` if the request hasn't ended, and drops what of the body Node already holds; the session stays open |
| `takeRequestInTurn` | one request at a time on a connection, at most 8 waiting | runs each stream at once: streams are independent, and the server's `maxConcurrentStreams` bounds them |
| `sendContinueIfAsked` | `100 Continue` | the same |
| everything else | | the same (`hasBody` still reads only `Content-Length` and `Transfer-Encoding`, so a body with no stated length on an HTTP/2 request isn't noticed) |

**Why a refusal ends the connection on one and only the stream on the
other.** An HTTP/1.1 connection carries one caller's requests one after
another, and the only way to stop reading a body is to close it. An HTTP/2
session carries many callers' calls at once (a proxy in front may put every
caller on one), so closing it for one refusal would cut off the others. A
stream can be ended by itself: the reset tells the client to send no more,
flow control bounds what a well-behaved client can already have sent (one
window, 64 KiB by default), and whatever a misbehaving client keeps sending
on a stream that was reset is discarded by Node's protocol layer: it is
never buffered and never handed to this code or the server's listener. So a
refusal sends no GOAWAY, starts no timer and destroys no session. A flood of
discarded bytes still costs the network and CPU of reading it; limiting
volume is for whatever sits in front of the service.

**When the reset is sent.** After the answer's last frame, the one that
carries END_STREAM, and not before: a reset that overtakes it leaves the
client with an answer that never ended, which RFC 9113 lets it treat as
failed. Node's compatibility response ends every answer that can have a body
with (empty) trailers, sent on `setImmediate` from its own `wantTrailers`
listener; the reset is queued from the same event, on a `setImmediate` that
runs after Node's. Node's docs don't promise that order (connect-node leans
on the same one), so `test/http2.test.ts` pins it with a client that reads
frames: the frame before each `RST_STREAM` carries END_STREAM, alone and
many at once, with a body and without (each request has a reader attached,
so that Node resets nothing by itself and every reset seen is this
package's). Two things found on the way, on Node 26:

- **Never `stream.close()` in the tick that ends the answer** (or on
  `process.nextTick` after it). With the request already ended and an empty
  answer, Node destroys the stream at once and then aborts the process on a
  failed native assertion (`Http2Stream::OnTrailers`,
  `!this->is_destroyed()`). A reset on `setImmediate` or later doesn't. The
  abort was reproduced with throwaway scripts only; the tests here pin the
  order, not the abort. (A reset on the stream's `finish` doesn't abort, but
  it goes out before END_STREAM.)
- A stream that is reset while its request is paused with part of its body
  unread and a reader attached is never destroyed by Node: its `close` never
  comes and the server keeps it. Resuming the request after the reset drops
  those bytes (one window at most) and lets it go; a test pins that.

**An answer that ends with its headers** has no trailers, so nothing
above applies to it. Nothing on the response object is replaced or wrapped;
two more things cover these answers:

- A 204, 205 or 304, or an answer ended with nothing written: the stream's
  own `finish` follows it. On `setImmediate` from there the stream is reset
  only if `stream.state.localClose` is 1, that is, if our side of the
  stream is already closed. With trailers still to come it never is, so for
  every other answer this does nothing and the `wantTrailers` path does the
  work. (The stream's `finish` can't be the only trigger: for an answer
  with a body it comes before the trailers, and a reset queued from it went
  out before END_STREAM in the frame-reading test.)
- A HEAD: Node gives no sign that its answer is out. The stream's `finish`
  comes only as the stream closes, and there is no `wantTrailers`. So over
  HTTP/2 `closeConnectionAfterAnswer` must be called for a HEAD *after*
  the answer has been ended (it checks `res.writableEnded`, and does
  nothing before). `answerAndClose` does that itself, and so `admitRequest`
  does: only a server that writes its own refusals has to know this.

Without these, a client being refused could send a HEAD with a body it
never ends and hold the stream and a window of its bytes until the server's
own timeout.

### Not verified

- A platform's HTTP/2-only mode, such as Cloud Run with end-to-end HTTP/2:
  nothing was deployed. (There, an HTTP liveness probe can't be used; see
  the host's README.)
- Clients other than Node's: the tests use Node's `http2` client. How
  grpc-go, grpc-java, grpcurl, curl or a proxy treat an answer followed by
  `RST_STREAM NO_ERROR` was not run; RFC 9113 section 8.1 describes it as
  the way to stop a request body after a complete response.
- A client that keeps sending on a reset stream is not tested in this
  package. (A sibling package that serves through it, `service-surfaces-host`,
  tests that with frames written by hand, on loopback only.)

## Tests

```
npm install
npm test        # builds, type-checks, runs every test
```

The tests run `admitRequest` and each helper behind a real Node server on a
loopback port: over raw sockets for HTTP/1.1, and with Node's `http2` client
or frames written by hand against `http2.createServer` for HTTP/2.
