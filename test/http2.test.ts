// The same helpers behind Node's HTTP/2 server (cleartext, prior knowledge)
// and its compatibility API: a refusal ends its own stream and nothing else.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { once } from 'node:events';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import { answerAndClose, closeConnectionAfterAnswer, readBody, sendContinueIfAsked, takeRequestInTurn, MAX_WAITING_REQUESTS } from '../src/index.ts';
import { END_STREAM, FRAME, http2Call, listenHttp2, rawHttp2 } from './support.ts';

const connect = (port: number) => http2.connect(`http://127.0.0.1:${port}`);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves once `check` holds, or after a second; gives what `check` last said. */
async function soon(check: () => boolean): Promise<boolean> {
  for (let i = 0; i < 100 && !check(); i++) await pause(10);
  return check();
}

/** `/refuse` is refused from its headers; anything else has its body read and echoed, after `x-delay` ms. */
function refuseOrEcho(seen: { bodyBytes: number }) {
  return (req: Http2ServerRequest, res: Http2ServerResponse) => {
    if (req.url === '/refuse') {
      answerAndClose(req, res, 401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' }, '{"m":1}');
      // Read only from here on: what arrives once the answer has been handed over.
      req.on('data', (chunk: Buffer) => (seen.bodyBytes += chunk.byteLength));
      return;
    }
    void (async () => {
      const body = (await readBody(req, 1024 * 1024)) as Buffer;
      await pause(Number(req.headers['x-delay'] ?? 0));
      res.writeHead(200, { 'content-length': String(body.byteLength) }).end(body);
    })();
  };
}

describe('answerAndClose over HTTP/2', () => {
  it('answers on the stream, without a Connection header, and resets it with NO_ERROR while the client is still sending', async () => {
    const seen = { bodyBytes: 0 };
    const server = await listenHttp2(refuseOrEcho(seen));
    const session = connect(server.port);
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.message);
    process.on('warning', onWarning);
    try {
      const answer = await http2Call(session, { ':path': '/refuse', 'content-length': '500000' }, { body: Buffer.alloc(1000, 'a'), keepOpen: true });
      assert.equal(answer.status, 401);
      assert.equal(answer.headers['www-authenticate'], 'Bearer');
      assert.equal(answer.headers['content-length'], '7');
      assert.equal(answer.headers['connection'], undefined);
      assert.equal(answer.body, '{"m":1}');
      assert.equal(answer.rstCode, http2.constants.NGHTTP2_NO_ERROR);
      assert.ok(seen.bodyBytes <= 65_535, `${seen.bodyBytes} bytes of the body were on their way already: one flow-control window at most`);
      assert.ok(await soon(() => server.open.size === 0), 'the server let go of the stream');
      await pause(50);
      assert.deepEqual(warnings, [], 'Node had no connection-specific header to warn about');
    } finally {
      process.off('warning', onWarning);
      session.destroy();
      await server.close();
    }
  });

  it('keeps the session open: the next call on it is served', async () => {
    const server = await listenHttp2(refuseOrEcho({ bodyBytes: 0 }));
    const session = connect(server.port);
    try {
      for (let round = 0; round < 3; round++) {
        assert.equal((await http2Call(session, { ':path': '/refuse' }, { body: 'x', keepOpen: true })).status, 401);
        const next = await http2Call(session, { ':path': '/echo' }, { body: `after ${round}` });
        assert.deepEqual([next.status, next.body], [200, `after ${round}`]);
      }
      assert.equal(session.closed, false);
      assert.equal(session.destroyed, false);
      assert.equal(server.sessions.length, 1, 'all on one session');
      assert.equal(server.sessions[0]!.closed, false, 'the server sent no GOAWAY');
      assert.ok(await soon(() => server.open.size === 0), 'the server let go of every stream');
    } finally {
      session.destroy();
      await server.close();
    }
  });

  it("leaves another caller's stream on the same session alone, in flight before and after the refusal", async () => {
    const server = await listenHttp2(refuseOrEcho({ bodyBytes: 0 }));
    const session = connect(server.port);
    try {
      // One call still sending its body when the refusal happens, one waiting for its answer.
      const sending = http2Call(session, { ':path': '/echo' }, { body: 'sent late', afterMs: 300 });
      const answering = http2Call(session, { ':path': '/echo', 'x-delay': '300' }, { body: 'answered late' });
      await pause(50);
      const refused = await http2Call(session, { ':path': '/refuse' }, { body: 'x', keepOpen: true });
      assert.equal(refused.status, 401);
      assert.deepEqual([(await sending).status, (await sending).body], [200, 'sent late']);
      assert.deepEqual([(await answering).status, (await answering).body], [200, 'answered late']);
    } finally {
      session.destroy();
      await server.close();
    }
  });

  // Pins the timing closeConnectionAfterAnswer leans on: the reset comes after the whole answer, END_STREAM included.
  it('ends the answer before it resets the stream: the frame before the reset carries END_STREAM, every time', async () => {
    const server = await listenHttp2((req, res) => {
      // With a reader attached Node resets nothing by itself: every reset seen here is the helper's own.
      req.on('data', () => {});
      req.pause();
      answerAndClose(req, res, 401, {}, req.url === '/empty' ? '' : '{"m":1}');
    });
    const raw = await rawHttp2(server.port);
    try {
      const streams: number[] = [];
      for (let round = 0; round < 40; round++) {
        const id = 1 + 2 * round;
        streams.push(id);
        raw.open(id, 'POST', round % 2 ? '/empty' : '/body');
        // Alone, then several at once.
        if (round < 20) await soon(() => raw.frames.some((f) => f.type === FRAME.RST_STREAM && f.streamId === id));
      }
      assert.ok(await soon(() => streams.every((id) => raw.frames.some((f) => f.type === FRAME.RST_STREAM && f.streamId === id))), 'every stream was reset');
      for (const id of streams) {
        const mine = raw.frames.filter((f) => f.streamId === id);
        const reset = mine.at(-1)!;
        assert.deepEqual([reset.type, reset.payload.readUInt32BE(0)], [FRAME.RST_STREAM, 0], `stream ${id}: the last frame is RST_STREAM NO_ERROR`);
        const last = mine.at(-2)!;
        assert.ok(last.type === FRAME.DATA || last.type === FRAME.HEADERS, `stream ${id}`);
        assert.equal(last.flags & END_STREAM, END_STREAM, `stream ${id}: the frame before the reset ends the answer`);
        assert.equal(mine[0]!.type, FRAME.HEADERS, `stream ${id}`);
        const body = Buffer.concat(mine.filter((f) => f.type === FRAME.DATA).map((f) => f.payload)).toString();
        assert.equal(body, id % 4 === 3 ? '' : '{"m":1}', `stream ${id}: the whole body came first`);
      }
      // A request that had already ended gets its answer and no reset: there is nothing left to stop.
      for (const id of [101, 103, 105, 107]) raw.open(id, 'POST', id % 4 === 3 ? '/empty' : '/body', true);
      const ended = (id: number) => raw.frames.filter((f) => f.streamId === id);
      assert.ok(await soon(() => [101, 103, 105, 107].every((id) => ended(id).some((f) => f.flags & END_STREAM && f.type !== FRAME.RST_STREAM))), 'each was answered in full');
      await pause(50);
      for (const id of [101, 103, 105, 107]) assert.equal(ended(id).some((f) => f.type === FRAME.RST_STREAM), false, `stream ${id}: no reset`);
      assert.ok(await soon(() => server.open.size === 0), 'the server let go of every stream');
      assert.equal(raw.frames.some((f) => f.type === FRAME.GOAWAY), false, 'no GOAWAY');
    } finally {
      raw.close();
      await server.close();
    }
  });

  it('resets, and lets go of, a request still open whose answer ends with its headers: a HEAD, a 204, a 304, nothing written', async () => {
    const server = await listenHttp2((req, res) => {
      if (req.headers[':path'] !== '/unread') {
        req.on('data', () => {});
        req.pause();
      }
      if (req.method === 'HEAD') return answerAndClose(req, res, 401, {}, 'refused');
      closeConnectionAfterAnswer(req, res);
      if (req.headers[':path'] === '/nothing') {
        res.statusCode = 401;
        res.end();
        return;
      }
      res.writeHead(Number(req.headers[':path']!.slice(1)) || 204);
      res.end();
    });
    const raw = await rawHttp2(server.port);
    try {
      const calls: [string, string][] = [['HEAD', '/'], ['HEAD', '/unread'], ['POST', '/204'], ['POST', '/304'], ['POST', '/nothing']];
      const streams: number[] = [];
      for (let round = 0; round < 30; round++) {
        const id = 1 + 2 * round;
        streams.push(id);
        raw.open(id, ...calls[round % calls.length]!);
        // A body under way, never ended.
        raw.data(id, 16_384);
        if (round < 15) await soon(() => raw.frames.some((f) => f.type === FRAME.RST_STREAM && f.streamId === id));
      }
      assert.ok(await soon(() => streams.every((id) => raw.frames.some((f) => f.type === FRAME.RST_STREAM && f.streamId === id))), 'every stream was reset');
      for (const id of streams) {
        const mine = raw.frames.filter((f) => f.streamId === id);
        assert.deepEqual(mine.map((f) => f.type), [FRAME.HEADERS, FRAME.RST_STREAM], `stream ${id}: headers, then the reset`);
        assert.equal(mine[0]!.flags & END_STREAM, END_STREAM, `stream ${id}: the headers end the answer`);
        assert.equal(mine[1]!.payload.readUInt32BE(0), 0, `stream ${id}: NO_ERROR`);
      }
      assert.ok(await soon(() => server.open.size === 0), `the server still holds ${server.open.size} streams`);
      assert.equal(raw.frames.some((f) => f.type === FRAME.GOAWAY), false, 'no GOAWAY');
    } finally {
      raw.close();
      await server.close();
    }
  });

  it('delivers the whole answer before the reset, whatever its size', async () => {
    const big = 'b'.repeat(300_000);
    const server = await listenHttp2((req, res) => answerAndClose(req, res, 413, {}, req.url === '/big' ? big : 'small'));
    const session = connect(server.port);
    try {
      const answers = await Promise.all(Array.from({ length: 20 }, () => http2Call(session, { ':path': '/small' }, { body: 'x', keepOpen: true })));
      for (const answer of answers) assert.deepEqual([answer.status, answer.body, answer.rstCode], [413, 'small', 0]);
      const large = await http2Call(session, { ':path': '/big' }, { body: 'x', keepOpen: true });
      assert.deepEqual([large.status, large.body.length, large.rstCode], [413, big.length, 0]);
    } finally {
      session.destroy();
      await server.close();
    }
  });

  // On Node 26 a stream.close() in the tick that ends the answer can abort the whole process when the request has
  // already ended and the answer is empty (a failed native assertion in Http2Stream::OnTrailers); see the README.
  // The shapes that did it:
  it('answers a request that has already ended, read or not, and lets go of it', async () => {
    const modes = ['unread', 'read to its end', 'paused with a reader'] as const;
    const server = await listenHttp2((req, res) => {
      void (async () => {
        const mode = req.headers['x-mode'];
        if (mode === modes[1]) await readBody(req, 1024 * 1024);
        if (mode === modes[2]) {
          req.on('data', () => {});
          req.pause();
        }
        await pause(20);
        answerAndClose(req, res, 401, {}, req.headers['x-empty'] ? '' : 'no');
      })();
    });
    const session = connect(server.port);
    try {
      for (const mode of modes) {
        for (const empty of [true, false]) {
          const answers = await Promise.all(
            Array.from({ length: 20 }, () => http2Call(session, { ':path': '/', 'x-mode': mode, ...(empty ? { 'x-empty': '1' } : {}) }, { body: 'a small body' })),
          );
          for (const answer of answers) assert.deepEqual([answer.status, answer.body, answer.rstCode], [401, empty ? '' : 'no', 0], mode);
          assert.ok(await soon(() => server.open.size === 0), `${mode}: the server still holds ${server.open.size} streams`);
        }
      }
      assert.equal(session.destroyed, false);
    } finally {
      session.destroy();
      await server.close();
    }
  });

  // Without the request resumed, Node keeps such a stream for good.
  it('lets go of a stream whose request was left paused, with a reader attached, by whoever had it before', async () => {
    const server = await listenHttp2((req, res) => {
      // As a body reader that stops does: its listener stays, the request is paused, the rest is left where it is.
      req.on('data', () => {});
      req.pause();
      setTimeout(() => answerAndClose(req, res, 413, {}, 'too large'), 50);
    });
    const session = connect(server.port);
    try {
      for (let round = 0; round < 5; round++) {
        const stream = session.request({ ':method': 'POST', ':path': '/' });
        const closed = Promise.race([once(stream, 'close'), pause(3000)]);
        let status: number | undefined;
        stream.on('response', (headers) => (status = headers[':status']));
        stream.resume();
        const chunk = Buffer.alloc(16 * 1024, 'a');
        const more = () => {
          while (!stream.closed && !stream.destroyed && stream.write(chunk));
        };
        stream.on('drain', more);
        more();
        await closed;
        assert.deepEqual([status, stream.rstCode], [413, 0]);
      }
      assert.ok(await soon(() => server.open.size === 0), `the server still holds ${server.open.size} of 5 streams`);
      assert.equal(session.destroyed, false);
    } finally {
      session.destroy();
      await server.close();
    }
  });

  it('sends a HEAD the headers only, and ends a stream whose answer had already started', async () => {
    const server = await listenHttp2((req, res) => {
      if (req.method === 'HEAD') return answerAndClose(req, res, 404, {}, 'gone');
      res.writeHead(200);
      res.write('partial');
      answerAndClose(req, res, 500);
    });
    const session = connect(server.port);
    session.on('error', () => {});
    try {
      const head = await http2Call(session, { ':method': 'HEAD', ':path': '/' });
      assert.deepEqual([head.status, head.headers['content-length'], head.body], [404, '4', '']);
      const started = await http2Call(session, { ':path': '/' }, { body: 'x' }).catch((error: Error) => error);
      assert.ok(started instanceof Error || started.status === 200, 'no second answer');
      assert.equal(session.destroyed, false, 'only the stream ended');
      assert.equal((await http2Call(session, { ':method': 'HEAD', ':path': '/' })).status, 404);
    } finally {
      session.destroy();
      await server.close();
    }
  });
});

describe('closeConnectionAfterAnswer over HTTP/2', () => {
  it('resets the stream after an answer written some other way, so no more of its body is read', async () => {
    let read = 0;
    const server = await listenHttp2((req, res) => {
      req.on('data', (chunk: Buffer) => (read += chunk.byteLength));
      closeConnectionAfterAnswer(req, res);
      res.writeHead(413, { 'content-type': 'text/plain' });
      res.end('too large');
    });
    const session = connect(server.port);
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/' });
      const closed = Promise.race([once(stream, 'close'), pause(3000)]);
      let body = '';
      stream.setEncoding('utf8').on('data', (chunk: string) => (body += chunk));
      const [headers] = (await once(stream, 'response')) as [http2.IncomingHttpHeaders];
      // A client that keeps sending for as long as the stream lets it.
      const chunk = Buffer.alloc(16 * 1024, 'a');
      for (let i = 0; i < 2000 && !stream.closed && !stream.destroyed; i++) {
        if (!stream.write(chunk)) await Promise.race([once(stream, 'drain'), closed]);
      }
      await closed;
      assert.equal(stream.closed, true, 'the stream was ended');
      assert.deepEqual([headers[':status'], body, stream.rstCode], [413, 'too large', 0]);
      assert.ok(read <= 128 * 1024, `the listener was handed ${read} bytes: no more than was already on its way`);
      assert.equal(session.destroyed, false);
    } finally {
      session.destroy();
      await server.close();
    }
  });
});

describe('takeRequestInTurn over HTTP/2', () => {
  it('runs every stream at once: nothing waits, and nothing is dropped', async () => {
    const total = MAX_WAITING_REQUESTS * 3;
    let running = 0;
    let most = 0;
    const server = await listenHttp2((req, res) =>
      takeRequestInTurn(req, res, async () => {
        most = Math.max(most, ++running);
        await pause(150);
        running--;
        res.writeHead(200, { 'content-length': '0' }).end();
      }),
    );
    const session = connect(server.port);
    try {
      const answers = await Promise.all(Array.from({ length: total }, () => http2Call(session, { ':method': 'GET' })));
      assert.deepEqual(answers.map((answer) => answer.status), Array(total).fill(200));
      assert.equal(most, total, 'all ran together');
    } finally {
      session.destroy();
      await server.close();
    }
  });

  it('runs a stream opened after a refusal on the same session', async () => {
    const ran: string[] = [];
    const server = await listenHttp2((req, res) =>
      takeRequestInTurn(req, res, () => {
        ran.push(req.url ?? '');
        if (req.url === '/refuse') return answerAndClose(req, res, 401);
        res.writeHead(200, { 'content-length': '0' }).end();
      }),
    );
    const session = connect(server.port);
    try {
      const [refused, after] = await Promise.all([http2Call(session, { ':path': '/refuse' }, { body: 'x', keepOpen: true }), http2Call(session, { ':path': '/after' })]);
      assert.deepEqual([refused.status, after.status], [401, 200]);
      assert.deepEqual(ran, ['/refuse', '/after']);
    } finally {
      session.destroy();
      await server.close();
    }
  });
});

describe('sendContinueIfAsked over HTTP/2', () => {
  it('sends 100 Continue when called, and none when the request is refused instead', async () => {
    const server = await listenHttp2((req, res) => {
      if (req.url === '/refuse') return answerAndClose(req, res, 401);
      sendContinueIfAsked(req, res);
      void readBody(req, 1000).then((body) => res.writeHead(200).end(body as Buffer));
    });
    const session = connect(server.port);
    try {
      const asked = await new Promise<{ continued: boolean; status: number | undefined; body: string }>((resolve) => {
        const stream = session.request({ ':method': 'POST', ':path': '/', expect: '100-continue' });
        const got = { continued: false, status: undefined as number | undefined, body: '' };
        stream.on('continue', () => {
          got.continued = true;
          stream.end('sent after 100');
        });
        stream.on('response', (headers) => (got.status = headers[':status']));
        stream.setEncoding('utf8').on('data', (chunk: string) => (got.body += chunk));
        stream.on('close', () => resolve(got));
      });
      assert.deepEqual(asked, { continued: true, status: 200, body: 'sent after 100' });
      const refused = await http2Call(session, { ':path': '/refuse', expect: '100-continue' }, { body: 'x', keepOpen: true });
      assert.deepEqual([refused.continued, refused.status], [false, 401]);
    } finally {
      session.destroy();
      await server.close();
    }
  });
});
