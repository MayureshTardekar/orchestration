#!/usr/bin/env node
// CLI entry point. All argument parsing and commands live in src/cli.js.
import { main } from '../src/cli.js';

const code = await main(process.argv.slice(2));
process.exitCode = code;
