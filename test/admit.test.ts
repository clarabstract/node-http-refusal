// admitRequest behind real Node servers: over raw sockets for HTTP/1.1, and
// with Node's http2 client (or frames by hand) for HTTP/2.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { setTimeout as pause } from 'node:timers/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { admitRequest, readBody, type AdmitOptions } from '../src/index.ts';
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
  return async (req: IncomingMessage, res: ServerResponse) => {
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
    res.writeHead(200, { 'content-length': String(body.byteLength) });
    res.end(req.method === 'HEAD' ? undefined : body);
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

  it('throws for a limit that is not a whole number of bytes, and rejects, with nothing answered, when the check throws', async () => {
    const outcomes: unknown[] = [];
    const server = await listen((req, res) => {
      try {
        admitRequest(req, res, { check: () => undefined, maxBodySize: 0 });
      } catch (error) {
        outcomes.push(error);
      }
      admitRequest(req, res, {
        check: () => {
          throw new Error('the check broke');
        },
      }).then(undefined, (error: unknown) => {
        outcomes.push(error, res.headersSent);
        res.writeHead(500, { 'content-length': '0' }).end();
      });
    });
    try {
      const got = await exchange(server.port, [head('POST', '/a', { 'content-length': '0' })], 300);
      assert.deepEqual(got.statuses, [500]);
      assert.ok(outcomes[0] instanceof TypeError);
      assert.match((outcomes[0] as Error).message, /maxBodySize must be a whole number of bytes, at least 1/);
      assert.equal((outcomes[1] as Error).message, 'the check broke');
      assert.equal(outcomes[2], false);
    } finally {
      await server.close();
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
