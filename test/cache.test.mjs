// --cache: a program is compiled once, and again as soon as something it is
// made of has changed. What is printed is the same with or without it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCli } from '../dist/cli.js';
import { createNodeCompiler, nodeIO } from '../dist/node/index.js';
import { command, ts } from './helpers.mjs';

const d = (f) => `test/dsp/${f}`;
process.chdir(new URL('..', import.meta.url).pathname);

/** A directory for the test, removed after it, and `run`, which checks what a command did of its cache. */
async function withCache(work) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faustprobe-cache-'));
    const cache = path.join(dir, 'made', 'cache');
    // an entry written again is another file
    const entries = () => (fs.existsSync(cache) ? fs.readdirSync(cache).map((f) => `${f} ${fs.statSync(path.join(cache, f)).ino}`) : []);
    const run = async (what, text, ...args) => {
        const before = entries();
        // a compiler of its own, as every run of the command has: it copies the import directories once
        const out = [];
        const err = [];
        const io = { ...nodeIO(), stdout: (l) => out.push(l + '\n'), stderr: (l) => err.push(l + '\n') };
        const status = await runCli(['--cache', cache, ...args], await createNodeCompiler(), io);
        const said = { status, stdout: out.join(''), stderr: err.join('') };
        assert.equal(status, 0, `${args.join(' ')}: ${said.stderr}`);
        assert.ok(said.stdout.includes(text), `${args.join(' ')}: looking for ${text} in\n${said.stdout}`);
        assert.equal(entries().join() === before.join() ? 'kept' : 'compiled', what, args.join(' '));
        return said;
    };
    try {
        await work({ dir, cache, entries, run });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('a program is compiled once for the same source, options and libraries', () =>
    withCache(async ({ dir, run }) => {
        const lib = path.join(dir, 'lib');
        const file = path.join(dir, 'prog.dsp');
        const write = (p, text) => fs.writeFileSync(p, text);
        fs.mkdirSync(lib);
        write(path.join(lib, 'level.lib'), 'g = 2;');
        write(file, 'process = *(library("level.lib").g * hslider("k", 1, 0, 4, 0.1));');
        const prog = ['-n', '1', '--in', 'dc', '-I', lib, file];
        const first = await run('compiled', '0,2.0', ...prog);
        assert.deepEqual(await run('kept', '0,2.0', ...prog), first);
        await run('kept', '0,6.0', '--set', 'k=3', ...prog);
        await run('kept', '/prog/k', '--list-params', ...prog);
        await run('kept', '3,6.0', '--sweep', 'k=1,3', '--reduce', 'peak', ...prog);
        await run('compiled', '0,2.0', '--double', ...prog);
        await run('compiled', '0,2.0', '--ftz', '1', ...prog);
        const evals = (gain) => ['--eval', 'process', '--eval', `process * ${gain}`, ...prog];
        await run('compiled', '0,2.0,4.0', ...evals(2));
        await run('kept', '0,2.0,4.0', ...evals(2));
        await run('compiled', '0,2.0,6.0', ...evals(3));

        write(path.join(lib, 'level.lib'), 'g = 3;');
        await run('compiled', '0,3.0', ...prog);
        await run('kept', '0,3.0', ...prog);
        // a library that is now found before the one it was compiled with
        const before = path.join(dir, 'before');
        fs.mkdirSync(before);
        const searched = ['-n', '1', '--in', 'dc', '-I', lib, '-I', before, file];
        await run('compiled', '0,3.0', ...searched);
        write(path.join(before, 'level.lib'), 'g = 5;');
        await run('compiled', '0,5.0', ...searched);
        await run('kept', '0,5.0', ...searched);
        fs.rmSync(path.join(before, 'level.lib'));
        await run('compiled', '0,3.0', ...searched);
        write(file, 'process = *(library("level.lib").g * 4);');
        await run('compiled', '0,12.0', ...prog);
    }));

test('the module faustwasm writes to load libfaust, of another run, changes nothing', () =>
    withCache(async ({ run }) => {
        const prog = ['-n', '4', d('osc.dsp')];
        const libfaust = path.dirname(createRequire(import.meta.url).resolve('@grame/faustwasm/libfaust-wasm/libfaust-wasm.js'));
        // one that is there, and one removed between the list of the directory and its reading
        const modules = ['there', 'gone'].map((what) => path.join(libfaust, `libfaust-wasm.test-${process.pid}-${what}.mjs`));
        await run('compiled', '0,', ...prog);
        try {
            fs.writeFileSync(modules[0], '');
            await run('kept', '0,', ...prog);
            fs.symlinkSync(modules[1] + '.none', modules[1]);
            await run('kept', '0,', ...prog);
        } finally {
            modules.forEach((file) => fs.rmSync(file, { force: true }));
        }
    }));

test('a damaged entry is compiled again', () =>
    withCache(async ({ cache, run }) => {
        const prog = ['-n', '1', '--in', 'dc', d('tone.dsp')];
        const plain = await run('compiled', '0,', ...prog);
        const damages = [
            (bytes) => ((bytes[bytes.length - 1] ^= 1), bytes),
            (bytes) => bytes.subarray(0, bytes.length - 9),
            (bytes) => bytes.subarray(0, 40),
            () => new Uint8Array(),
        ];
        for (const damage of damages) {
            const [entry] = fs.readdirSync(cache).map((f) => path.join(cache, f));
            fs.writeFileSync(entry, damage(fs.readFileSync(entry)));
            assert.deepEqual(await run('compiled', '0,', ...prog), plain);
            assert.deepEqual(await run('kept', '0,', ...prog), plain);
        }
    }));

test('every mode gives the same with a cache, an empty one and a full one', () =>
    withCache(async ({ run }) => {
        for (const args of [
            ['--quiet', '-n', '256', '--check', 'all', d('osc.dsp')],
            ['--quiet', '-n', '256', '--ftz', '1', '--compare', d('osc.dsp'), d('osc.dsp')],
            ['--quiet', '-n', '4096', '--nvoices', '2', '--note', '60:100@0..2048', d('synth.dsp')],
            ['--freqresp', '4', d('filt.dsp')],
            ['--format', 'json', '-n', '64', d('table.dsp')],
            ['--protocol', 'impulse-test', '-n', '64', d('knobs.dsp')],
        ]) {
            const plain = await ts(args);
            for (const what of ['compiled', 'kept']) {
                assert.deepEqual(await run(what, '', ...args), plain, `${what}: ${args.join(' ')}`);
            }
        }
    }));

test('the second compilation of --check determinism is a real one', async () => {
    const compiler = await createNodeCompiler();
    let compiled = 0;
    const compile = compiler.compile.bind(compiler);
    compiler.compile = (...args) => (compiled++, compile(...args));
    await withCache(async ({ cache }) => {
        const io = { ...nodeIO(), stdout: () => {}, stderr: () => {} };
        const run = async () => {
            compiled = 0;
            assert.equal(await runCli(['--cache', cache, '--quiet', '-n', '64', '--check', 'determinism', d('osc.dsp')], compiler, io), 0);
            return compiled;
        };
        assert.equal(await run(), 2);
        assert.equal(await run(), 1);
    });
});

test('a compile error is not kept, and --time and --svg refuse a cache', () =>
    withCache(async ({ dir, cache, entries }) => {
        const broken = path.join(dir, 'broken.dsp');
        fs.writeFileSync(broken, 'process = nothing_of_this_name;');
        const { stderr } = await ts([broken]);
        for (let i = 0; i < 2; i++) assert.deepEqual(await ts(['--cache', cache, broken]), { status: 1, stdout: '', stderr });
        for (const [flag, args] of [
            ['--time', ['--time']],
            ['--svg', ['--svg', path.join(dir, 'svg')]],
        ]) {
            assert.deepEqual(await ts(['--cache', cache, ...args, d('osc.dsp')]), {
                status: 1,
                stdout: '',
                stderr: `faustprobe: --cache cannot be combined with ${flag}, which needs a compilation\n`,
            });
        }
        assert.deepEqual(entries(), []);
        assert.deepEqual(await ts(['--cache', broken, d('osc.dsp')]), {
            status: 1,
            stdout: '',
            stderr: `faustprobe: --cache: \`${broken}\` is not a directory and cannot be made one\n`,
        });
    }));

test('a cache that cannot be written is said, and the result is there', { skip: process.getuid?.() === 0 }, () =>
    withCache(async ({ cache }) => {
        fs.mkdirSync(cache, { recursive: true });
        fs.chmodSync(cache, 0o500);
        const plain = await ts(['-n', '4', d('osc.dsp')]);
        const { stderr, ...rest } = await ts(['--cache', cache, '-n', '4', d('osc.dsp')]);
        assert.deepEqual(rest, { status: 0, stdout: plain.stdout });
        assert.match(stderr, /^warning: --cache: cannot write `.*\.fpcache`$/m);
        fs.chmodSync(cache, 0o700);
    }));

test('the command has a cache, with --timeout too; a host without files refuses it', () =>
    withCache(async ({ cache, entries }) => {
        const args = ['--cache', cache, '--quiet', '-n', '64', d('osc.dsp')];
        const plain = await command(args.slice(2));
        assert.deepEqual(await command(args), plain);
        const kept = entries();
        assert.equal(kept.length, 1);
        assert.deepEqual(await command(['--timeout', '60', ...args]), plain);
        assert.deepEqual(entries(), kept);
        const err = [];
        const { openCache, ...io } = nodeIO();
        assert.equal(await runCli(args, await createNodeCompiler(), { ...io, stderr: (l) => err.push(l) }), 1);
        assert.match(err.join('\n'), /^faustprobe: --cache needs a host with files/);
    }));
