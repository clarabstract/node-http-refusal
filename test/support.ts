import http from 'node:http';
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
