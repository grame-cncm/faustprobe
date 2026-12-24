#!/usr/bin/env node
// Replays the output snapshots of faust-rs's faustprobe
// (crates/cranelift-ffi/tests/output/expected/*.txt) with this port, in one
// process, masks them as faust-rs's own test does, and sorts the cases:
// identical, the same but for the last digits (rel 1e-9 / abs 1e-12, faust-rs's
// cross-platform tolerance), or different (with the first difference).
//
//   node tools/snapshots.mjs [FAUST_RS_DIR] [--filter SUBSTRING] [--json REPORT] [--show]

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCli } from '../dist/cli.js';
import { createNodeCompiler, nodeIO } from '../dist/node/index.js';

const argv = process.argv.slice(2);
const opt = (name) => {
    const i = argv.indexOf(name);
    if (i < 0) return null;
    const v = argv[i + 1];
    argv.splice(i, 2);
    return v;
};
const show = argv.includes('--show') ? (argv.splice(argv.indexOf('--show'), 1), true) : false;
const filter = opt('--filter');
const reportPath = opt('--json');
const faustRsDir = argv[0] ?? process.env.FAUST_RS;
if (!faustRsDir) {
    console.error('usage: node tools/snapshots.mjs FAUST_RS_DIR [--filter SUBSTRING] [--json REPORT] [--show] (or FAUST_RS=DIR)');
    process.exit(2);
}
const faustRs = path.resolve(faustRsDir);
const crate = path.join(faustRs, 'crates/cranelift-ffi');
const expectedDir = path.join(crate, 'tests/output/expected');

const command = fileURLToPath(new URL('../bin/faustprobe.js', import.meta.url));

const TMP = '<TMP>';
const CRATE = '<CRATE>';
const TEXT_LIMIT = 40 * 1024;

function fnv1a64(bytes) {
    let h = 0xcbf29ce484222325n;
    for (const b of bytes) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
    return h;
}
const fingerprint = (bytes) =>
    `bytes=${bytes.length} lines=${bytes.filter((b) => b === 10).length} fnv1a64=${fnv1a64(bytes).toString(16).padStart(16, '0')}`;

function maskTime(text) {
    const numbers = (line) => {
        let out = '';
        let inNumber = false;
        for (const ch of line) {
            const numeric = /[0-9]/.test(ch) || (inNumber && '.eE-+'.includes(ch)) || (ch === '-' && !inNumber);
            if (numeric) {
                if (!inNumber) out += 'N';
                inNumber = true;
            } else {
                inNumber = false;
                out += ch;
            }
        }
        const words = out.split(' ');
        for (let i = 1; i < words.length; i++) {
            const m = /^[A-Za-z]*/.exec(words[i])[0];
            if (['s', 'ms', 'us', 'ns'].includes(m) && words[i - 1].endsWith('N')) words[i] = 'T' + words[i].slice(m.length);
        }
        return words.join(' ');
    };
    const out = [];
    let depth = 0;
    for (const line of text.split('\n')) {
        const opens = (line.match(/\{/g) || []).length;
        const closes = (line.match(/\}/g) || []).length;
        if (depth === 0 && line.includes('"timing"') && opens > closes) {
            depth = opens - closes;
            out.push(numbers(line));
        } else if (depth > 0) {
            depth = Math.max(depth + opens - closes, 0);
            out.push(numbers(line));
        } else if (line.startsWith('# time:')) out.push(numbers(line));
        else out.push(line);
    }
    return out.join('\n');
}

function stream(label, text, timed, tmp) {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > TEXT_LIMIT) return `--- ${label} (fingerprint)\n${fingerprint(bytes)}\n`;
    let t = text.split(tmp).join(TMP).split(crate).join(CRATE);
    if (timed) t = maskTime(t);
    return `--- ${label}\n${withoutProvenance(t)}\n`;
}

/**
 * A text without the `provenance` object of its JSON documents, which names
 * the implementation that wrote them and so differs by design.
 */
function withoutProvenance(text) {
    return text.replace(/^ *"provenance": \{\n(?:.*\n)*? *\},?\n/gm, '');
}

function withoutFingerprints(rec) {
    const out = [];
    let skipping = false;
    for (const line of rec.split('\n')) {
        if (line.startsWith('--- ')) skipping = line.endsWith('(fingerprint)') || line.startsWith('--- file ');
        if (!skipping) out.push(line);
    }
    return out.join('\n');
}

const NUMBER = /^-?\d+(\.\d+)?([eE][-+]?\d+)?/;
function tokens(text) {
    const out = [];
    let start = 0;
    for (let i = 0; i < text.length; ) {
        const afterWord = i > 0 && /[A-Za-z0-9_]/.test(text[i - 1]);
        const m = afterWord ? null : NUMBER.exec(text.slice(i, i + 40));
        if (m) {
            if (start < i) out.push([false, text.slice(start, i)]);
            out.push([true, m[0]]);
            i += m[0].length;
            start = i;
        } else i++;
    }
    if (start < text.length) out.push([false, text.slice(start)]);
    return out;
}

/** null when equal within the tolerance, else the first difference; also the largest relative gap. */
function lastDigits(expected, actual, rel = 1e-9, abs = 1e-12) {
    const want = tokens(withoutFingerprints(expected));
    const got = tokens(withoutFingerprints(actual));
    let worst = 0;
    for (let k = 0; k < Math.min(want.length, got.length); k++) {
        const [a, b] = [want[k], got[k]];
        if (a[1] === b[1]) continue;
        let close = false;
        if (a[0] && b[0]) {
            const [x, y] = [Number(a[1]), Number(b[1])];
            const gap = Math.abs(x - y);
            const scale = Math.max(Math.abs(x), Math.abs(y));
            close = gap <= abs || gap <= rel * scale;
            if (scale > 0) worst = Math.max(worst, gap / scale);
            if (!close && Number.isFinite(gap)) {
                return { diff: `\`${b[1]}\` where \`${a[1]}\` was recorded, line ${lineOf(want, k)}`, numeric: true, gap: gap / (scale || 1), worst };
            }
        }
        if (!close) return { diff: `\`${b[1].slice(0, 160)}\` where \`${a[1].slice(0, 160)}\` was recorded, line ${lineOf(want, k)}`, numeric: false, worst };
    }
    if (want.length !== got.length) return { diff: 'one recording is longer than the other', numeric: false, worst };
    return { diff: null, worst };
}
const lineOf = (toks, k) => toks.slice(0, k).map((t) => t[1]).join('').split('\n').length;

const compiler = await createNodeCompiler();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'faustprobe-snap-'));
const files = fs.readdirSync(expectedDir).filter((f) => f.endsWith('.txt') && (!filter || f.includes(filter))).sort();
process.chdir(crate);
const results = [];
for (const file of files) {
    const recorded = withoutProvenance(fs.readFileSync(path.join(expectedDir, file), 'utf8'));
    const first = recorded.split('\n')[0];
    // the recording joins the arguments with spaces: a run of k > 1 spaces
    // stood around an argument of k - 2 spaces (`--eval ' '`)
    const given = first
        .replace(/^\$ faustprobe ?/, '')
        .split(/( {2,})/)
        .flatMap((piece) => (/^ {2,}$/.test(piece) ? [' '.repeat(piece.length - 2)] : piece.split(' ').filter((a) => a.length)));
    const args = given.map((a) => a.split(TMP).join(tmp));
    const out = [];
    const err = [];
    const io = { ...nodeIO(), stdout: (l) => out.push(l + '\n'), stderr: (l) => err.push(l + '\n') };
    let status;
    try {
        if (given.includes('--timeout')) {
            // the command itself, the only one that can stop a compilation
            const run = spawnSync(process.execPath, [command, ...args], { encoding: 'utf8' });
            status = run.status;
            out.push(run.stdout);
            err.push(run.stderr);
        } else status = await runCli(args, compiler, io);
    } catch (e) {
        status = 'crash';
        err.push(`CRASH ${e.stack}\n`);
    }
    const timed = given.includes('--time');
    let rec = `$ faustprobe ${given.join(' ')}\nexit=${status}\n`;
    rec += stream('stdout', out.join(''), timed, tmp);
    rec += stream('stderr', err.join(''), timed, tmp);
    for (let i = 0; i < args.length; i++) {
        if (given[i].startsWith(TMP) && fs.existsSync(args[i]) && fs.statSync(args[i]).isFile()) {
            rec += `--- file ${given[i]}\n${fingerprint(fs.readFileSync(args[i]))}\n`;
            fs.rmSync(args[i]);
        }
    }
    const exitRecorded = /^exit=(\S+)/m.exec(recorded)[1];
    let verdict;
    let detail = null;
    let worst = 0;
    if (rec === recorded) verdict = 'identical';
    else {
        const r = lastDigits(recorded, rec);
        worst = r.worst;
        if (String(status) !== exitRecorded) {
            verdict = 'exit';
            detail = `exit ${status} where ${exitRecorded} was recorded; ${r.diff ?? ''}`;
        } else if (r.diff === null) verdict = 'last-digits';
        else {
            verdict = r.numeric ? 'numbers' : 'text';
            detail = r.diff;
        }
    }
    results.push({ case: file.replace(/\.txt$/, ''), verdict, detail, worst, args: given.join(' ') });
    if (show && verdict !== 'identical' && verdict !== 'last-digits') {
        fs.writeFileSync(path.join(tmp, file + '.got'), rec);
        console.log(`--- ${file}: ${verdict}: ${detail}\n    diff ${path.join(expectedDir, file)} ${path.join(tmp, file + '.got')}`);
    }
}
const count = (v) => results.filter((r) => r.verdict === v).length;
const summary = { total: results.length };
for (const v of ['identical', 'last-digits', 'numbers', 'text', 'exit']) summary[v] = count(v);
console.log(JSON.stringify(summary));
for (const r of results) if (!['identical', 'last-digits'].includes(r.verdict)) console.log(`${r.verdict.padEnd(8)} ${r.case}: ${r.detail}`);
if (reportPath) fs.writeFileSync(path.resolve(process.env.INIT_CWD ?? '/', reportPath), JSON.stringify({ summary, results }, null, 2));
if (!show) fs.rmSync(tmp, { recursive: true, force: true });
