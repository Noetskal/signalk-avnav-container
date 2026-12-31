import http from 'node:http';
import type { Duplex } from 'node:stream';

const LOCAL = '127.0.0.1';
const STREAM = '/signalk/v1/stream';
const LOGIN = '/signalk/v1/auth/login';

/**
 * What AvNav's Signal K handler uses. AvNav forwards GET requests of anyone who
 * can open it, also to this gateway (its /proxy/ path). Everything else in
 * Signal K must therefore stay closed.
 */
const READABLE = [
  /^\/signalk\/?$/,
  /^\/signalk\/v1\/api\/(vessels|atons|resources\/charts)(\/|$)/,
  /^\/signalk\/v2\/api\/(notifications|vessels\/self\/navigation\/course)(\/|$)/,
  /^\/signalk\/chart-tiles\/(?!cache\/)/
];
const WRITABLE =
  /^\/signalk\/v2\/api\/(notifications|vessels\/self\/navigation\/course)(\/|$)/;

/** Connection specific, or replaced by the gateway. */
const DROPPED = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'authorization',
  'cookie',
  'origin'
]);

export interface Gateway {
  /**
   * Ends the open streams, AvNav then opens new ones. Signal K checks the token
   * only when a stream is opened.
   */
  dropStreams(): void;
  close(): Promise<void>;
}

/** The URL as Signal K shall see it, or null if it is not allowed. */
function allowedPath(req: http.IncomingMessage): string | null {
  // URL also resolves "..", so what is checked is what is sent.
  const url = new URL(req.url ?? '/', 'http://localhost');
  const allowed =
    req.method === 'GET'
      ? READABLE.some(pattern => pattern.test(url.pathname))
      : ['PUT', 'DELETE'].includes(req.method ?? '') &&
        WRITABLE.test(url.pathname);
  return allowed ? url.pathname + url.search : null;
}

/**
 * Passes AvNav's requests on to Signal K and adds the access token, because
 * AvNav itself can neither store a token nor log in for reading. Listens on the
 * loopback address only: whoever reaches it needs no login.
 */
export async function openGateway(
  port: number,
  target: number,
  getToken: () => string | null
): Promise<Gateway> {
  const sockets = new Set<Duplex>();
  const own = `localhost:${port}`;

  /** Keeps web pages opened on this machine from using the gateway. */
  const foreign = ({ headers }: http.IncomingMessage) =>
    headers.host !== own ||
    (headers.origin !== undefined && headers.origin !== `http://${own}`);

  function forward(
    req: http.IncomingMessage,
    path: string,
    extra: http.OutgoingHttpHeaders = {}
  ): http.ClientRequest {
    const token = getToken();
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([name]) => !DROPPED.has(name))
    );
    return http.request({
      host: LOCAL,
      port: target,
      method: req.method,
      path,
      // Signal K derives the addresses it announces from the Host header, so
      // AvNav keeps using the gateway.
      headers: {
        ...headers,
        ...(token && { authorization: `Bearer ${token}` }),
        ...extra
      }
    });
  }

  const server = http.createServer((req, res) => {
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (foreign(req)) return answer(403, { message: 'Forbidden' });

    // AvNav insists on logging in before it sends anything.
    if (req.method === 'POST' && req.url === LOGIN) {
      req.resume();
      return answer(200, { token: 'added-by-the-plugin' });
    }

    const path = allowedPath(req);
    if (!path) return answer(403, { message: 'Not available for AvNav' });

    const upstream = forward(req, path);
    upstream.on('response', reply => {
      const headers = Object.entries(reply.headers).filter(
        ([name]) => !DROPPED.has(name) && name !== 'set-cookie'
      );
      res.writeHead(reply.statusCode ?? 502, Object.fromEntries(headers));
      reply.pipe(res);
      reply.on('error', () => res.destroy());
    });
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else answer(502, { message: 'Signal K does not answer' });
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });

  server.on('upgrade', (req, socket, head) => {
    const refuse = (status: number) => {
      socket.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n` +
          'Connection: close\r\n\r\n'
      );
    };
    socket.on('error', () => socket.destroy());

    const url = new URL(req.url ?? '/', 'http://localhost');
    if (foreign(req) || url.pathname !== STREAM) return refuse(403);
    // The placeholder from the login above.
    url.searchParams.delete('token');

    const upstream = forward(req, url.pathname + url.search, {
      connection: 'Upgrade'
    });
    upstream.on('upgrade', (reply, peer, peerHead) => {
      const lines = [`HTTP/1.1 101 ${http.STATUS_CODES[101]}`];
      for (let i = 0; i < reply.rawHeaders.length; i += 2) {
        lines.push(`${reply.rawHeaders[i]}: ${reply.rawHeaders[i + 1]}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (peerHead.length) socket.write(peerHead);
      if (head.length) peer.write(head);

      for (const [from, to] of [
        [socket, peer],
        [peer, socket]
      ]) {
        sockets.add(from);
        from.on('error', () => from.destroy());
        from.on('close', () => {
          sockets.delete(from);
          to.destroy();
        });
        from.pipe(to);
      }
    });
    upstream.on('response', reply => {
      reply.resume();
      refuse(reply.statusCode ?? 502);
    });
    upstream.on('error', () => refuse(502));
    socket.on('close', () => upstream.destroy());
    upstream.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'EADDRINUSE'
          ? new Error(`Port ${port} for signing in without a password is in use`)
          : error
      )
    );
    server.listen(port, LOCAL, resolve);
  });

  const dropStreams = () => {
    for (const socket of sockets) socket.destroy();
  };

  return {
    dropStreams,
    close: () =>
      new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
        dropStreams();
      })
  };
}
