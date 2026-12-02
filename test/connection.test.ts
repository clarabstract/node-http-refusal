import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { answerAndClose, MAX_WAITING_REQUESTS, takeRequestInTurn } from '../src/index.ts';
import { exchange, head, listen } from './support.ts';

describe('answerAndClose', () => {
  it('answers with Connection: close and ends the connection, reading no more of the body', async () => {
    const server = await listen((req, res) => answerAndClose(req, res, 401, { 'content-type': 'application/json' }, '{"m":1}'));
    try {
      const answer = await exchange(server.port, [head('POST', '/', { 'content-length': '500000' })], 2000);
      assert.deepEqual(answer.statuses, [401]);
      assert.match(answer.raw, /connection: close/i);
      assert.match(answer.raw, /content-length: 7/i);
      assert.match(answer.raw, /\r\n\r\n\{"m":1\}$/);
      assert.equal(answer.closed, true);
    } finally {
      await server.close();
    }
  });

  it('sends a HEAD the headers only', async () => {
    const server = await listen((req, res) => answerAndClose(req, res, 404, {}, 'gone'));
    try {
      const answer = await exchange(server.port, [head('HEAD', '/')]);
      assert.deepEqual(answer.statuses, [404]);
      assert.match(answer.raw, /content-length: 4/i);
      assert.match(answer.raw, /\r\n\r\n$/);
    } finally {
      await server.close();
    }
  });

  it('destroys the connection when an answer has already started', async () => {
    const server = await listen((req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('partial');
      answerAndClose(req, res, 500);
    });
    try {
      const answer = await exchange(server.port, [head('GET', '/')]);
      assert.ok(!answer.statuses.includes(500), 'no second answer');
      assert.equal(answer.closed, true);
    } finally {
      await server.close();
    }
  });
});

describe('takeRequestInTurn', () => {
  /** Answers each request after `delayMs`, in turn; `/refuse` is answered and closed. */
  const serve = (delayMs: number, ran: string[]) =>
    listen((req: IncomingMessage, res: ServerResponse) =>
      takeRequestInTurn(req, res, async () => {
        ran.push(req.url ?? '');
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (req.url === '/refuse') return answerAndClose(req, res, 401);
        res.writeHead(200, { 'content-length': '0' }).end();
      }),
    );

  it(`lets ${MAX_WAITING_REQUESTS} requests wait behind one, and runs them in order`, async () => {
    const ran: string[] = [];
    const server = await serve(50, ran);
    try {
      const behind = Array.from({ length: MAX_WAITING_REQUESTS }, (_, i) => head('GET', `/${i + 1}`, i === MAX_WAITING_REQUESTS - 1 ? { connection: 'close' } : {}));
      const answer = await exchange(server.port, [head('GET', '/0') + behind.join('')], 3000);
      assert.deepEqual(answer.statuses, Array(1 + MAX_WAITING_REQUESTS).fill(200));
      assert.deepEqual(ran, Array.from({ length: 1 + MAX_WAITING_REQUESTS }, (_, i) => `/${i}`));
    } finally {
      await server.close();
    }
  });

  it(`drops the connection, unanswered, when ${MAX_WAITING_REQUESTS + 1} wait`, async () => {
    const ran: string[] = [];
    const server = await serve(300, ran);
    try {
      const answer = await exchange(server.port, [head('GET', '/0') + head('GET', '/n').repeat(MAX_WAITING_REQUESTS + 1)], 1000);
      assert.deepEqual(answer.statuses, []);
      assert.equal(answer.closed, true);
    } finally {
      await server.close();
    }
  });

  it('runs nothing pipelined behind a refusal', async () => {
    const ran: string[] = [];
    const server = await serve(20, ran);
    try {
      const answer = await exchange(server.port, [head('GET', '/refuse') + head('GET', '/after')], 1000);
      assert.deepEqual(answer.statuses, [401]);
      assert.equal(answer.closed, true);
      assert.deepEqual(ran, ['/refuse']);
    } finally {
      await server.close();
    }
  });
});
