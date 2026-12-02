# node-http-refusal

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief, by moving code out of sibling
> packages that are themselves unreviewed; no human has read it. It has
> tests over raw sockets, but treat it as unaudited: every surface of a
> service refuses callers with it before reading their body. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

Plain Node `http` helpers for refusing a request without reading its body,
and for the checks that come before a body is read. No dependencies but
Node; nothing here knows what the server serves.

## Exports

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
function readMaxRequestBodySize(given: unknown, problems: string[]): number;
const DEFAULT_MAX_REQUEST_BODY_SIZE = 1048576; // 1 MiB
```

- **`answerAndClose`** writes the status, headers and body with
  `Content-Length` and `Connection: close` (headers only for a HEAD), then
  destroys the connection once the answer is written, so nothing more of the
  request is read. If an answer has already started, it destroys the
  connection at once.
- **`closeConnectionAfterAnswer`** is that last step alone, for an answer
  written some other way: it must carry `Connection: close`. A client still
  sending its body may see a reset instead of the answer.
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
- **`sendContinueIfAsked`** sends `100 Continue` to an HTTP/1.1 or HTTP/2 request with
  `Expect: 100-continue` (Node's own test), unless an answer has started.
  Route the server's `checkContinue` to the same listener as `request`, so
  Node sends none by itself, and call this once every check the headers
  allow has passed.
- **`utf8MediaType`**: a Content-Type's media type, lowercased, without
  parameters; null when absent or when it names a charset other than UTF-8.
- **`answerMediaType`**: the first of `mediaTypes` (in the server's order of
  preference) that an Accept header lets the answer be, or null. For each,
  the most specific range covering it (`application/json`, then
  `application/*`, then `*/*`) must have a q above 0; a q that isn't a number
  counts as 0. No header lets the answer be the first. A JSON endpoint passes
  `['application/json']`; the GraphQL surface also passes
  `application/graphql-response+json`.
- **`readBody`** reads the body, or gives `TOO_LARGE` as soon as it passes
  `limit` bytes, whether or not a length was stated; reading then stops and
  the request is left paused for an answer that closes the connection. It
  rejects if the request closes before its body ends.
- **`readMaxRequestBodySize`** reads a service's `maxRequestBodySize`
  setting: `DEFAULT_MAX_REQUEST_BODY_SIZE` (1 MiB) when it is left out, and a
  line added to `problems` unless it is a whole number of bytes, at least 1.
  The host and every surface read the setting with it, so the default and
  the rule live here only.

## HTTP/1.1 and HTTP/2

The same functions serve both, telling them apart by the request's
`httpVersionMajor`. Over HTTP/2 they take Node's compatibility request and
response (`http2.createServer` with a `request` listener), and use only
documented APIs. A service that serves both does it from one process, on two
ports: `service-surfaces-host` has the listeners, the timeouts and the
server's limits; this package only has what a refusal does.

| | HTTP/1.1 | HTTP/2 |
| --- | --- | --- |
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
  nothing before). `answerAndClose` does that itself; graphql-surface,
  which writes its own answers, does the same.

Without these, a caller with no token could send a HEAD with a body it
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
- A client that keeps sending on a reset stream is tested in the host
  (`service-surfaces-host`, `test/db/http2.db.test.ts`), with frames written
  by hand, on loopback only.

## Tests

```
npm install
npm test        # builds, type-checks, runs every test
```

The tests run each helper behind a real Node server on a loopback port:
over raw sockets for HTTP/1.1, and with Node's `http2` client against
`http2.createServer` for HTTP/2.
