// This port against faust-rs's faustprobe on the same commands: the same
// text, the same exit status, and numbers within a tolerance that says why
// they may differ. Skipped when faust-rs's probe is not installed.
//
// Why numbers differ at all: the WebAssembly module imports its math
// functions (sin, cos, pow, exp...) from JavaScript's `Math`, which may round
// the last bit differently from the C library faust-rs calls; libfaust and
// faust-rs's front end may order a few floating-point operations differently.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RUST, ts, rust, close } from './helpers.mjs';

const d = (f) => `test/dsp/${f}`;
process.chdir(new URL('..', import.meta.url).pathname);

/** [name, args, tolerance]: rel and abs gaps accepted on every number. */
const CASES = [
    ['osc dump, double', ['--double', '-n', '64', d('osc.dsp')], { rel: 1e-12, abs: 1e-14 }],
    ['osc dump, single', ['-n', '64', d('osc.dsp')], { rel: 1e-6, abs: 1e-7 }],
    ['osc --at and --every', ['--double', '-n', '200', '--every', '20', '--at', '100', 'freq=880', d('osc.dsp')], { rel: 1e-12, abs: 1e-14 }],
    ['osc --sweep --reduce f0', ['--double', '-n', '8192', '--skip', '1024', '--sweep', 'freq=110,440,1760', '--reduce', 'f0', d('osc.dsp')], { rel: 1e-9 }],
    ['osc --reduce sfdr', ['--double', '-n', '8192', '--quiet', '--reduce', 'sfdr', d('osc.dsp')], { rel: 1e-6 }],
    ['osc --points', ['--double', '-n', '2048', '--points', d('points.csv'), d('osc.dsp')], { rel: 1e-9 }],
    ['osc --format json', ['--double', '-n', '512', '--format', 'json', '--set', 'gain=0.25', d('osc.dsp')], { rel: 1e-9 }],
    ['filt --list-params, single', ['--list-params', d('filt.dsp')], { rel: 0 }],
    ['filt --freqresp', ['--double', '-n', '4096', '--freqresp', '24:20:10000', d('filt.dsp')], { rel: 1e-9, abs: 1e-9 }],
    ['filt --freqresp --sweep', ['--double', '-n', '4096', '--freqresp', '8:100:8000', '--sweep', 'cutoff=500,2000', '--sweep', 'q=0.707,4', d('filt.dsp')], { rel: 1e-9, abs: 1e-9 }],
    ['filt --bargraphs', ['--double', '-n', '256', '--every', '32', '--in', 'white:3', '--bargraphs', d('filt.dsp')], { rel: 1e-12, abs: 1e-14 }],
    ['filt --check block,reset', ['--double', '-n', '2048', '--quiet', '--in', 'white', '--check', 'block', '--check', 'reset', d('filt.dsp')], { rel: 1e-9 }],
    ['filt --protocol impulse-test', ['--protocol', 'impulse-test', '-n', '256', d('filt.dsp')], { rel: 0, abs: 1e-6 }],
    ['decay --describe', ['--double', '-n', '44100', '--quiet', '--describe', 'loudness,attack,decay,decay:20,centroid,width', d('decay.dsp')], { rel: 1e-9 }],
    ['adsr (stdfaust) --describe', ['--double', '-n', '44100', '--quiet', '--in', 'zero', '--at', '441', 'gate=1', '--at', '22050', 'gate=0', '--describe', 'attack,sustain:0.2..0.4,decay', d('adsr.dsp')], { rel: 1e-6 }],
    ['tone LUFS, EBU R 128', ['--double', '--sr', '48000', '-n', '480000', '--quiet', '--set', 'level=-20', '--describe', 'lufs,lufs-momentary,lufs-short,lra,sample-peak,true-peak', d('tone.dsp')], { rel: 1e-9 }],
    ['roughness and sharpness', ['--double', '-n', '17640', '--in', 'zero', '--sweep', 'fm=4,30,70,150,500', '--describe', 'roughness,roughness:0.1..0.35,sharpness', d('am.dsp')], { rel: 1e-9 }],
    ['roughness and sharpness, 48 kHz, pure sines', ['--double', '--sr', '48000', '-n', '9600', '--in', 'zero', '--set', 'depth=0', '--sweep', 'fc=100,1000,6000', '--sweep', 'level=-34,-14', '--describe', 'roughness,sharpness', d('am.dsp')], { rel: 1e-9, abs: 1e-12 }],
    ['roughness and sharpness of noise, 96 kHz', ['--double', '--sr', '96000', '-n', '38400', '--quiet', '--in', 'white:3', '--set', 'cutoff=5000', '--describe', 'roughness,sharpness', d('filt.dsp')], { rel: 1e-9 }],
    ['--describe-spl, JSON', ['--double', '-n', '8820', '--in', 'zero', '--format', 'json', '--describe', 'roughness,sharpness', '--describe-spl', '114', d('am.dsp')], { rel: 1e-9, abs: 1e-12 }],
    ['roughness and sharpness of silence', ['--double', '-n', '8820', '--quiet', '--in', 'zero', '--describe', 'roughness,sharpness', d('thru.dsp')], { rel: 0 }],
    ['a stretch shorter than a frame', ['--double', '-n', '8819', '--describe', 'roughness', d('am.dsp')], { rel: 0 }],
    ['--describe-spl without roughness or sharpness', ['--describe', 'loudness', '--describe-spl', '80', d('am.dsp')], { rel: 0 }],
    ['tone LUFS sweep', ['--double', '--sr', '48000', '-n', '96000', '--sweep', 'level=-30,-20,-10', '--describe', 'lufs,true-peak', d('tone.dsp')], { rel: 1e-9 }],
    ['synth --nvoices --list-params', ['--nvoices', '4', '--list-params', d('synth.dsp')], { rel: 0 }],
    ['synth --nvoices notes and chord', ['--double', '--nvoices', '4', '-n', '13230', '--quiet', '--note', '60@0..4410', '--chord', '64,67:100@2205..8820', d('synth.dsp')], { rel: 1e-9 }],
    ['synth --nvoices steals the oldest note', ['--double', '--nvoices', '2', '-n', '30000', '--quiet', '--note', '50@0..2000', '--note', '52@6001..7000', '--chord', '60,64,67:100@12003..25000', d('synth.dsp')], { rel: 1e-9 }],
    ['synth --nvoices odd block, notes off the grid', ['--double', '--nvoices', '2', '--block', '37', '-n', '9000', '--quiet', '--chord', '60,64,67:90@100..5000', '--at', '3001', 'wet=0.2', d('synth.dsp')], { rel: 1e-9 }],
    ['thru --nvoices --in, a voice with an input stolen', ['--double', '--nvoices', '1', '-n', '6000', '--quiet', '--in', 'sine:440', '--note', '60@0..5000', '--note', '64@1000..5000', d('thru.dsp')], { rel: 1e-9 }],
    ['synth --nvoices short last block', ['--double', '--nvoices', '3', '-n', '1001', '--quiet', '--chord', '60,64,67:90@10..700', d('synth.dsp')], { rel: 1e-9 }],
    ['synth --nvoices --sweep', ['--double', '--nvoices', '2', '-n', '4000', '--note', '69@0..2000', '--sweep', 'gain=0.25,0.5', '--sweep', 'wet=0.5,1', '--reduce', 'rms', d('synth.dsp')], { rel: 1e-9 }],
    ['synth --nvoices --format json', ['--double', '--nvoices', '3', '-n', '3000', '--note', '57:64@0..1500', '--format', 'json', '--describe', 'attack', d('synth.dsp')], { rel: 1e-9 }],
    ['meter long render, writes across chunks', ['--double', '-n', '200000', '--in', 'white', '--at', '65536', 'gain=0.9', '--at', '70001', 'gain=0.2', d('meter.dsp')], { rel: 0 }],
    ['meter block larger than the module memory', ['--double', '-n', '300000', '--block', '100000', '--in', 'white', '--at', '150000', 'gain=0.9', d('meter.dsp')], { rel: 0 }],
    ['meter --bargraphs, a write inside a block', ['--double', '-n', '140', '--in', 'sine:1000', '--format', 'csv', '--bargraphs', '--at', '100', 'gain=1', d('meter.dsp')], { rel: 1e-12, grid: true }],
    ['meter, a render that ends inside its last block', ['--double', '-n', '100', '--in', 'sine:1000', d('meter.dsp')], { rel: 1e-12, grid: true }],
    ['soundfile in -double', ['--double', '-n', '300', '--quiet', d('sound.dsp')], { rel: 0 }],
    ['small.lib --eval', ['--double', '-n', '8', '--eval', 'onepole(0.5)', '--eval', 'pair', d('small.lib')], { rel: 1e-12 }],
    ['unknown control', ['--double', '--set', 'nope=1', d('osc.dsp')], { rel: 0 }],
    ['value out of range', ['--double', '--set', 'gain=7', d('osc.dsp')], { rel: 0 }],
    ['clamped value', ['--double', '-n', '16', '--quiet', '--clamp', '--set', 'gain=7', d('osc.dsp')], { rel: 1e-12 }],
    ['non-finite refusal', ['--double', '-n', '64', '--quiet', '--in', 'dc', '--set', 't60=10', '--fail-above', '20', d('decay.dsp')], { rel: 1e-12 }],
    ['freqresp refuses a non-linear program', ['--double', '-n', '1024', '--freqresp', '8', d('synth.dsp')], { rel: 0 }],
    ['--non-finite report, plain render', ['--double', '--quiet', '-n', '64', '--in', 'dc', '--at', '5', 'h=0.5', '--at', '10', 'g=1', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, finite render', ['--double', '--quiet', '-n', '8', '--in', 'dc', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, sweep', ['--double', '-n', '64', '--in', 'dc', '--sweep', 'g=0,1,0.25', '--reduce', 'peak', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, --points', ['--double', '-n', '64', '--in', 'dc', '--points', d('nan_points.csv'), '--at', '20', 'h=2', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, JSON', ['--double', '-n', '64', '--in', 'dc', '--sweep', 'g=0,1', '--at', '10', 'h=0.2', '--format', 'json', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, a runaway first', ['--double', '--quiet', '-n', '16', '--in', 'dc', '--set', 'g=1', '--fail-above', '0.1', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report refuses --nvoices', ['--nvoices', '2', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--non-finite report refuses --check', ['--check', 'reset', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--non-finite report refuses --format ir', ['--format', 'ir', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--non-finite report refuses --freqresp', ['--freqresp', '8', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--protocol impulse-test refuses --non-finite', ['--protocol', 'impulse-test', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--list-params --format json', ['--list-params', '--format', 'json', d('filt.dsp')], { rel: 0, report: true }],
    ['--list-params --format json, nan_sqrt', ['--list-params', '--format', 'json', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--nvoices --list-params --format json', ['--nvoices', '4', '--list-params', '--format', 'json', d('synth.dsp')], { rel: 0, report: true }],
    ['-v --format json', ['-v', '--format', 'json'], { rel: 0, report: true }],
    ['--format=json --version', ['--format=json', '--version'], { rel: 0, report: true }],
    ['--repeat 0', ['--time', '--repeat', '0', d('osc.dsp')], { rel: 0, report: true }],
    ['--repeat refuses --sweep', ['--time', '--repeat', '3', '--sweep', 'gain=0.1,0.2', d('osc.dsp')], { rel: 0, report: true }],
    ['--repeat refuses --nvoices', ['--time', '--repeat', '3', '--nvoices', '2', d('synth.dsp')], { rel: 0, report: true }],
    // step 4 of the audit: --check reinit, --tolerance-db, --segment
    ['--check reinit', ['--double', '--quiet', '-n', '512', '--sr', '48000', '--check', 'reinit=44100,192000', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true }],
    ['--check reinit, single', ['--quiet', '-n', '512', '--sr', '48000', '--at', '200', 'freq=880', '--check', 'reinit=96000', d('osc.dsp')], { rel: 1e-6, abs: 1e-7, step4: true }],
    ['--check reinit, JSON', ['--double', '-n', '64', '--format', 'json', '--check', 'reinit=48000', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true }],
    ['--check reinit=0', ['--check', 'reinit=0', d('osc.dsp')], { rel: 0, step4: true }],
    ['--check reinit=x', ['--check', 'reinit=44100,x', d('osc.dsp')], { rel: 0, step4: true }],
    ['--check unknown', ['--check', 'nothing', d('osc.dsp')], { rel: 0, step4: true }],
    ['--tolerance-db within', ['--double', '--quiet', '-n', '64', '--compare', d('osc.dsp'), '--set-b', 'gain=0.5005', '--tolerance-db', '-60', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true }],
    ['--tolerance-db beyond', ['--double', '--quiet', '-n', '64', '--compare', d('osc.dsp'), '--set-b', 'gain=0.5006', '--tolerance-db=-60', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true }],
    ['--tolerance-db JSON', ['--double', '-n', '64', '--format', 'json', '--compare', d('osc.dsp'), '--set-b', 'gain=0.5006', '--tolerance-db', '-60', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true }],
    ['--tolerance-db identical', ['--double', '--quiet', '-n', '64', '--compare', d('osc.dsp'), '--tolerance-db', '-120', '--format', 'json', d('osc.dsp')], { rel: 0, step4: true }],
    ['--tolerance-db with --rel-tolerance', ['--compare', d('osc.dsp'), '--tolerance-db', '-60', '--rel-tolerance', '1e-3', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment', ['--double', '--quiet', '-n', '1000', '--sr', '1000', '--in', 'dc', '--segment', '0.3', d('meter.dsp')], { rel: 1e-12, abs: 1e-14, step4: true }],
    ['--segment --skip, JSON', ['--double', '-n', '100', '--skip', '30', '--sr', '1000', '--format', 'json', '--segment', '0.032', d('osc.dsp')], { rel: 1e-9, abs: 1e-14, step4: true }],
    ['--segment non-finite', ['--double', '--quiet', '-n', '64', '--sr', '1000', '--in', 'dc', '--at', '40', 'g=1', '--non-finite', 'report', '--segment', '0.016', d('nan_sqrt.dsp')], { rel: 1e-12, step4: true }],
    ['--segment non-finite, JSON', ['--double', '-n', '64', '--sr', '1000', '--in', 'dc', '--at', '40', 'g=1', '--non-finite', 'report', '--format', 'json', '--segment', '0.016', d('nan_sqrt.dsp')], { rel: 1e-12, step4: true }],
    ['--segment 0', ['--segment', '0', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment shorter than a frame', ['--sr', '1000', '--segment', '0.0001', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment refuses --sweep', ['--segment', '1', '--sweep', 'gain=0.1,0.2', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment refuses --format ir', ['--segment', '1', '--format', 'ir', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment refuses --nvoices', ['--segment', '1', '--nvoices', '2', d('synth.dsp')], { rel: 0, step4: true }],
    ['--protocol impulse-test refuses --segment', ['--protocol', 'impulse-test', '--segment', '1', d('osc.dsp')], { rel: 0, step4: true }],
];

/** Whether faust-rs's probe knows the BS.1770 descriptors (from 0.9.8's later builds). */
const KNOWS_LUFS = RUST !== null && !/unknown descriptor/.test(rust(['-n', '1', '--describe', 'lufs', d('osc.dsp')]).stderr);

/** Whether faust-rs's probe knows roughness, sharpness and --describe-spl (after 0.10.0). */
const KNOWS_ROUGHNESS = RUST !== null && !/unknown descriptor/.test(rust(['-n', '1', '--describe', 'roughness', d('osc.dsp')]).stderr);

/**
 * Whether faust-rs's probe renders polyphony as faustwasm does (global
 * allocation date, fade-in, block grid kept): the same faust-rs commit
 * started refusing a stop level above 0.01.
 */
const POLY_AS_FAUSTWASM =
    RUST !== null &&
    /voice stop level must be/.test(rust(['--nvoices', '1', '--voice-stop-level', '0.5', '-n', '1', d('synth.dsp')]).stderr);

/**
 * Whether faust-rs's probe keeps the grid of blocks in a mono render too, a
 * write cutting the block it falls in (faustwasm's FaustOfflineProcessor):
 * 4 frames in blocks of 4 with a write at frame 1 are one block, not two.
 */
const MONO_GRID = RUST !== null && /in 1 block\b/.test(rust(['-n', '4', '--block', '4', '--at', '1', 'gain=1', '--quiet', '--time', d('meter.dsp')]).stdout);

/** Whether faust-rs's probe has the short batch of the audit: --non-finite, --repeat, JSON lists and provenance. */
const KNOWS_REPORT = RUST !== null && rust(['--non-finite', 'report', '-n', '1', '--quiet', d('osc.dsp')]).status === 0;

/** Whether faust-rs's probe has step 4 of the audit: --check reinit, --tolerance-db, --segment. */
const KNOWS_STEP4 = RUST !== null && rust(['-n', '1', '--quiet', '--segment', '1', d('osc.dsp')]).status === 0;

function skipOf(args, tolerance) {
    if (!RUST) return 'faust-rs faustprobe is not installed';
    if (!KNOWS_STEP4 && tolerance.step4) {
        return `${RUST} predates --check reinit, --tolerance-db and --segment: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_REPORT && tolerance.report) {
        return `${RUST} predates --non-finite, --repeat and the provenance: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!POLY_AS_FAUSTWASM && args.includes('--nvoices') && !args.includes('--list-params')) {
        return `${RUST} predates faust-rs's faustwasm polyphony: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!MONO_GRID && tolerance.grid) {
        return `${RUST} predates faust-rs's grid of blocks in a mono render: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_LUFS && args.some((a) => /lufs|lra|true-peak|sample-peak/.test(a))) {
        return `${RUST} predates the BS.1770 descriptors: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_ROUGHNESS && args.some((a) => /roughness|sharpness|--describe-spl/.test(a))) {
        return `${RUST} predates roughness and sharpness: set FAUSTPROBE_RUST to a newer build`;
    }
    return false;
}

for (const [name, args, tolerance] of CASES) {
    test(name, { skip: skipOf(args, tolerance) }, async () => {
        const want = rust(args);
        const got = await ts(args);
        assert.equal(got.status, want.status, `exit status\n--- faust-rs stderr\n${want.stderr}\n--- port stderr\n${got.stderr}`);
        for (const stream of ['stdout', 'stderr']) {
            const c = close(want[stream], got[stream], tolerance);
            assert.ok(c.same, `${stream}: ${c.first}`);
        }
    });
}

test('a file written by --out is read back by faust-rs --ref', { skip: RUST ? false : 'faust-rs faustprobe is not installed' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faustprobe-'));
    try {
        for (const ext of ['npy', 'wav', 'f64']) {
            const file = path.join(dir, `osc.${ext}`);
            const written = await ts(['--double', '-n', '1024', '--out', file, d('osc.dsp')]);
            assert.equal(written.status, 0, written.stderr);
            const checked = rust(['--double', '-n', '1024', '--quiet', '--ref', file, '--tolerance', '1e-12', d('osc.dsp')]);
            assert.equal(checked.status, 0, `${ext}: ${checked.stderr}`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
