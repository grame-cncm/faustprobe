#!/usr/bin/env node
import { main } from '../dist/node/cli.js';

const code = await main();
// Let stdout drain before leaving.
process.stdout.write('', () => process.exit(code));
