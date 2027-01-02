// The options of the audit's short batch that faust-rs's probe cannot be
// compared with byte for byte: the durations of --repeat, and the provenance,
// which names this implementation; and measure(), against the command. Run
// in-process, no faust-rs needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { ts } from './helpers.mjs';
import { createNodeCompiler, measure } from '../dist/node/index.js';

const d = (f) => `test/dsp/${f}`;
process.chdir(new URL('..', import.meta.url).pathname);

const PROVENANCE_KEYS = ['commit', 'engine', 'implementation', 'libfaust', 'modified', 'version'];

function checkProvenance(p) {
    assert.deepEqual(Object.keys(p).sort(), PROVENANCE_KEYS);
    assert.equal(p.implementation, 'typescript');
    assert.equal(p.engine, 'wasm');
    assert.match(p.version, /^\d+\.\d+\.\d+$/);
    assert.match(p.libfaust, /^\d+\.\d+\.\d+/);
    assert.ok(p.commit === null || /^[0-9a-f]{40}$/.test(p.commit), p.commit);
    assert.ok(p.commit === null ? p.modified === null : typeof p.modified === 'boolean');
}

test('-v --format json prints the provenance alone', async () => {
    for (const args of [['-v', '--format', 'json'], ['--format=json', '--version']]) {
        const r = await ts(args);
        assert.equal(r.status, 0, r.stderr);
        const doc = JSON.parse(r.stdout);
        assert.deepEqual(Object.keys(doc).sort(), ['provenance', 'schema_version']);
        assert.equal(doc.schema_version, 1);
        checkProvenance(doc.provenance);
    }
    const plain = await ts(['-v']);
    assert.match(plain.stdout, /^faustprobe \S+ \(TypeScript/);
});

test('every JSON document carries the provenance', async () => {
    for (const args of [
        ['-n', '16', '--format', 'json', d('osc.dsp')],
        ['--list-params', '--format', 'json', d('osc.dsp')],
        ['-n', '1024', '--freqresp', '4', '--format', 'json', d('filt.dsp')],
        ['--nvoices', '2', '-n', '256', '--note', '60@0..100', '--format', 'json', d('synth.dsp')],
    ]) {
        const r = await ts(args);
        assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
        checkProvenance(JSON.parse(r.stdout).provenance);
    }
});

test('--time --repeat reports the fastest of N passes and their spread', async () => {
    const text = await ts(['--double', '--quiet', '--time', '--repeat', '4', '-n', '4096', d('filt.dsp')]);
    assert.equal(text.status, 0, text.stderr);
    const lines = text.stdout.trimEnd().split('\n');
    assert.match(lines.at(-1), /^# time: 4 passes: compute min \S+ \S+, median \S+ \S+, max \S+ \S+, spread [\d.]+%$/);
    assert.match(lines.at(-2), /^# time: worst block: /);
    // the samples are those of a render without --repeat
    const once = await ts(['--double', '--quiet', '-n', '4096', d('filt.dsp')]);
    assert.equal(lines.filter((l) => l.startsWith('# out')).join('\n'), once.stdout.split('\n').filter((l) => l.startsWith('# out')).join('\n'));

    const json = await ts(['--double', '--format', 'json', '--time', '--repeat', '3', '-n', '4096', d('filt.dsp')]);
    assert.equal(json.status, 0, json.stderr);
    const timing = JSON.parse(json.stdout).runs[0].timing;
    const p = timing.passes;
    assert.deepEqual(Object.keys(p).sort(), ['count', 'max_s', 'median_s', 'min_s', 'spread']);
    assert.equal(p.count, 3);
    assert.ok(p.min_s <= p.median_s && p.median_s <= p.max_s);
    assert.equal(timing.compute_s, p.min_s, 'the time reported is the fastest pass');
    assert.ok(Math.abs(p.spread - (p.max_s - p.min_s) / p.min_s) < 1e-12);
});

test('--repeat and --non-finite are refused where they do not apply', async () => {
    const cases = [
        [['--repeat', '3', d('osc.dsp')], 2, /required arguments were not provided:\n  --time/],
        [['--time', '--repeat', '0', d('osc.dsp')], 1, /--repeat takes a number of passes, at least 1/],
        [['--time', '--repeat', '2', '--points', d('points.csv'), d('osc.dsp')], 1, /--repeat cannot be combined with --points: it times the passes of one render/],
        [['--time', '--repeat', '2', '-n', '1024', '--freqresp', '4', d('filt.dsp')], 1, /--repeat cannot be combined with --freqresp/],
        [['--non-finite', 'report', '--compare', d('osc.dsp'), d('osc.dsp')], 1, /--non-finite report cannot be combined with --compare: it reports a plain render, a sweep or --points/],
        [['--non-finite', 'report', '--svg', 'out', d('osc.dsp')], 1, /--non-finite cannot be combined with --svg/],
        [['--protocol', 'impulse-test', '--time', '--repeat', '2', d('osc.dsp')], 1, /remove .*--repeat$/m],
    ];
    for (const [args, status, message] of cases) {
        const r = await ts(args);
        assert.equal(r.status, status, `${args.join(' ')}: ${r.stderr}`);
        assert.match(r.stderr, message, args.join(' '));
    }
});

test('the descriptors of bands, clicks, noise and modulations are refused where they do not apply', async () => {
    const cases = [
        [['band:1100'], '`1100` is not a third-octave band in `band:1100`; they are 20, 25, 31.5, 40, '],
        [['noise-band'], '`noise-band` needs the band it reads, in Hz: a third octave (`noise-band:1000`), any other (`noise-band:2000-5000`), or `noise-bands` for the third octaves from 100 Hz to 10 kHz'],
        [['band:5000-2000'], '`5000-2000` is not a band LO-HI in `band:5000-2000`: it takes 0 < LO < HI, in Hz'],
        [['click-at:0.1'], 'expected A..B (seconds) in `click-at:0.1`'],
        [['bands,band:500'], '`band:500` is given twice in `bands,band:500`'],
        [['band:16000', '--sr', '32000'], '`band:16000`: the band ends at 17783 Hz, above half the sample rate (32000 Hz)'],
        [['bands', '-n', '4096'], '`band:100` covers 4096 samples; it needs 8192 at 44100 Hz'],
        [['t60', '-n', '4096'], '`t60` covers 4096 samples; it needs 4410 at 44100 Hz'],
        [['click', '-n', '4096'], '`click` compares a jump with 50 ms on each side: it needs a window of 4410 samples at 44100 Hz; it has 4096'],
        [['vibrato', '-n', '44100'], '`vibrato` compares the render with the pitch asked: give it with --describe-pitch, in Hz or as the control that asks for it'],
        [['vibrato', '-n', '22050', '--describe-pitch', '440'], '`vibrato` covers 22050 samples; the lowest pitch asked needs 23115'],
        [['tremolo', '-n', '44100', '--describe-pitch', '440'], '--describe-pitch is the pitch `pitch`, `clarity`, `noise`, `noise-band`, `vibrato` and `vibrato-rate` compare the render with; none is asked'],
        [['t60,attack', '-n', '44100', '--describe-every', '0.1'], '--describe-every follows every descriptor but attack, decay, t60, sustain, lufs, lra and true-peak; no other is asked'],
    ];
    for (const [args, message] of cases) {
        const r = await ts(['--double', '--describe', ...args, d('wobble.dsp')]);
        assert.equal(r.status, 1, `${args.join(' ')}: ${r.stderr}`);
        assert.ok(r.stderr.startsWith(`faustprobe: ${message}`), `${args.join(' ')}: ${r.stderr}`);
    }
});

test('a point does not read the rwtable the one before it wrote', async () => {
    for (const more of [[], ['--nvoices', '2', '--note', '60@0']]) {
        const args = ['--double', '--quiet', '-n', '400', '--in', 'white:1', '--reduce', 'rms', ...more];
        const swept = await ts([...args, '--points', d('table_points.csv'), d('table.dsp')]);
        assert.equal(swept.status, 0, swept.stderr);
        const rows = swept.stdout.trim().split('\n');
        assert.equal(rows.length, 3);
        assert.equal(rows[2], rows[0]);
        const alone = await ts([...args, '--sweep', 'delay=200', d('table.dsp')]);
        assert.equal(rows[1], alone.stdout.trim());
    }
    const checked = await ts(['--double', '--quiet', '-n', '400', '--in', 'white:1', '--check', 'reset', d('table.dsp')]);
    assert.equal(checked.status, 0, checked.stderr);
});

test('a control mapped to a MIDI number above 127 renders, mono and polyphonic', async () => {
    // before faustwasm 0.25.6: "Cannot read properties of undefined"
    const peak = (r) => {
        assert.equal(r.status, 0, r.stderr);
        const doc = JSON.parse(r.stdout);
        return (doc.runs?.[0] ?? doc).channels[0].peak;
    };
    const args = ['-n', '128', '--in', 'zero', '--quiet', '--format', 'json'];
    assert.equal(peak(await ts([...args, '--set', 'on=1', d('midi_high.dsp')])), 0.5);
    assert.equal(peak(await ts([...args, '--nvoices', '2', '--note', '60@0..100', d('midi_high.dsp')])), 0.5);
});

test('the points of --random are on the steps of the ranges, and those of the seed', async () => {
    const rows = async (random) => {
        const r = await ts(['--double', '-n', '1', '--in', 'dc', '--random', random, '--reduce', 'peak', d('knobs.dsp')]);
        assert.equal(r.status, 0, r.stderr);
        return r.stdout.trim().split('\n');
    };
    const five = await rows('5');
    // the rows of faust-rs's snapshot random_rows
    assert.deepEqual(five.slice(0, 5), ['gain,mute,pan,peak_out0,peak_out1', '0,1,0,0.0,0.0', '1,1,-0.5,0.0,0.0', '0.1,0,-0.5,0.15000000000000002,0.05', '0.4,0,1,0.0,0.8']);
    const many = await rows('200');
    assert.deepEqual(many.slice(0, 6), five);
    const column = (k) => [...new Set(many.slice(1).map((row) => Number(row.split(',')[k])))].sort((a, b) => a - b);
    assert.deepEqual(column(0), [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]);
    assert.deepEqual(column(1), [0, 1]);
    assert.deepEqual(column(2), [-1, -0.5, 0, 0.5, 1]);
    assert.notDeepEqual(await rows('5:1'), five);
});

test('a point of a compared sweep says what that setting says alone', async () => {
    const base = ['--double', '--format', 'json', '-n', '64', '--in', 'white:4', '--tolerance-db', '-40', '--compare', d('knobs_latch.dsp')];
    const swept = await ts([...base, '--random', '8:9', '--change-at', '30', d('knobs.dsp')]);
    const { runs } = JSON.parse(swept.stdout);
    assert.equal(runs.length, 8);
    for (const [index, run] of runs.entries()) {
        assert.deepEqual(run.change, { frame: 30, set: runs[(index + 1) % 8].set });
        const sets = Object.entries(run.set).flatMap(([p, v]) => ['--set', `${p}=${v}`]);
        const ats = Object.entries(run.change.set).flatMap(([p, v]) => ['--at', '30', `${p}=${v}`]);
        const alone = await ts([...base, ...sets, ...ats, d('knobs.dsp')]);
        assert.deepEqual(JSON.parse(alone.stdout).runs[0].compare, run.compare);
    }
    assert.equal(swept.status, runs.every((run) => run.compare.agrees) ? 0 : 1);
});

test('measure() follows the descriptors in time and compares the pitch asked, as the command', async () => {
    const compiler = await createNodeCompiler();
    const code = fs.readFileSync(d('note.dsp'), 'utf8');
    const request = {
        code,
        name: 'note',
        frames: 8820,
        input: 'zero',
        at: [[4410, 'cents', -300]],
        describe: 'pitch,attack,loudness',
        describePitch: 440,
        describeEvery: 0.05,
    };
    const { describe, describeEvery } = await measure(compiler, request);
    const command = await ts(['--double', '-n', '8820', '--in', 'zero', '--at', '4410', 'cents=-300', '--format', 'json',
        '--describe', request.describe, '--describe-pitch', '440', '--describe-every', '0.05', d('note.dsp')]);
    const run = JSON.parse(command.stdout).runs[0];
    assert.deepEqual(describe, run.describe);
    assert.deepEqual(describeEvery.at, [0, 0.05, 0.1, 0.15]);
    assert.deepEqual(Object.keys(describeEvery.descriptors), ['pitch', 'loudness']);
    for (const [name, f] of Object.entries(describeEvery.descriptors)) {
        const { values, min, min_at: minAt, max, max_at: maxAt, missing } = run.describe_every.descriptors[name];
        assert.deepEqual({ ...f, values: f.values.map((v) => (Number.isNaN(v) ? null : v)) }, { values, min, minAt, max, maxAt, missing });
    }
    // 300 cents away is no pitch near the one asked
    assert.equal(describeEvery.descriptors.pitch.missing, 2);
    await assert.rejects(measure(compiler, { ...request, describePitch: undefined }), /compares the render with the pitch asked/);
    await assert.rejects(measure(compiler, { ...request, describe: 'loudness' }), /none is asked/);
    await assert.rejects(measure(compiler, { ...request, describeEvery: 1 }), /longer than the window/);
});

test('measure() reads each output by itself, as the command', async () => {
    const compiler = await createNodeCompiler();
    const request = {
        code: fs.readFileSync(d('pair.dsp'), 'utf8'),
        name: 'pair',
        frames: 8820,
        input: 'zero',
        describe: 'loudness,centroid,width',
        describeEvery: 0.1,
        describeOutputs: 'each',
    };
    const measured = await measure(compiler, request);
    const command = await ts(['--double', '-n', '8820', '--in', 'zero', '--format', 'json', '--describe', request.describe,
        '--describe-every', '0.1', '--describe-outputs', 'each', d('pair.dsp')]);
    const run = JSON.parse(command.stdout).runs[0];
    assert.deepEqual(measured.describe, run.describe);
    assert.deepEqual(measured.describeOutputs, run.describe_outputs);
    assert.deepEqual(Object.keys(measured.describe), ['width']);
    // 1 kHz at 0.5 on the left, 3 kHz at 0.25 on the right
    assert.deepEqual(measured.describeOutputs.map((o) => Math.round(o.centroid)), [1000, 3000]);
    assert.deepEqual(Object.keys(measured.describeEvery.descriptors), ['width']);
    measured.describeEvery.outputs.forEach((output, ch) => {
        assert.deepEqual(output.loudness.values, run.describe_every.outputs[ch].loudness.values);
    });
    // the mid otherwise, without the new keys
    const { describe, describeOutputs } = await measure(compiler, { ...request, describeOutputs: undefined });
    assert.deepEqual(Object.keys(describe), ['loudness', 'centroid', 'width']);
    assert.equal(describeOutputs, undefined);
});
