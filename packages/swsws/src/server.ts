/**
 * Node.js HTTP server wrapping swsws's request pipeline + handler
 * executor. Used by the Capsium conformance kit as a non-Ruby adapter:
 * spawns this server, asserts against its HTTP responses.
 *
 * Why this exists: swsws is a browser service worker — it can't be
 * driven by HTTP out of the box. The pipeline (resolver, executor,
 * auth gate, introspection) is factored pure-ish in `fetch-handler.ts`
 * so a thin Node adapter can wrap it without changes.
 *
 * Handler routes (§4a: {path, method, handler}) execute as ES modules
 * via HandlerExecutor. Static and dataset routes serve straight from
 * the in-memory model. Composite dependencies resolve from a package
 * store directory (§4a).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { loadPackage } from '@capsium/reactor-node';
import { handleRequest } from './fetch-handler.js';
import type { InstalledPackage, PackageStoreView } from './package-store.js';

export interface SwswsServerOptions {
  /** TCP port (default: 0 = ephemeral). */
  readonly port?: number;
  /** Package store directory for §4a composite dependency resolution. */
  readonly store?: string;
  /** Host (default: 127.0.0.1). */
  readonly host?: string;
}

export interface StartedServer {
  readonly server: Server;
  readonly port: number;
  readonly baseUrl: string;
  close(): Promise<void>;
}

/**
 * Load a .cap (or directory) and start an HTTP server that pipes each
 * request through swsws's pipeline. Returns the server handle and the
 * bound port (useful for port=0 ephemeral runs).
 */
export async function startSwswsServer(
  capPath: string,
  options: SwswsServerOptions = {},
): Promise<StartedServer> {
  const loaded = await loadPackage(capPath, { store: options.store });
  if (!loaded.validity.valid) {
    throw new Error(
      `package failed integrity verification: ${loaded.validity.issues.map((i) => i.kind).join(', ')}`,
    );
  }
  const installed: InstalledPackage = {
    model: loaded.model,
    contentHash: loaded.contentHash,
    validity: loaded.validity,
    dependencies: new Map(
      [...loaded.dependencies.entries()].map(([guid, dep]) => [
        guid,
        {
          model: dep.model,
          contentHash: '', // deps don't need their own hash for serving
          validity: dep.validity,
          dependencies: new Map(),
        },
      ]),
    ),
  };
  const store: PackageStoreView = { current: installed };

  const host = options.host ?? '127.0.0.1';
  const server = createServer((req, res) => handleNodeRequest(req, res, store));

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(options.port ?? 0, host, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('server.address() returned no port'));
        return;
      }
      const port = address.port;
      resolve({
        server,
        port,
        baseUrl: `http://${host}:${port}`,
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            server.close((err) => (err ? closeReject(err) : closeResolve()));
          }),
      });
    });
  });
}

/** Pipes a Node HTTP request through swsws's fetch-style pipeline. */
async function handleNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  store: PackageStoreView,
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = (req.method ?? 'GET').toUpperCase();
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        for (const v of value) headers.set(key, v);
      } else if (value !== undefined) {
        headers.set(key, value);
      }
    }
    const init: RequestInit = { method, headers };
    if (method !== 'GET' && method !== 'HEAD') {
      const body = await readBody(req);
      if (body.length > 0) init.body = new Uint8Array(body);
    }
    const fetchRequest = new Request(url, init);
    const fetchResponse = await handleRequest(fetchRequest, store);

    res.statusCode = fetchResponse.status;
    fetchResponse.headers.forEach((value, key) => res.setHeader(key, value));
    if (fetchResponse.status !== 204 && method !== 'HEAD') {
      const bytes = await fetchResponse.arrayBuffer();
      res.end(Buffer.from(bytes));
    } else {
      res.end();
    }
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'text/plain');
    res.end(`swsws-server internal error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
