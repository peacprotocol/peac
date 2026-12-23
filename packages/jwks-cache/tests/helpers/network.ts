/**
 * Test helpers: a fixed DNS table, a socket-connect counter and loopback
 * servers. Nothing here reaches a real DNS server or a non-loopback address.
 */

import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { vi } from 'vitest';

type Answer = { address: string; family: 4 | 6 };
type LookupCallback = (err: Error | null, address?: string | Answer[], family?: number) => void;

function familyOf(address: string): 4 | 6 {
  return address.includes(':') ? 6 : 4;
}

function notFound(hostname: string): Error {
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
    code: 'ENOTFOUND',
    hostname,
  });
}

/**
 * Answer every DNS lookup from `table`. Names that are not in the table fail
 * as not found, so a test never sends a real DNS query. Both the promise and
 * the callback forms are covered.
 */
export function stubDns(table: Record<string, string[]>): {
  promiseLookup: ReturnType<typeof vi.fn>;
  callbackLookup: ReturnType<typeof vi.fn>;
} {
  const answer = (hostname: string): Answer[] | null => {
    const entry = table[hostname.toLowerCase()];
    return entry ? entry.map((address) => ({ address, family: familyOf(address) })) : null;
  };

  const promiseLookup = vi.spyOn(dns.promises, 'lookup').mockImplementation((async (
    hostname: string,
    options?: unknown
  ) => {
    const found = answer(hostname);
    if (!found) throw notFound(hostname);
    const all =
      typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    if (all) return found;
    if (found.length === 0) throw notFound(hostname);
    return found[0];
  }) as never);

  const callbackLookup = vi.spyOn(dns, 'lookup').mockImplementation(((
    hostname: string,
    options: unknown,
    callback?: LookupCallback
  ) => {
    const cb = (typeof options === 'function' ? options : callback) as LookupCallback;
    const all =
      typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    const found = answer(hostname);
    process.nextTick(() => {
      if (!found || found.length === 0) {
        cb(notFound(hostname));
      } else if (all) {
        cb(null, found);
      } else {
        cb(null, found[0].address, found[0].family);
      }
    });
  }) as never);

  return {
    promiseLookup: promiseLookup as unknown as ReturnType<typeof vi.fn>,
    callbackLookup: callbackLookup as unknown as ReturnType<typeof vi.fn>,
  };
}

/** Options passed to each outbound socket connect, recorded and then refused. */
export function recordConnects(): Array<Record<string, unknown>> {
  const seen: Array<Record<string, unknown>> = [];
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    seen.push(
      (typeof args[0] === 'object' && args[0] !== null ? args[0] : {}) as Record<string, unknown>
    );
    process.nextTick(() =>
      this.destroy(new Error('outbound connections are refused in this test'))
    );
    return this;
  } as never);
  return seen;
}

/**
 * Count outbound socket connection attempts and refuse each one, so a test can
 * assert that no connection was even attempted.
 */
export function countConnectAttempts(): { readonly count: number } {
  const counter = { count: 0 };
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) {
    counter.count++;
    process.nextTick(() =>
      this.destroy(new Error('outbound connections are refused in this test'))
    );
    return this;
  } as never);
  return counter;
}

export interface TestServer {
  readonly port: number;
  readonly paths: string[];
  close(): Promise<void>;
}

/** Start an HTTP server on 127.0.0.1 that records each request path. */
export async function startHttpServer(handler: http.RequestListener): Promise<TestServer> {
  const paths: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    paths.push(req.url ?? '');
    handler(req, res);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    paths,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Start a TCP server on 127.0.0.1 that counts and drops every connection. */
export async function startCountingTcpServer(): Promise<{
  readonly port: number;
  readonly connections: () => number;
  close(): Promise<void>;
}> {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Start a TCP server on 127.0.0.1 that reads each HTTP request head and hands
 * the socket to `onRequest`, which writes raw bytes or closes the connection.
 */
export async function startRawHttpServer(onRequest: (socket: net.Socket) => void): Promise<{
  readonly port: number;
  readonly requests: () => number;
  close(): Promise<void>;
}> {
  let requests = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let head = '';
    socket.on('data', (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      head = '';
      requests++;
      onRequest(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests: () => requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
