---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief: a consolidation pass that moved the plain-HTTP helpers four surfaces and the host had each copied (from `graphql-surface`, `rest-surface`, `jsonrpc-surface`, `mcp-tools-surface`, `connect-surface` and `service-surfaces-host`, all themselves unreviewed) into one package, picking one version of each. Nobody has reviewed the code.
- What checks exist: unit tests behind a real Node server over raw sockets: an answer that closes the connection without reading the body, a HEAD answered with headers only, a second answer after one has started, pipelined requests run in turn (eight waiting run in order, nine drop the connection, nothing runs behind a refusal), a body read to exactly its limit, a chunked body stopped at the limit, a client going away mid-body, `100 Continue` only when asked; and the path, header, media type and Accept rules. The surfaces' own tests exercise the same helpers through their endpoints.
- The HTTP/2 branches (a refusal resets its stream and keeps the session; no queue; `100 Continue`) were added in a later unattended session by Claude (Fable 5.2), from a brief and two spikes. Their checks: Node's `http2` client, and a client that reads raw frames, against `http2.createServer`: the answer ends (END_STREAM) before the reset, the session serves the next call, another call in flight on it is untouched, a stream left paused is let go of, a request that had already ended is answered without a reset, every stream runs at once.
- `admitRequest` (turn, check, refusal or `100 Continue`, then the body, in one function) was added in a further unattended session by Claude (Fable 5.2), and `readMaxRequestBodySize` replaced by `isBodySizeLimit`. Its checks, on HTTP/1.1 over raw sockets and on HTTP/2: a check that passes, one that refuses with the body still open (none of it read), an async check, `100 Continue` only after a pass, nothing run behind a pipelined refusal, HEAD, a body over the limit stated and unstated, and the `leave` and `none` modes. Each step's place in the order was checked by moving or removing it and seeing a test fail.
- After a review by another agent that misused it on purpose, `admitRequest` was changed in a further unattended session by Claude (Fable 5.2): only `undefined` admits; a check that throws, rejects or gives anything else is answered (500, or the `failure` given) and closed before the rejection; a client gone during the check is never admitted; a refusal's headers are lowercased and can't double `Content-Length` or `Connection`; a 204 or 304 goes without a body; the signatures take HTTP/2 requests without casts. Each of these has a test that fails when the line is taken out.
- What doesn't: no human code review, no security audit, no fuzzing, no load test, no TLS, no HTTP/2 client other than Node's.
