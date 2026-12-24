// --timeout: what limits a compilation, and nothing else. The programs of
// `test/dsp/endless*.dsp` do not end; the command, a process with its outputs
// in pipes, stops them after a second.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCli } from '../dist/cli.js';
import { createNodeCompiler, nodeIO } from '../dist/node/index.js';
import { command, ts } from './helpers.mjs';

const d = (f) => `test/dsp/${f}`;
process.chdir(new URL('..', import.meta.url).pathname);

const report = (seconds, program) =>
    `error [FRS-COMP-0008] compilation timeout (${seconds}s limit exceeded)\n` +
    `  = note: program: \`${program}\`\n` +
    '  = help: raise `--timeout`, or set it to 0 to disable it; a recursion whose argument never becomes a constant can also run until the limit\n';

test('every program of a command is limited, in any phase', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faustprobe-timeout-'));
    const svg = path.join(dir, 'svg');
    const endless = d('endless.dsp');
    try {
        const cases = [
            [['--timeout', '1', endless], endless],
            [['-timeout', '1', d('endless_propagation.dsp')], d('endless_propagation.dsp')],
            [['--timeout=1', '--compare', endless, d('osc.dsp')], endless],
            [['--timeout', '1', '--nvoices', '1', '--effect', endless, d('thru.dsp')], endless],
            // an inline `effect` that fails to compile reads as "no effect": one that does not end must not
            [['--timeout', '1', '--nvoices', '1', d('endless_effect.dsp')], 'faustprobe-effect'],
            [['--timeout', '1', '--svg', svg, endless], endless],
        ];
        await Promise.all(
            cases.map(async ([args, program]) => {
                assert.deepEqual(await command(args), { status: 1, stdout: '', stderr: report(1, program) }, args.join(' '));
            })
        );
        assert.ok(!fs.existsSync(svg));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a run within its limit, or without one, is the run without the option', async () => {
    // rows on stdout, enough of them to fill a pipe many times
    const args = ['-n', '50000', d('osc.dsp')];
    const without = await command(args);
    assert.equal(without.status, 0, without.stderr);
    // setTimeout reads a delay of more than 2^31 - 1 ms as 1 ms
    for (const limit of ['0', '100', '100000000']) {
        assert.deepEqual(await command(['--timeout', limit, ...args]), without, limit);
    }
    // the errors too
    for (const wrong of [[d('absent.dsp')], ['--set', 'nope=1', d('osc.dsp')], ['--error-format', 'json', d('endless.dsp')]]) {
        const expected = await command(wrong);
        assert.equal(expected.status, 1);
        assert.deepEqual(await command(['--timeout', '100', ...wrong]), expected, wrong.join(' '));
    }
});

test('a render longer than the limit is not stopped', async () => {
    for (let frames = 4_000_000; ; frames *= 2) {
        const started = performance.now();
        const r = await command(['--quiet', '--timeout', '1', '-n', String(frames), d('osc.dsp')]);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /finite=yes/);
        // loading and compiling are a small part of it: past twice the limit, the render alone was longer
        if (performance.now() - started > 2000) return;
    }
});

test('each compilation has the whole limit, and only compilations have one', async () => {
    const compiler = await createNodeCompiler();
    /** The programs compiled under a limit of 7 s, one at a time and each to its end. */
    const watched = async (args) => {
        const programs = [];
        let watching = false;
        const line = () => assert.ok(!watching, 'nothing is written during a compilation');
        const io = {
            ...nodeIO(),
            stdout: line,
            stderr: line,
            writeBytes: line,
            mkdirp: () => {},
            watchCompilation(seconds, text) {
                assert.ok(!watching, 'a compilation starts after the end of the one before');
                assert.equal(seconds, 7);
                const program = /program: `(.*)`/.exec(text)[1];
                assert.equal(`${text}\n`, report(7, program));
                programs.push(program);
                watching = true;
                return () => (watching = false);
            },
        };
        await runCli(['--timeout', '7', '--quiet', '-n', '64', ...args], compiler, io);
        assert.ok(!watching);
        return programs;
    };
    const [osc, thru, synth, lib] = ['osc.dsp', 'thru.dsp', 'synth.dsp', 'small.lib'].map(d);
    assert.deepEqual(await watched([osc]), [osc]);
    assert.deepEqual(await watched(['--sweep', 'freq=110,220', osc]), [osc]);
    assert.deepEqual(await watched(['--compare', thru, osc]), [osc, thru]);
    assert.deepEqual(await watched(['--check', 'determinism', '--check', 'width', osc]), [osc, osc, osc]);
    assert.deepEqual(await watched(['--eval', 'onepole(0.5)', '--eval', 'pair', lib]), [lib, lib]);
    assert.deepEqual(await watched(['--nvoices', '1', synth]), [synth, 'faustprobe-effect']);
    // a compilation that fails ends too
    assert.deepEqual(await watched(['--process-name', 'nothing', osc]), [osc]);
});

test('--timeout is refused by a host that cannot stop a compilation, 0 is not', async () => {
    const refused = await ts(['--timeout', '1', d('osc.dsp')]);
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /^faustprobe: --timeout needs a host that can stop a compilation/);
    assert.deepEqual(await ts(['--timeout', '0', '-n', '4', d('osc.dsp')]), await ts(['-n', '4', d('osc.dsp')]));
});

test('--timeout takes whole seconds', async () => {
    for (const value of ['x', '1.5', '-1', '']) {
        const r = await ts([`--timeout=${value}`, d('osc.dsp')]);
        assert.equal(r.status, 2, value);
        assert.match(r.stderr, new RegExp(`^error: invalid value '${value}' for '--timeout <SECONDS>'`));
    }
});
