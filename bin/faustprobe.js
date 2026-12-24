#!/usr/bin/env node
import { main } from '../dist/node/cli.js';

const code = await main();
// Let stdout and stderr drain before leaving.
process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
