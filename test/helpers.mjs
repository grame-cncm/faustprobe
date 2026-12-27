// Shared by the tests: runs this port in-process and faust-rs's faustprobe as
// a process, and compares two outputs number by number.

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../dist/cli.js';
import { createNodeCompiler, nodeIO } from '../dist/node/index.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DSP = path.join(ROOT, 'test', 'dsp');

/**
 * faust-rs's probe: `FAUSTPROBE_RUST`, else `faustprobe` in /usr/local/bin or
 * on the PATH. The C++ port installs itself there under the same name: what
 * says it is another implementation is left out, and named in `NO_RUST`.
 */
const others = [];
export const RUST = (() => {
    const which = spawnSync('which', ['faustprobe'], { encoding: 'utf8' });
    const candidates = [process.env.FAUSTPROBE_RUST, '/usr/local/bin/faustprobe', which.status === 0 && which.stdout.trim()];
    for (const c of new Set(candidates.filter(Boolean))) {
        if (!fs.existsSync(c)) continue;
        // a build that predates the provenance prints none: it is faust-rs's
        const said = spawnSync(c, ['-v', '--format', 'json'], { encoding: 'utf8' }).stdout;
        const implementation = /"implementation": *"([^"]*)"/.exec(said)?.[1] ?? 'rust';
        if (implementation === 'rust') return c;
        others.push(`${c} is the ${implementation} one`);
    }
    return null;
})();

/** Why the tests against faust-rs's probe are skipped when there is none. */
export const NO_RUST = `no faustprobe of faust-rs${others.length ? ` (${others.join(', ')})` : ''}: set FAUSTPROBE_RUST to one`;

let compiler = null;
export async function ts(args) {
    compiler ??= await createNodeCompiler();
    const out = [];
    const err = [];
    const io = { ...nodeIO(), stdout: (l) => out.push(l + '\n'), stderr: (l) => err.push(l + '\n') };
    const status = await runCli(args, compiler, io);
    return { status, stdout: out.join(''), stderr: err.join('') };
}

/** The command itself, a process whose outputs are pipes: for `--timeout`, which ends it. */
export function command(args) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'faustprobe.js'), ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
        const out = { stdout: '', stderr: '' };
        for (const stream of ['stdout', 'stderr']) child[stream].setEncoding('utf8').on('data', (text) => (out[stream] += text));
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, ...out }));
    });
}

export function rust(args) {
    const r = spawnSync(RUST, args, { encoding: 'utf8', cwd: ROOT, maxBuffer: 64 << 20 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * A JSON document without its `provenance` object, which names the
 * implementation that wrote it and so differs by design (and is missing
 * from faust-rs builds that predate it).
 */
export function withoutProvenance(text) {
    return text.replace(/^ *"provenance": \{\n(?:.*\n)*? *\},?\n/gm, '');
}

const NUMBER = /^-?(\d+(\.\d+)?([eE][-+]?\d+)?|inf|NaN)/;

/** Text and numbers, a number being one no word character precedes. */
export function tokens(text) {
    const out = [];
    let start = 0;
    for (let i = 0; i < text.length; ) {
        const afterWord = i > 0 && /[A-Za-z0-9_]/.test(text[i - 1]);
        const m = afterWord ? null : NUMBER.exec(text.slice(i, i + 40));
        if (m) {
            if (start < i) out.push({ number: false, text: text.slice(start, i) });
            out.push({ number: true, text: m[0] });
            i += m[0].length;
            start = i;
        } else i++;
    }
    if (start < text.length) out.push({ number: false, text: text.slice(start) });
    return out;
}

/**
 * Compares two outputs: the same text, numbers within `rel` of the larger or
 * `abs`. Returns `{ same, worst, first }`: whether they agree, the largest
 * relative gap seen, the first disagreement.
 */
export function close(expected, actual, { rel = 1e-9, abs = 1e-12 } = {}) {
    const want = tokens(withoutProvenance(expected));
    const got = tokens(withoutProvenance(actual));
    let worst = 0;
    for (let k = 0; k < Math.min(want.length, got.length); k++) {
        const [a, b] = [want[k], got[k]];
        if (a.text === b.text) continue;
        if (a.number && b.number) {
            const [x, y] = [Number(a.text), Number(b.text)];
            const gap = Math.abs(x - y);
            const scale = Math.max(Math.abs(x), Math.abs(y));
            if (scale > 0 && Number.isFinite(gap)) worst = Math.max(worst, gap / scale);
            if (gap <= abs || gap <= rel * scale) continue;
        }
        const line = want.slice(0, k).map((t) => t.text).join('').split('\n').length;
        return { same: false, worst, first: `line ${line}: \`${b.text.slice(0, 80)}\` where faust-rs printed \`${a.text.slice(0, 80)}\`` };
    }
    if (want.length !== got.length) return { same: false, worst, first: 'one output is longer than the other' };
    return { same: true, worst, first: null };
}
