import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

export interface Listening {
  port: number;
  close(): Promise<void>;
}

/** A server on a free loopback port that sends both `request` and `checkContinue` to `listener`. */
export async function listen(listener: http.RequestListener): Promise<Listening> {
  const server = http.createServer(listener);
  server.on('checkContinue', listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface Exchange {
  raw: string;
  statuses: number[];
  /** Whether the server closed the connection before `waitMs` ran out. */
  closed: boolean;
}

/** Writes `parts` on one raw connection (each after the first answer arrives, if `afterAnswer`), and reads until the server closes or `waitMs` passes. */
export function exchange(port: number, parts: readonly string[], waitMs = 1000): Promise<Exchange> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    let raw = '';
    let closed = false;
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ raw, statuses: [...raw.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1])), closed });
    };
    const timer = setTimeout(finish, waitMs);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      raw += chunk.toString('latin1');
    });
    // Half-open on our side, so the server's FIN arrives as 'end'; a reset as 'close'.
    const onClosed = () => {
      closed = true;
      finish();
    };
    socket.on('end', onClosed);
    socket.on('close', onClosed);
    socket.on('connect', () => {
      for (const part of parts) socket.write(part, () => {});
    });
  });
}

export const head = (method: string, path: string, headers: Record<string, string> = {}) =>
  `${method} ${path} HTTP/1.1\r\nHost: x\r\n${Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('')}\r\n`;

/** An HTTP/2 server (cleartext, prior knowledge) on a free loopback port that sends both `request` and `checkContinue` to `listener`, through Node's compatibility API. */
export async function listenHttp2(listener: (req: http2.Http2ServerRequest, res: http2.Http2ServerResponse) => void): Promise<Listening & { sessions: http2.ServerHttp2Session[]; open: Set<http2.ServerHttp2Stream> }> {
  const server = http2.createServer();
  const sessions: http2.ServerHttp2Session[] = [];
  server.on('session', (session) => sessions.push(session));
  // The streams the server has been given and not yet let go of: their 'close' hasn't come.
  const open = new Set<http2.ServerHttp2Stream>();
  server.on('stream', (stream) => {
    open.add(stream);
    stream.once('close', () => open.delete(stream));
  });
  server.on('request', listener);
  server.on('checkContinue', listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sessions,
    open,
    close: () =>
      new Promise<void>((resolve) => {
        for (const session of sessions) session.destroy();
        server.close(() => resolve());
      }),
  };
}

export interface Http2Answer {
  status: number | undefined;
  headers: http2.IncomingHttpHeaders;
  body: string;
  /** The code the stream closed with: 0 is NO_ERROR. */
  rstCode: number;
  /** Whether a `100 Continue` came first. */
  continued: boolean;
}

/**
 * One call on a session of Node's HTTP/2 client. `body` is sent and the
 * request ended; with `keepOpen`, the request is left open instead, as a
 * client still sending its body would. Resolves when the stream closes, and
 * rejects if it hasn't after 3 s.
 */
export function http2Call(
  session: http2.ClientHttp2Session,
  headers: http2.OutgoingHttpHeaders,
  options: { body?: string | Buffer; keepOpen?: boolean; afterMs?: number } = {},
): Promise<Http2Answer> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':method': 'POST', ':path': '/', ...headers });
    const answer: Http2Answer = { status: undefined, headers: {}, body: '', rstCode: -1, continued: false };
    stream.on('continue', () => (answer.continued = true));
    stream.on('response', (got) => {
      answer.status = got[':status'];
      answer.headers = got;
    });
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => (answer.body += chunk));
    stream.on('error', reject);
    // A stream nobody ends fails its test instead of hanging it.
    const timer = setTimeout(() => {
      reject(new Error(`the stream was still open after 3 s (status ${answer.status})`));
      stream.destroy();
    }, 3000);
    stream.on('close', () => {
      clearTimeout(timer);
      answer.rstCode = stream.rstCode;
      resolve(answer);
    });
    const send = () => {
      if (stream.closed || stream.destroyed) return;
      if (options.keepOpen) stream.write(options.body ?? '');
      else stream.end(options.body);
    };
    if (options.afterMs) setTimeout(send, options.afterMs);
    else send();
  });
}

export interface RawFrame {
  type: number;
  flags: number;
  streamId: number;
  payload: Buffer;
}

export const FRAME = { DATA: 0, HEADERS: 1, RST_STREAM: 3, SETTINGS: 4, GOAWAY: 7 } as const;
export const END_STREAM = 0x1;

function frame(type: number, flags: number, streamId: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(9);
  head.writeUIntBE(payload.length, 0, 3);
  head.writeUInt8(type, 3);
  head.writeUInt8(flags, 4);
  head.writeUInt32BE(streamId, 5);
  return Buffer.concat([head, payload]);
}

/**
 * An HTTP/2 client that writes frames by hand and records, in order, every
 * frame the server sends, so a test can see what Node's own client hides:
 * which frame carried END_STREAM, and what came after it.
 */
export function rawHttp2(port: number): Promise<{
  frames: RawFrame[];
  /** Opens a stream with a HEADERS frame (HPACK literals); `end` sets END_STREAM. */
  open(streamId: number, method: string, path: string, end?: boolean): void;
  /** Sends `bytes` bytes of DATA on a stream; `end` sets END_STREAM. */
  data(streamId: number, bytes: number, end?: boolean): void;
  close(): void;
}> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const frames: RawFrame[] = [];
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 9) {
        const length = buffered.readUIntBE(0, 3);
        if (buffered.length < 9 + length) break;
        const received = { type: buffered.readUInt8(3), flags: buffered.readUInt8(4), streamId: buffered.readUInt32BE(5) & 0x7fffffff, payload: buffered.subarray(9, 9 + length) };
        buffered = buffered.subarray(9 + length);
        frames.push(received);
        if (received.type === FRAME.SETTINGS && !(received.flags & 0x1)) socket.write(frame(FRAME.SETTINGS, 0x1, 0));
      }
    });
    socket.on('error', () => {});
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.write(Buffer.concat([Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'), frame(FRAME.SETTINGS, 0, 0)]));
      resolve({
        frames,
        open(streamId, method, path, end = false) {
          const field = (name: string, value: string) => Buffer.concat([Buffer.from([0, name.length]), Buffer.from(name), Buffer.from([value.length]), Buffer.from(value)]);
          const block = Buffer.concat([field(':method', method), field(':scheme', 'http'), field(':path', path), field(':authority', 'x')]);
          socket.write(frame(FRAME.HEADERS, 0x4 | (end ? END_STREAM : 0), streamId, block));
        },
        data(streamId, bytes, end = false) {
          socket.write(frame(FRAME.DATA, end ? END_STREAM : 0, streamId, Buffer.alloc(bytes, 'a')));
        },
        close: () => socket.destroy(),
      });
    });
  });
}
