// admitRequest behind real Node servers: over raw sockets for HTTP/1.1, and
// with Node's http2 client (or frames by hand) for HTTP/2.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { MAX_WAITING_REQUESTS, admitRequest, readBody, type AdmitOptions, type NodeRequest, type NodeResponse, type Refusal } from '../src/index.ts';
import { END_STREAM, FRAME, exchange, head, http2Call, listen, listenHttp2, rawHttp2 } from './support.ts';

const LIMIT = 10;

/** What a server under test saw, in order. */
interface Seen {
  events: string[];
  /** Bytes of body Node had handed over by the time each check finished. */
  bodyBytesAtCheck: number[];
}

/**
 * A listener that admits a request with `authorization`, echoes its body
 * and keeps the connection; anything else it refuses with 401. `x-slow`
 * makes the check take 30 ms.
 */
function echoIfAllowed(seen: Seen, options: Partial<AdmitOptions> = {}) {
  return async (req: NodeRequest, res: NodeResponse) => {
    let bodyBytes = 0;
    const emit = req.emit.bind(req);
    req.emit = ((event: string, ...args: unknown[]) => {
      if (event === 'data') bodyBytes += (args[0] as Buffer).byteLength;
      return emit(event, ...args);
    }) as typeof req.emit;
    const admitted = await admitRequest(req, res, {
      async check(request) {
        seen.events.push(`check ${request.url}`);
        if (request.headers['x-slow']) await pause(30);
        seen.bodyBytesAtCheck.push(bodyBytes);
        if (!request.headers.authorization) return { status: 401, headers: { 'www-authenticate': 'Bearer' }, body: 'refused' };
        return undefined;
      },
      maxBodySize: LIMIT,
      tooLarge: () => ({ status: 413, body: 'too large' }),
      ...options,
    } as AdmitOptions & { body?: 'read' });
    if (admitted === undefined) return;
    seen.events.push(`ran ${req.url}`);
    const body = Buffer.isBuffer(admitted) ? admitted : options.body === 'leave' ? ((await readBody(req, 1000)) as Buffer) : Buffer.from('no body');
    res.statusCode = 200;
    res.setHeader('content-length', String(body.byteLength));
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  };
}

const newSeen = (): Seen => ({ events: [], bodyBytesAtCheck: [] });
const AUTH = { authorization: 'Bearer x' };

describe('admitRequest over HTTP/1.1', () => {
  it('admits a request whose check passes, gives its body, and keeps the connection for the next', async () => {
    const seen = newSeen();
    const server = await listen(echoIfAllowed(seen));
    try {
      const got = await exchange(server.port, [head('POST', '/a', { ...AUTH, 'content-length': '5' }) + 'hello', head('POST', '/b', { ...AUTH, 'x-slow': '1', 'content-length': '2' }) + 'yo'], 300);
      assert.deepEqual(got.statuses, [200, 200]);
      assert.match(got.raw, /hello[\s\S]*yo$/);
      assert.equal(got.closed, false, 'the connection was kept');
      assert.deepEqual(seen.events, ['check /a', 'ran /a', 'check /b', 'ran /b']);
      assert.deepEqual(seen.bodyBytesAtCheck, [0, 0], 'no body had been read when either check finished');
    } finally {
      await server.close();
    }
  });

  it('refuses a request whose check refuses, with none of its body read, and closes the connection', async () => {
    for (const slow of [false, true]) {
      const seen = newSeen();
      const server = await listen(echoIfAllowed(seen));
      try {
        // A body under way, never finished.
        const got = await exchange(server.port, [head('POST', '/a', { 'content-length': '100000', ...(slow ? { 'x-slow': '1' } : {}) }) + 'x'.repeat(5000)]);
        assert.deepEqual(got.statuses, [401]);
        assert.match(got.raw, /www-authenticate: Bearer\r\n/i);
        assert.match(got.raw, /connection: close\r\n/i);
        assert.match(got.raw, /\r\n\r\nrefused$/);
        assert.equal(got.closed, true);
        assert.deepEqual(seen.events, ['check /a']);
        assert.deepEqual(seen.bodyBytesAtCheck, [0]);
      } finally {
        await server.close();
      }
    }
  });

  it('sends 100 Continue only once the check has passed, and none to a request it refuses', async () => {
    const seen = newSeen();
    const server = await listen(echoIfAllowed(seen));
    try {
      const passed = await exchange(server.port, [head('POST', '/a', { ...AUTH, 'x-slow': '1', expect: '100-continue', 'content-length': '2' }) + 'ok'], 300);
      assert.deepEqual(passed.statuses, [100, 200]);
      const refused = await exchange(server.port, [head('POST', '/b', { expect: '100-continue', 'content-length': '2' })]);
      assert.deepEqual(refused.statuses, [401]);
      assert.equal(refused.closed, true);
      // A stated length over the limit: refused before any 100 Continue, though the check passed.
      const large = await exchange(server.port, [head('POST', '/c', { ...AUTH, expect: '100-continue', 'content-length': String(LIMIT + 1) })]);
      assert.deepEqual(large.statuses, [413]);
      assert.deepEqual(seen.events, ['check /a', 'ran /a', 'check /b', 'check /c']);
    } finally {
      await server.close();
    }
  });

  it('runs nothing pipelined behind a refusal, and pipelined requests it admits one at a time, in order', async () => {
    const seen = newSeen();
    const server = await listen(echoIfAllowed(seen));
    try {
      const behind = await exchange(server.port, [head('POST', '/refused', { 'x-slow': '1', 'content-length': '0' }) + head('POST', '/behind', { ...AUTH, 'content-length': '2' }) + 'hi']);
      assert.deepEqual(behind.statuses, [401]);
      assert.equal(behind.closed, true);
      assert.deepEqual(seen.events, ['check /refused'], 'the request behind the refusal was never checked or run');
      seen.events.length = 0;
      const both = await exchange(server.port, [head('POST', '/one', { ...AUTH, 'x-slow': '1', 'content-length': '1' }) + '1' + head('POST', '/two', { ...AUTH, 'content-length': '1' }) + '2'], 300);
      assert.deepEqual(both.statuses, [200, 200]);
      assert.deepEqual(seen.events, ['check /one', 'ran /one', 'check /two', 'ran /two']);
    } finally {
      await server.close();
    }
  });

  it('refuses a HEAD with the headers only', async () => {
    const seen = newSeen();
    const server = await listen(echoIfAllowed(seen));
    try {
      const got = await exchange(server.port, [head('HEAD', '/a')]);
      assert.deepEqual(got.statuses, [401]);
      assert.match(got.raw, /content-length: 7\r\n/i);
      assert.match(got.raw, /\r\n\r\n$/);
      assert.equal(got.closed, true);
    } finally {
      await server.close();
    }
  });

  it('refuses a body over the limit, by its stated length or as it arrives, and closes the connection', async () => {
    const seen = newSeen();
    const server = await listen(echoIfAllowed(seen));
    try {
      const stated = await exchange(server.port, [head('POST', '/a', { ...AUTH, 'content-length': String(LIMIT + 1) }) + 'x'.repeat(LIMIT + 1)]);
      assert.deepEqual([stated.statuses, stated.closed], [[413], true]);
      assert.match(stated.raw, /\r\n\r\ntoo large$/);
      const chunked = await exchange(server.port, [head('POST', '/b', { ...AUTH, 'transfer-encoding': 'chunked' }) + `${(LIMIT + 5).toString(16)}\r\n${'x'.repeat(LIMIT + 5)}\r\n`]);
      assert.deepEqual([chunked.statuses, chunked.closed], [[413], true]);
      const atLimit = await exchange(server.port, [head('POST', '/c', { ...AUTH, 'content-length': String(LIMIT) }) + 'x'.repeat(LIMIT)], 300);
      assert.deepEqual(atLimit.statuses, [200]);
      assert.deepEqual(seen.events, ['check /a', 'check /b', 'check /c', 'ran /c']);
    } finally {
      await server.close();
    }
  });

  it("leaves the body alone with body: 'leave', and sends no 100 Continue with body: 'none'", async () => {
    const seen = newSeen();
    const leave = await listen(echoIfAllowed(seen, { body: 'leave' }));
    const none = await listen(echoIfAllowed(seen, { body: 'none' }));
    try {
      const left = await exchange(leave.port, [head('POST', '/a', { ...AUTH, expect: '100-continue', 'content-length': '4' }) + 'left'], 300);
      assert.deepEqual(left.statuses, [100, 200]);
      assert.match(left.raw, /left$/, 'the listener read the body itself');
      const leftLarge = await exchange(leave.port, [head('POST', '/b', { ...AUTH, 'content-length': String(LIMIT + 1) })]);
      assert.deepEqual(leftLarge.statuses, [413], 'a stated length over the limit is still refused');
      const got = await exchange(none.port, [head('GET', '/c', { ...AUTH, expect: '100-continue' })], 300);
      assert.deepEqual(got.statuses, [200]);
      assert.match(got.raw, /no body$/);
      assert.deepEqual((await exchange(none.port, [head('GET', '/d')])).statuses, [401]);
    } finally {
      await leave.close();
      await none.close();
    }
  });
});

describe('admitRequest over HTTP/2', () => {
  const connect = (port: number) => {
    const session = http2.connect(`http://127.0.0.1:${port}`);
    session.on('error', () => {});
    return session;
  };
  const soon = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await pause(10);
    return check();
  };

  it('admits a call whose check passes and gives its body', async () => {
    const seen = newSeen();
    const server = await listenHttp2(echoIfAllowed(seen));
    const session = connect(server.port);
    try {
      const answers = await Promise.all([http2Call(session, { ':path': '/a', ...AUTH }, { body: 'hello' }), http2Call(session, { ':path': '/b', ...AUTH, 'x-slow': '1' }, { body: 'yo' })]);
      assert.deepEqual(answers.map((answer) => [answer.status, answer.body]), [[200, 'hello'], [200, 'yo']]);
      assert.deepEqual(seen.bodyBytesAtCheck, [0, 0]);
    } finally {
      session.destroy();
      await server.close();
    }
  });

  it('refuses a call whose check refuses while its body is still open: none of it read, its stream reset, the session kept', async () => {
    const seen = newSeen();
    const server = await listenHttp2(echoIfAllowed(seen));
    const session = connect(server.port);
    try {
      for (const slow of [false, true]) {
        const refused = await http2Call(session, { ':path': '/a', ...(slow ? { 'x-slow': '1' } : {}) }, { body: 'x'.repeat(5000), keepOpen: true });
        assert.deepEqual([refused.status, refused.body, refused.rstCode], [401, 'refused', 0]);
        assert.equal(refused.headers['www-authenticate'], 'Bearer');
        assert.equal(refused.headers['connection'], undefined);
      }
      assert.deepEqual(seen.events, ['check /a', 'check /a']);
      assert.deepEqual(seen.bodyBytesAtCheck, [0, 0]);
      assert.ok(await soon(() => server.open.size === 0), 'the server let go of the streams');
      assert.equal(session.closed || session.destroyed, false);
      assert.equal((await http2Call(session, { ':path': '/b', ...AUTH }, { body: 'next' })).body, 'next');
    } finally {
      session.destroy();
      await server.close();
    }
  });

  it('sends 100 Continue only once the check has passed, and none to a call it refuses', async () => {
    const seen = newSeen();
    const server = await listenHttp2(echoIfAllowed(seen));
    const session = connect(server.port);
    try {
      const passed = await new Promise<{ continued: boolean; status: number | undefined; body: string }>((resolve) => {
        const stream = session.request({ ':method': 'POST', ':path': '/a', ...AUTH, 'x-slow': '1', expect: '100-continue' });
        const got = { continued: false, status: undefined as number | undefined, body: '' };
        stream.on('continue', () => {
          got.continued = true;
          stream.end('after 100');
        });
        stream.on('response', (headers) => (got.status = headers[':status']));
        stream.setEncoding('utf8').on('data', (chunk: string) => (got.body += chunk));
        stream.on('close', () => resolve(got));
      });
      assert.deepEqual(passed, { continued: true, status: 200, body: 'after 100' });
      const refused = await http2Call(session, { ':path': '/b', expect: '100-continue' }, { body: 'x', keepOpen: true });
      assert.deepEqual([refused.continued, refused.status], [false, 401]);
      const large = await http2Call(session, { ':path': '/c', ...AUTH, expect: '100-continue', 'content-length': String(LIMIT + 1) }, { body: 'x', keepOpen: true });
      assert.deepEqual([large.continued, large.status, large.rstCode], [false, 413, 0]);
    } finally {
      session.destroy();
      await server.close();
    }
  });

  it('refuses a body over the limit, by its stated length or as it arrives, and ends its stream', async () => {
    const seen = newSeen();
    const server = await listenHttp2(echoIfAllowed(seen));
    const session = connect(server.port);
    try {
      const unstated = await http2Call(session, { ':path': '/a', ...AUTH }, { body: 'x'.repeat(LIMIT + 5), keepOpen: true });
      assert.deepEqual([unstated.status, unstated.body, unstated.rstCode], [413, 'too large', 0]);
      const atLimit = await http2Call(session, { ':path': '/b', ...AUTH }, { body: 'x'.repeat(LIMIT) });
      assert.equal(atLimit.status, 200);
      assert.deepEqual(seen.events, ['check /a', 'check /b', 'ran /b']);
      assert.ok(await soon(() => server.open.size === 0), 'the server let go of the streams');
    } finally {
      session.destroy();
      await server.close();
    }
  });

  it('refuses a HEAD that carries a body it never ends: headers, then a reset, and the stream let go of', async () => {
    const seen = newSeen();
    const server = await listenHttp2(echoIfAllowed(seen));
    const raw = await rawHttp2(server.port);
    try {
      for (const id of [1, 3, 5]) {
        raw.open(id, 'HEAD', '/a');
        raw.data(id, 16_384);
      }
      assert.ok(await soon(() => [1, 3, 5].every((id) => raw.frames.some((f) => f.type === FRAME.RST_STREAM && f.streamId === id))), 'every stream was reset');
      for (const id of [1, 3, 5]) {
        const mine = raw.frames.filter((f) => f.streamId === id);
        assert.deepEqual(mine.map((f) => f.type), [FRAME.HEADERS, FRAME.RST_STREAM], `stream ${id}`);
        assert.equal(mine[0]!.flags & END_STREAM, END_STREAM);
        assert.equal(mine[1]!.payload.readUInt32BE(0), 0, 'NO_ERROR');
      }
      assert.ok(await soon(() => server.open.size === 0), `the server still holds ${server.open.size} streams`);
      assert.deepEqual(seen.events, ['check /a', 'check /a', 'check /a']);
    } finally {
      raw.close();
      await server.close();
    }
  });
});

describe('admitRequest when the check goes wrong, over HTTP/1.1', () => {
  /** A server whose listener admits with `options` and records how each admitRequest settled. */
  const settling = async (options: AdmitOptions, outcomes: unknown[]) =>
    listen((req, res) => {
      let returned: unknown;
      try {
        returned = admitRequest(req, res, options);
      } catch (error) {
        outcomes.push({ threw: error });
        res.destroy();
        return;
      }
      (returned as Promise<unknown>).then(
        (admitted) => {
          outcomes.push({ resolved: admitted });
          if (admitted !== undefined) res.end('ADMITTED');
        },
        (error: unknown) => outcomes.push({ rejected: error, headersSentAlready: res.headersSent }),
      );
    });

  it('admits on undefined only: false, null, 0, an empty string, true or a malformed refusal are a failed check, answered 500 and closed', async () => {
    for (const value of [false, null, 0, '', Number.NaN, true, 'no', {}, { status: '401' }, { status: 99 }, { status: 600 }, { status: 401.5 }]) {
      const outcomes: { rejected?: Error; headersSentAlready?: boolean }[] = [];
      const server = await settling({ check: () => value as never }, outcomes);
      try {
        const got = await exchange(server.port, [head('POST', '/', { 'content-length': '2' }) + 'hi']);
        const what = JSON.stringify(value) ?? String(value);
        assert.deepEqual(got.statuses, [500], what);
        assert.equal(got.closed, true, what);
        assert.doesNotMatch(got.raw, /ADMITTED/, what);
        assert.equal(outcomes.length, 1, what);
        assert.ok(outcomes[0]!.rejected instanceof TypeError, what);
        assert.match(outcomes[0]!.rejected.message, /check must give undefined to admit the request/);
        assert.equal(outcomes[0]!.headersSentAlready, true, 'answered before it rejected');
      } finally {
        await server.close();
      }
    }
  });

  it('answers 500, or the failure it was given, and closes when the check throws or rejects; then rejects with the error', async () => {
    const broke = new Error('the check broke');
    const checks: AdmitOptions['check'][] = [
      () => {
        throw broke;
      },
      () => Promise.reject(broke),
    ];
    for (const check of checks) {
      for (const failure of [undefined, { status: 503, headers: { 'retry-after': '5' }, body: 'later' }]) {
        const outcomes: { rejected?: unknown }[] = [];
        const server = await settling({ check, ...(failure ? { failure } : {}) }, outcomes);
        try {
          const got = await exchange(server.port, [head('POST', '/', { 'content-length': '100000' }) + 'x'.repeat(100)]);
          assert.deepEqual(got.statuses, [failure ? 503 : 500]);
          assert.equal(got.closed, true);
          assert.match(got.raw, /connection: close\r\n/i);
          if (failure) assert.match(got.raw, /retry-after: 5\r\n[\s\S]*\r\n\r\nlater$/);
          else assert.match(got.raw, /content-length: 0\r\n/);
          assert.deepEqual(outcomes, [{ rejected: broke, headersSentAlready: true }]);
        } finally {
          await server.close();
        }
      }
    }
  });

  it('rejects, admits nothing and drops the connection when the check has answered the request itself', async () => {
    for (const answer of [(res: ServerResponse) => void res.end('mine'), (res: ServerResponse) => void res.writeHead(403)]) {
      const outcomes: { rejected?: Error }[] = [];
      let response!: ServerResponse;
      const server = await listen((req, res) => {
        response = res;
        admitRequest(req, res, { check: () => answer(res) }).then(
          () => outcomes.push({}),
          (error: Error) => outcomes.push({ rejected: error }),
        );
      });
      try {
        const got = await exchange(server.port, [head('POST', '/', { 'content-length': '2' }) + 'hi']);
        assert.equal(got.closed, true);
        assert.match(outcomes[0]!.rejected!.message, /check must not answer the request itself/);
        assert.equal(response.destroyed, true);
      } finally {
        await server.close();
      }
    }
  });

  it('answers 500 when tooLarge gives something that is not a refusal, and rejects, never throws, for a limit that is not one', async () => {
    const outcomes: { rejected?: Error; threw?: unknown }[] = [];
    const bad = await settling({ check: () => undefined, maxBodySize: 5, tooLarge: () => ({ status: 99 }) }, outcomes);
    const limits = await Promise.all([0, -1, 1.5, Number.NaN, Infinity].map((maxBodySize) => settling({ check: () => undefined, maxBodySize }, outcomes)));
    try {
      const got = await exchange(bad.port, [head('POST', '/', { 'content-length': '6' }) + 'sixsix']);
      assert.deepEqual([got.statuses, got.closed], [[500], true]);
      assert.match(outcomes[0]!.rejected!.message, /tooLarge must give a refusal/);
      outcomes.length = 0;
      for (const server of limits) await exchange(server.port, [head('GET', '/')], 100);
      assert.equal(outcomes.length, 5);
      for (const outcome of outcomes) {
        assert.equal(outcome.threw, undefined, 'a promise came back');
        assert.ok(outcome.rejected instanceof TypeError);
        assert.match(outcome.rejected.message, /maxBodySize must be a whole number of bytes, at least 1/);
      }
    } finally {
      await bad.close();
      for (const server of limits) await server.close();
    }
  });
});

describe('admitRequest and a client that leaves, or sends too many, over HTTP/1.1', () => {
  /** Sends `text`, then drops the connection after `afterMs`. */
  const sendAndLeave = (port: number, text: string, afterMs: number) =>
    new Promise<void>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      socket.on('close', () => resolve());
      socket.write(text);
      setTimeout(() => socket.destroy(), afterMs);
    });

  it('resolves undefined, whatever the body mode, for a client that left while the check ran', async () => {
    for (const body of ['read', 'leave', 'none'] as const) {
      const settled: unknown[] = [];
      const server = await listen((req, res) => {
        void admitRequest(req, res, { body, check: () => pause(150) }).then((admitted) => settled.push(admitted));
      });
      try {
        await sendAndLeave(server.port, head('POST', '/', { 'content-length': '2' }) + 'hi', 30);
        await pause(250);
        assert.deepEqual(settled, [undefined], body);
      } finally {
        await server.close();
      }
    }
  });

  it('resolves undefined, not an empty body, and destroys the response when the client leaves mid-body', async () => {
    const settled: unknown[] = [];
    let response: NodeResponse | undefined;
    const server = await listen((req, res) => {
      response = res;
      void admitRequest(req, res, { check: () => undefined, maxBodySize: 1000 }).then((admitted) => settled.push(admitted));
    });
    try {
      await sendAndLeave(server.port, head('POST', '/', { 'content-length': '500' }) + 'only some of it', 50);
      await pause(100);
      assert.deepEqual(settled, [undefined]);
      assert.equal((response as { destroyed?: boolean }).destroyed, true);
    } finally {
      await server.close();
    }
  });

  it('resolves undefined for the request that is one too many in wait, as its connection is dropped', async () => {
    const settled = new Map<string, unknown>();
    const server = await listen((req, res) => {
      void admitRequest(req, res, { body: 'none', check: () => pause(req.url === '/0' ? 300 : 0) }).then((admitted) => {
        settled.set(req.url!, admitted);
        if (admitted) res.end(req.url);
      });
    });
    try {
      // One being checked, MAX_WAITING_REQUESTS behind it, and one more.
      const requests = Array.from({ length: MAX_WAITING_REQUESTS + 2 }, (_, i) => head('GET', `/${i}`)).join('');
      const got = await exchange(server.port, [requests], 600);
      assert.equal(got.closed, true, 'the connection was dropped');
      assert.deepEqual(got.statuses, [], 'unanswered');
      await pause(400);
      assert.equal(settled.has(`/${MAX_WAITING_REQUESTS + 1}`), true, 'the one too many settled');
      assert.equal(settled.get(`/${MAX_WAITING_REQUESTS + 1}`), undefined);
    } finally {
      await server.close();
    }
  });

  it("checks no stated length with body: 'none'", async () => {
    const seen = newSeen();
    const server = await listen(echoIfAllowed(seen, { body: 'none' }));
    try {
      const got = await exchange(server.port, [head('GET', '/a', { ...AUTH, 'content-length': String(LIMIT + 1) }) + 'x'.repeat(LIMIT + 1)], 300);
      assert.deepEqual(got.statuses.slice(0, 1), [200], 'admitted: a body on such a request is for the check to refuse');
    } finally {
      await server.close();
    }
  });
});

describe('a refusal as it is written', () => {
  const refusing = (refusal: Refusal) => (req: NodeRequest, res: NodeResponse) => void admitRequest(req, res, { check: () => refusal });

  it("sets Content-Length and Connection once, whatever the case of the caller's headers, and drops Transfer-Encoding", async () => {
    const refusal = { status: 401, headers: { 'Content-Type': 'text/plain', 'Content-Length': '999', Connection: 'keep-alive', 'Transfer-Encoding': 'chunked', 'X-Why': 'because' }, body: 'no' };
    const server = await listen(refusing(refusal));
    const server2 = await listenHttp2(refusing(refusal));
    const session = http2.connect(`http://127.0.0.1:${server2.port}`);
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.message);
    process.on('warning', onWarning);
    try {
      const got = await exchange(server.port, [head('POST', '/', { 'content-length': '0' })]);
      const lines = got.raw.split('\r\n').map((line) => line.toLowerCase()).filter((line) => !line.startsWith('date:'));
      assert.deepEqual(lines, ['http/1.1 401 unauthorized', 'content-type: text/plain', 'x-why: because', 'content-length: 2', 'connection: close', '', 'no']);
      assert.equal(got.closed, true);
      const over2 = await http2Call(session, {}, { body: 'x', keepOpen: true });
      const headers = Object.fromEntries(Object.entries(over2.headers).filter(([name]) => name !== 'date'));
      assert.deepEqual(headers, { ':status': 401, 'content-type': 'text/plain', 'x-why': 'because', 'content-length': '2' });
      assert.deepEqual([over2.body, over2.rstCode], ['no', 0]);
      await pause(20);
      assert.deepEqual(warnings, [], 'Node had no connection-specific header to warn about');
    } finally {
      process.off('warning', onWarning);
      session.destroy();
      await server.close();
      await server2.close();
    }
  });

  it('sends a 204 or 304 with no body and no Content-Length, and still closes', async () => {
    for (const status of [204, 304]) {
      const refusal = { status, headers: { etag: '"1"' }, body: 'not sent' };
      const server = await listen(refusing(refusal));
      const server2 = await listenHttp2(refusing(refusal));
      const session = http2.connect(`http://127.0.0.1:${server2.port}`);
      try {
        const got = await exchange(server.port, [head('GET', '/')]);
        assert.deepEqual(got.statuses, [status]);
        assert.doesNotMatch(got.raw, /content-length/i);
        assert.match(got.raw, /etag: "1"\r\n/);
        assert.match(got.raw, /connection: close\r\n/i);
        assert.match(got.raw, /\r\n\r\n$/, 'no body');
        assert.equal(got.closed, true);
        const over2 = await http2Call(session, {}, { body: 'x', keepOpen: true });
        assert.deepEqual([over2.status, over2.body, over2.headers['content-length'], over2.rstCode], [status, '', undefined, 0]);
      } finally {
        session.destroy();
        await server.close();
        await server2.close();
      }
    }
  });
});

describe('admitRequest and a failing check or a leaving client, over HTTP/2', () => {
  it('answers 500 on the stream and resets it when the check throws, keeps the session, and rejects with the error', async () => {
    const broke = new Error('the check broke');
    const rejected: unknown[] = [];
    const server = await listenHttp2((req, res) => {
      if (req.url === '/ok') return void admitRequest(req, res, { check: () => undefined }).then(() => res.end('ok'));
      admitRequest(req, res, { check: () => (req.url === '/false' ? (false as never) : Promise.reject(broke)) }).then(
        () => res.end('ADMITTED'),
        (error: unknown) => rejected.push(error),
      );
    });
    const session = http2.connect(`http://127.0.0.1:${server.port}`);
    try {
      const thrown = await http2Call(session, { ':path': '/throws' }, { body: 'x', keepOpen: true });
      assert.deepEqual([thrown.status, thrown.body, thrown.rstCode], [500, '', 0]);
      const falsy = await http2Call(session, { ':path': '/false' }, { body: 'x', keepOpen: true });
      assert.deepEqual([falsy.status, falsy.body, falsy.rstCode], [500, '', 0]);
      assert.equal(rejected[0], broke);
      assert.ok(rejected[1] instanceof TypeError);
      assert.equal(session.closed || session.destroyed, false);
      assert.equal((await http2Call(session, { ':path': '/ok' }, { body: 'x' })).body, 'ok');
    } finally {
      session.destroy();
      await server.close();
    }
  });

  it('resolves undefined, whatever the body mode, for a call the client reset while the check ran', async () => {
    for (const body of ['read', 'leave', 'none'] as const) {
      const settled: unknown[] = [];
      const server = await listenHttp2((req, res) => {
        void admitRequest(req, res, { body, check: () => pause(150) }).then((admitted) => settled.push(admitted));
      });
      const session = http2.connect(`http://127.0.0.1:${server.port}`);
      try {
        const stream = session.request({ ':method': 'POST', ':path': '/' });
        stream.on('error', () => {});
        stream.write('some');
        await pause(30);
        stream.close(http2.constants.NGHTTP2_CANCEL);
        await pause(250);
        assert.deepEqual(settled, [undefined], body);
      } finally {
        session.destroy();
        await server.close();
      }
    }
  });
});
