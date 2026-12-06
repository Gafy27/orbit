#!/usr/bin/env node
import { main } from './cli.ts';

// P5.2 D3, P8.6 D6: the first SIGINT or SIGTERM asks for a stop, and each run ends at its next batch boundary. A second one exits now.
// Exiting through process.exit runs the 'exit' handlers that release file locks.
const halt = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => (halt.signal.aborted ? process.exit(1) : halt.abort()));
}

process.exitCode = await main(process.argv.slice(2), { stop: halt.signal });
