/**
 * `--cache DIR`: the programs earlier runs compiled. What a cache does is
 * here, for the command; where it keeps them is the host's (`node/cache.ts`).
 */

import type { Factory, ProbeCompiler } from './engine.js';

/** All that decides what a compilation gives, but the compiler and the libraries. */
export interface CompileRequest {
    name: string;
    source: string;
    double: boolean;
    /** Further compiler options. */
    args: string[];
    poly: boolean;
    /** The import directories, as paths of the host, in the order libfaust is given them. */
    hostDirs: string[];
}

/** Compiled programs that outlive a run. */
export interface ProgramCache {
    /** The program an earlier run compiled the same way, `null` when it has to be compiled. */
    read(request: CompileRequest): Factory | null;
    /**
     * Keeps a program just compiled, with the text of the libraries it was
     * made from: `importDirs` are the paths of `request.hostDirs` in the
     * virtual file system of `compiler`.
     */
    write(request: CompileRequest, factory: Factory, compiler: ProbeCompiler, importDirs: string[]): void;
}
