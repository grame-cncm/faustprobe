/** `faustprobe` on Node. */

import { parseArgs } from '../args.js';
import { runCli } from '../cli.js';
import { createNodeCompiler, nodeIO } from './index.js';
import { runWatched } from './timeout.js';

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
    const io = nodeIO();
    if (limitsCompilation(argv)) return runWatched(argv, io.stdout, io.stderr);
    const compiler = await createNodeCompiler();
    return runCli(argv, compiler, io);
}

function limitsCompilation(argv: string[]): boolean {
    try {
        return parseArgs(argv).timeout > 0;
    } catch {
        return false; // `runCli` says what is wrong
    }
}
