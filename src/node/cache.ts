/**
 * `--cache DIR` on Node: one file per compiled program.
 *
 * - An entry is the file KEY.fpcache of DIR. The key is a hash of all that
 *   decides the program: this package and faustwasm's files, the name and the
 *   text of the program, the compiler options, the import directories.
 * - The entry also holds the hash of every library of the host the program
 *   was compiled with, and the places looked at before them where no file was.
 *   A library that has changed, or a new one that would now be found first,
 *   makes the entry stale: the program is compiled again, the entry replaced.
 * - An entry is written aside then renamed, so that runs may share DIR at the
 *   same time. One that is damaged is as good as none.
 * - Nothing is ever removed: DIR belongs to whoever gives it.
 *
 * A program read back needs neither libfaust nor the import directories,
 * which are not copied into its virtual file system: with a large one, that
 * copy is longer than the compilation.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import type { CompileRequest, ProgramCache } from '../cache.js';
import type { Factory, ProbeCompiler } from '../engine.js';

/** To be changed with the format of an entry, or with what its key is made of. */
const HEADER = 'faustprobe typescript cache 1';

/** The second line of an entry, after the header; the WebAssembly bytes follow it. */
interface Entry {
    json: string;
    shaKey: string;
    /** The libraries of the host: path and hash. */
    libraries: [string, string][];
    /** Where a file would have been found before one of them. */
    absent: string[];
    /** Hash of the WebAssembly bytes. */
    code: string;
}

const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/** Opens the cache of `dir`, created if needed; an Error when it cannot be. */
export function openCache(dir: string, warn: (line: string) => void): ProgramCache {
    try {
        fs.mkdirSync(dir, { recursive: true });
        if (!fs.statSync(dir).isDirectory()) throw new Error();
    } catch {
        throw new Error(`--cache: \`${dir}\` is not a directory and cannot be made one`);
    }
    return new DiskCache(dir, warn);
}

class DiskCache implements ProgramCache {
    private readonly tool = toolStamp();

    constructor(
        private readonly dir: string,
        private readonly warn: (line: string) => void
    ) {}

    private path(request: CompileRequest): string {
        const { name, source, double, args, poly, hostDirs } = request;
        const key = [HEADER, this.tool, name, source, double, args, poly, hostDirs.map((d) => path.resolve(d))];
        return path.join(this.dir, `${hash(JSON.stringify(key))}.fpcache`);
    }

    read(request: CompileRequest): Factory | null {
        try {
            const content = fs.readFileSync(this.path(request));
            const first = content.indexOf('\n');
            const second = content.indexOf('\n', first + 1);
            if (second < 0 || content.toString('utf8', 0, first) !== HEADER) return null;
            const entry = JSON.parse(content.toString('utf8', first + 1, second)) as Entry;
            const code = new Uint8Array(content.subarray(second + 1));
            if (hash(code) !== entry.code) return null;
            if (entry.libraries.some(([library, text]) => hash(fs.readFileSync(library)) !== text)) return null;
            if (entry.absent.some((place) => fs.existsSync(place))) return null;
            return {
                name: request.name,
                module: new WebAssembly.Module(code),
                json: entry.json,
                double: request.double,
                poly: request.poly,
                shaKey: entry.shaKey,
                code,
                compileSeconds: 0,
            };
        } catch {
            return null; // no entry, a damaged one, or a library that is gone
        }
    }

    write(request: CompileRequest, factory: Factory, compiler: ProbeCompiler, importDirs: string[]): void {
        const vfs = compiler.fs();
        const { library_list = [], include_pathnames = [] } = JSON.parse(factory.json) as {
            library_list?: string[];
            include_pathnames?: string[];
        };
        /** The host's path of a virtual one, `null` for what faustwasm brings itself. */
        const onHost = (file: string) => {
            const at = importDirs.findIndex((dir) => file.startsWith(dir + '/'));
            return at < 0 ? null : path.join(path.resolve(request.hostDirs[at]), file.slice(importDirs[at].length + 1));
        };
        const libraries = new Map<string, string>();
        const absent = new Set<string>();
        for (const library of library_list) {
            const host = onHost(library);
            // a list that names what is not there says nothing of what was read
            if (!vfs.analyzePath(library).exists) return;
            // the text libfaust read, whatever the host's file has become since
            if (host) libraries.set(host, hash(vfs.readFile(library) as Uint8Array));
            for (const place of placesBefore(library, include_pathnames)) {
                const hostPlace = onHost(place);
                // a file there has another name than the import's: it was not taken
                if (hostPlace && !vfs.analyzePath(place).exists) absent.add(hostPlace);
            }
        }
        const entry: Entry = {
            json: factory.json,
            shaKey: factory.shaKey,
            libraries: [...libraries],
            absent: [...absent],
            code: hash(factory.code),
        };
        const file = this.path(request);
        const aside = `${file}.${process.pid}`;
        try {
            // aside, then renamed: a run that reads it now has the old one or the new one
            fs.writeFileSync(aside, Buffer.concat([Buffer.from(`${HEADER}\n${JSON.stringify(entry)}\n`), factory.code]));
            fs.renameSync(aside, file);
        } catch {
            fs.rmSync(aside, { force: true });
            this.warn(`warning: --cache: cannot write \`${file}\``);
        }
    }
}

/** The places libfaust looked at before `library`, for a file of that name, in `dirs`, in the order it searches them. */
function* placesBefore(library: string, dirs: string[]): Generator<string> {
    for (const dir of dirs) {
        if (!library.startsWith(dir + '/')) continue;
        const name = library.slice(dir.length + 1);
        for (const before of dirs) {
            if (before === dir) break;
            yield `${before}/${name}`;
        }
    }
}

/**
 * What compiles, by the size and the date of its files: this package, whose
 * version is the same from one commit to the next, and faustwasm.
 *
 * libfaust's files are named, not listed from their directory: faustwasm
 * writes a module there each time it loads libfaust, removed at once, that
 * another run would find in the list.
 */
function toolStamp(): string {
    const wasm = path.dirname(createRequire(import.meta.url).resolve('@grame/faustwasm/package.json'));
    const files = [
        fileURLToPath(new URL('../engine.js', import.meta.url)),
        fileURLToPath(new URL('../cli.js', import.meta.url)),
        path.join(wasm, 'dist', 'esm', 'index.js'),
        ...['js', 'data', 'wasm'].map((type) => path.join(wasm, 'libfaust-wasm', `libfaust-wasm.${type}`)),
    ];
    return files.map((file) => ((s) => `${file} ${s.size} ${s.mtimeMs}`)(fs.statSync(file))).join('\n');
}
