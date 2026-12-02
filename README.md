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
- **`sendContinueIfAsked`** sends `100 Continue` to an HTTP/1.1 request with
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

Only HTTP/1.1 is in view: over HTTP/2 a refusal would end the stream, not
the connection.

## Tests

```
npm install
npm test        # builds, type-checks, runs every test
```

The tests run each helper behind a real Node server on a loopback port,
over raw sockets.
