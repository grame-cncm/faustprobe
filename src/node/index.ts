/**
 * Node entry point: loads libfaust from the faustwasm package and gives the
 * command a real file system. Everything else is in the browser-safe library.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';

import { FaustCompiler, LibFaust, instantiateFaustModuleFromFile } from '@grame/faustwasm/dist/esm/index.js';

import { ProbeCompiler } from '../engine.js';
import type { CliIO } from '../cli.js';
import { openCache } from './cache.js';

export * from '../index.js';

const NOISE = /^Aborted\(|exception catching is not enabled/;

/** Loads libfaust (the WebAssembly build shipped with faustwasm). */
export async function createNodeCompiler(): Promise<ProbeCompiler> {
    const require = createRequire(import.meta.url);
    const pkg = path.dirname(require.resolve('@grame/faustwasm/package.json'));
    // emscripten binds `console.error` when the module starts: hand it one
    // that drops the abort notice libfaust's exceptions print beside the error
    const original = console.error;
    console.error = (...a: unknown[]) => {
        if (typeof a[0] === 'string' && NOISE.test(a[0])) return;
        original(...a);
    };
    let module;
    try {
        module = await instantiateFaustModuleFromFile(path.join(pkg, 'libfaust-wasm', 'libfaust-wasm.js'));
    } finally {
        console.error = original;
    }
    return new ProbeCompiler(new FaustCompiler(new LibFaust(module)));
}

/**
 * Copies host directories into libfaust's virtual file system (once each, the
 * `.lib` and `.dsp` files and their subdirectories), so that `import` and
 * `library` find them; returns their virtual paths.
 */
export function mirrorDirs(compiler: ProbeCompiler, hostDirs: string[]): string[] {
    const mirrored = mirrors.get(compiler) ?? new Map<string, string>();
    mirrors.set(compiler, mirrored);
    return hostDirs.map((dir) => {
        const real = path.resolve(dir);
        let virtual = mirrored.get(real);
        if (virtual === undefined) {
            virtual = `/faustprobe/d${mirrored.size}`;
            copyTree(compiler, real, virtual, 0);
            mirrored.set(real, virtual);
        }
        return virtual;
    });
}

const mirrors = new WeakMap<ProbeCompiler, Map<string, string>>();

function copyTree(compiler: ProbeCompiler, host: string, virtual: string, depth: number) {
    const fsv = compiler.fs();
    fsv.mkdirTree(virtual);
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(host, { withFileTypes: true });
    } catch {
        return;
    }
    for (const e of entries) {
        const from = path.join(host, e.name);
        if (e.isDirectory() && depth < 3 && !e.name.startsWith('.') && e.name !== 'node_modules') {
            copyTree(compiler, from, `${virtual}/${e.name}`, depth + 1);
        } else if (e.isFile() && /\.(lib|dsp)$/.test(e.name)) {
            try {
                fsv.writeFile(`${virtual}/${e.name}`, fs.readFileSync(from));
            } catch {
                // unreadable: libfaust will report the missing import
            }
        }
    }
}

/** The command's input and output on the process's streams and the host file system. */
export function nodeIO(): CliIO {
    return {
        stdout: (line) => process.stdout.write(line + '\n'),
        stderr: (line) => process.stderr.write(line + '\n'),
        readText: (p) => io(() => fs.readFileSync(p, 'utf8')),
        readBytes: (p) => io(() => new Uint8Array(fs.readFileSync(p))),
        writeBytes: (p, data) => io(() => fs.writeFileSync(p, data)),
        mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        importDirs: mirrorDirs,
        openCache,
    };
}

/** Node's errors in the words of Rust's `std::io::Error`, as faust-rs prints them. */
const OS_ERRORS: Record<string, [string, number]> = {
    ENOENT: ['No such file or directory', 2],
    EACCES: ['Permission denied', 13],
    EISDIR: ['Is a directory', 21],
    ENOTDIR: ['Not a directory', 20],
    EEXIST: ['File exists', 17],
};

function io<T>(work: () => T): T {
    try {
        return work();
    } catch (e) {
        const known = OS_ERRORS[(e as NodeJS.ErrnoException).code ?? ''];
        if (known) throw new Error(`${known[0]} (os error ${known[1]})`);
        throw e;
    }
}
