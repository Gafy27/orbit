#!/usr/bin/env node
import { main } from './cli.ts';

// Exiting through process.exit runs the 'exit' handlers that release job locks.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(1));

process.exitCode = await main(process.argv.slice(2));
