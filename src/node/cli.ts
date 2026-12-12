/** `faustprobe` on Node. */

import { runCli } from '../cli.js';
import { createNodeCompiler, nodeIO } from './index.js';

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
    const compiler = await createNodeCompiler();
    return runCli(argv, compiler, nodeIO());
}
