import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import {
  answerAndClose,
  hasBody,
  headersOf,
  readBody,
  readMaxRequestBodySize,
  requestPath,
  sendContinueIfAsked,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  TOO_LARGE,
} from '../src/index.ts';
import { exchange, head, listen } from './support.ts';

const fake = (headers: IncomingMessage['headers']) => ({ headers }) as IncomingMessage;

describe('requestPath', () => {
  it('cuts the query string and nothing else', () => {
    assert.equal(requestPath('/graphql'), '/graphql');
    assert.equal(requestPath('/graphql?x=1'), '/graphql');
    assert.equal(requestPath('/graphql?'), '/graphql');
    assert.equal(requestPath('/x?/graphql'), '/x');
    assert.equal(requestPath('/%67raphql'), '/%67raphql');
    assert.equal(requestPath('//graphql'), '//graphql');
  });
  it('gives null for a target that is not origin-form', () => {
    for (const target of ['http://127.0.0.1/graphql', 'graphql', '*', '', undefined]) assert.equal(requestPath(target), null, String(target));
  });
});

describe('headersOf', () => {
  it('reads a header by name in any case, and joins a repeated one', () => {
    const headers = headersOf(fake({ authorization: 'Bearer x', 'x-many': ['a', 'b'] }));
    assert.equal(headers.get('Authorization'), 'Bearer x');
    assert.equal(headers.get('X-MANY'), 'a, b');
    assert.equal(headers.get('tenant-id'), null);
  });
});

describe('hasBody', () => {
  it('is true for a chunked body or a length other than 0', () => {
    assert.equal(hasBody(fake({})), false);
    assert.equal(hasBody(fake({ 'content-length': '0' })), false);
    assert.equal(hasBody(fake({ 'content-length': '3' })), true);
    assert.equal(hasBody(fake({ 'transfer-encoding': 'chunked' })), true);
  });
});

describe('readMaxRequestBodySize', () => {
  it('gives the setting, or 1 MiB when it is left out', () => {
    const problems: string[] = [];
    assert.equal(DEFAULT_MAX_REQUEST_BODY_SIZE, 1024 * 1024);
    assert.equal(readMaxRequestBodySize(undefined, problems), DEFAULT_MAX_REQUEST_BODY_SIZE);
    assert.equal(readMaxRequestBodySize(1, problems), 1);
    assert.deepEqual(problems, []);
  });
  it('adds a problem for anything but a whole number of bytes, at least 1', () => {
    for (const given of [0, -1, 1.5, '10', Number.MAX_SAFE_INTEGER + 2]) {
      const problems: string[] = [];
      readMaxRequestBodySize(given, problems);
      assert.deepEqual(problems, ['maxRequestBodySize must be a whole number of bytes, at least 1'], String(given));
    }
  });
});

describe('readBody', () => {
  const LIMIT = 10;
  const serve = () =>
    listen(async (req, res) => {
      sendContinueIfAsked(req, res);
      let body: Buffer | typeof TOO_LARGE;
      try {
        body = await readBody(req, LIMIT);
      } catch {
        res.destroy();
        return;
      }
      if (body === TOO_LARGE) return answerAndClose(req, res, 413);
      res.writeHead(200, { 'content-length': String(body.byteLength) }).end(body);
    });

  it('reads a body up to the limit, and exactly the limit', async () => {
    const server = await serve();
    try {
      const answer = await exchange(server.port, [head('POST', '/', { 'content-length': '10', connection: 'close' }) + '0123456789']);
      assert.deepEqual(answer.statuses, [200]);
      assert.match(answer.raw, /\r\n\r\n0123456789$/);
    } finally {
      await server.close();
    }
  });

  it('stops at the limit for a chunked body, with no length stated', async () => {
    const server = await serve();
    try {
      const chunk = (text: string) => `${text.length.toString(16)}\r\n${text}\r\n`;
      const answer = await exchange(server.port, [head('POST', '/', { 'transfer-encoding': 'chunked' }) + chunk('012345') + chunk('6789A')]);
      assert.deepEqual(answer.statuses, [413]);
      assert.equal(answer.closed, true);
    } finally {
      await server.close();
    }
  });

  it('rejects when the client goes away mid-body', async () => {
    let rejected = false;
    const server = await listen(async (req) => {
      try {
        await readBody(req, LIMIT);
      } catch {
        rejected = true;
      }
    });
    try {
      await exchange(server.port, [head('POST', '/', { 'content-length': '10' }) + '01234'], 100);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(rejected, true);
    } finally {
      await server.close();
    }
  });
});

describe('sendContinueIfAsked', () => {
  it('sends 100 Continue to an HTTP/1.1 request that asked, and nothing to one that did not', async () => {
    const server = await listen((req, res) => {
      sendContinueIfAsked(req, res);
      res.writeHead(204).end();
    });
    try {
      const asked = await exchange(server.port, [head('POST', '/', { 'content-length': '2', expect: '100-continue', connection: 'close' })], 300);
      assert.deepEqual(asked.statuses, [100, 204]);
      const silent = await exchange(server.port, [head('POST', '/', { 'content-length': '0', connection: 'close' })], 300);
      assert.deepEqual(silent.statuses, [204]);
    } finally {
      await server.close();
    }
  });
});
