#!/usr/bin/env node
/**
 * swsws-server: a Node HTTP server that serves a Capsium .cap package
 * through swsws's request pipeline (resolver + HandlerExecutor + §7
 * introspection). Used by the Capsium conformance kit as the swsws
 * adapter target.
 *
 * Usage:
 *   swsws-server <cap-path> [--port <port>] [--store <dir>] [--host <host>]
 *
 * The server prints its base URL on stdout once listening, then exits
 * on SIGINT/SIGTERM.
 */
import { startSwswsServer } from '../server.js';

interface ParsedArgs {
  capPath: string | undefined;
  port: number | undefined;
  store: string | undefined;
  host: string | undefined;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { capPath: undefined, port: undefined, store: undefined, host: undefined };
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--port':
        out.port = next ? Number(next) : undefined;
        i += 2;
        break;
      case '--store':
        out.store = next;
        i += 2;
        break;
      case '--host':
        out.host = next;
        i += 2;
        break;
      case '--help':
        process.stdout.write(
          [
            'Usage: swsws-server <cap-path> [--port <port>] [--store <dir>] [--host <host>]',
            '',
            'Starts a Node HTTP server that serves the given Capsium package through',
            'swsws (resolver + HandlerExecutor). Prints the base URL on stdout once',
            'listening.',
          ].join('\n') + '\n',
        );
        process.exit(0);
        break;
      default: {
        if (arg === undefined) {
          i += 1;
          break;
        }
        if (arg.startsWith('--')) {
          process.stderr.write(`unknown flag: ${arg}\n`);
          process.exit(2);
        }
        out.capPath = arg;
        i += 1;
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.capPath === undefined) {
    process.stderr.write('Usage: swsws-server <cap-path> [--port <port>] [--store <dir>]\n');
    process.exit(2);
  }

  try {
    const opts: { port?: number; store?: string; host?: string } = {};
    if (args.port !== undefined) opts.port = args.port;
    if (args.store !== undefined) opts.store = args.store;
    if (args.host !== undefined) opts.host = args.host;
    const started = await startSwswsServer(args.capPath, opts);
    process.stdout.write(`${started.baseUrl}\n`);
    const shutdown = (): void => {
      started.close().then(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (err) {
    process.stderr.write(
      `swsws-server failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}

await main();
