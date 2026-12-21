// The pieces that need no compiler: number formats, BS.1770, parsers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { debugF32, debugF64, displayF64, jsonF64, prettyJson, f64 } from '../dist/number.js';
import * as bs1770 from '../dist/bs1770.js';
import { describe, parseDescriptors } from '../dist/describe.js';
import { parseNote, parseAt, parsePoints } from '../dist/schedule.js';
import { parseArgs } from '../dist/args.js';
import { white, parseInput, Segmenter, firstNonFinite } from '../dist/render.js';
import { decodeAudio, encodeAudio } from '../dist/audio.js';
import { fastestPass, passesSpread } from '../dist/timing.js';

test("numbers print as Rust's {:?} and {} print them", () => {
    assert.equal(debugF64(1), '1.0');
    assert.equal(debugF64(0.1), '0.1');
    assert.equal(debugF64(1e-5), '1e-5');
    assert.equal(debugF64(3.3333333333333334e-8), '3.3333333333333334e-8');
    assert.equal(debugF64(1e16), '1e16');
    assert.equal(debugF64(123456789012345.6), '123456789012345.6');
    assert.equal(debugF64(-0), '-0.0');
    assert.equal(debugF64(NaN), 'NaN');
    assert.equal(debugF64(-Infinity), '-inf');
    assert.equal(debugF32(Math.fround(0.01)), '0.01');
    assert.equal(displayF64(7), '7');
    assert.equal(displayF64(1e-9), '0.000000001');
    assert.equal(jsonF64(1), '1.0');
    assert.equal(jsonF64(1e-7), '1e-7');
    assert.equal(jsonF64(0.0001), '0.0001');
    assert.equal(prettyJson({ b: f64(2), a: [1, null] }), '{\n  "a": [\n    1,\n    null\n  ],\n  "b": 2.0\n}');
});

/** `seconds` of a sine at `hz`, amplitude `amp`, at `sr`. */
function sine(hz, amp, seconds, sr) {
    const n = Math.round(seconds * sr);
    return Float64Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / sr));
}

test('BS.1770: a 997 Hz sine at 0 dBFS reads -3.01 LUFS on one channel', () => {
    for (const sr of [44100, 48000, 96000]) {
        const [lufs, peak] = describe([sine(997, 1, 5, sr)], sr, parseDescriptors('lufs,sample-peak'));
        assert.ok(Math.abs(lufs - -3.01) < 0.03, `${sr} Hz: ${lufs}`);
        assert.ok(Math.abs(peak - 0) < 0.01, `${sr} Hz: ${peak}`);
    }
});

test('BS.1770: -20 dBFS stereo reads -20 LUFS, and the gate drops the silence', () => {
    const sr = 48000;
    const amp = Math.pow(10, -20 / 20);
    const left = sine(1000, amp, 10, sr);
    const lufs = describe([left, left], sr, parseDescriptors('lufs'))[0];
    assert.ok(Math.abs(lufs - -20) < 0.05, `${lufs}`);
    // 10 s of tone then 10 s of silence: the absolute gate drops the silent
    // blocks, only the few that straddle the end lower the level
    const gated = new Float64Array(2 * left.length);
    gated.set(left);
    const withSilence = describe([gated, gated], sr, parseDescriptors('lufs'))[0];
    assert.ok(Math.abs(withSilence - lufs) < 0.1, `${withSilence} vs ${lufs}`);
});

test('EBU R 128: a steady tone has no loudness range, two levels have theirs', () => {
    const sr = 48000;
    const a = sine(1000, Math.pow(10, -20 / 20), 20, sr);
    assert.ok(Math.abs(describe([a, a], sr, parseDescriptors('lra'))[0]) < 0.1);
    const b = sine(1000, Math.pow(10, -30 / 20), 20, sr);
    const both = new Float64Array(a.length + b.length);
    both.set(a);
    both.set(b, a.length);
    const lra = describe([both, both], sr, parseDescriptors('lra'))[0];
    assert.ok(Math.abs(lra - 10) < 0.5, `${lra}`);
});

test('true peak exceeds the sample peak of a sine sampled off its crest', () => {
    const sr = 48000;
    // sr / 4 shifted by 45 degrees: every sample at 0.707 of the crest
    const n = sr;
    const x = Float64Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * i) / 4 + Math.PI / 4));
    const [sample, truePeak] = describe([x], sr, parseDescriptors('sample-peak,true-peak'));
    assert.ok(Math.abs(sample - -3.01) < 0.01, `${sample}`);
    assert.ok(truePeak > -0.6 && truePeak < 0.2, `${truePeak}`);
});

test('white noise is SplitMix64 of (seed, channel, frame), as in faust-rs', () => {
    const a = white(7n, 0, 0);
    assert.equal(a, white(7n, 0, 0));
    assert.notEqual(a, white(7n, 1, 0));
    assert.ok(a >= -1 && a < 1);
});

test('the parsers say what faust-rs says', () => {
    assert.deepEqual(parseAt('12', 'gain=0.5')[0], 12);
    assert.throws(() => parseNote('60@x'), /x/);
    assert.equal(parseNote('60:100@0..100').length, 2);
    assert.equal(parsePoints('gain,freq\n0.5,440\n1,880\n').points.length, 2);
    assert.throws(() => parseInput('sine:'), /sine/);
    assert.throws(() => parseArgs(['--train', 'x', 'a.dsp']), /not available in this port/);
    assert.equal(parseArgs(['-double', '-pn', 'main', 'a.dsp']).processName, 'main');
});

test('audio files round-trip', () => {
    const ch = [Float64Array.from([0, 0.5, -0.25]), Float64Array.from([1, -1, 0])];
    const mono = [ch[0]];
    const raw = decodeAudio('x.f64', encodeAudio('f64', mono, true, 48000));
    assert.deepEqual(Array.from(raw.channels[0]), Array.from(mono[0]));
    for (const name of ['x.npy', 'x.wav']) {
        const bytes = encodeAudio(name.slice(2), ch, true, 48000);
        const back = decodeAudio(name, bytes);
        assert.deepEqual(back.channels.map((c) => Array.from(c)), ch.map((c) => Array.from(c)), name);
    }
});

test('--repeat keeps the fastest pass, the first of two equal ones, and says the spread', () => {
    const pass = (frame, us) => ({ sampleRate: 1000, frames: 100, blocks: 1, computeSeconds: us * 1e-6, worst: { frame, frames: 100, seconds: us * 1e-6 } });
    // odd count: the middle time; the fastest is the second pass
    let { passes, fastest } = fastestPass([pass(0, 600), pass(1, 400), pass(2, 900)]);
    assert.equal(fastest, 1);
    assert.equal(passes.count, 3);
    assert.ok(Math.abs(passes.min - 4e-4) < 1e-12);
    assert.ok(Math.abs(passes.median - 6e-4) < 1e-12);
    assert.ok(Math.abs(passes.max - 9e-4) < 1e-12);
    assert.ok(Math.abs(passesSpread(passes) - 1.25) < 1e-9);
    // even count: the mean of the two middle times; a tie keeps the first
    ({ passes, fastest } = fastestPass([pass(0, 500), pass(1, 300), pass(2, 300), pass(3, 700)]));
    assert.equal(fastest, 1);
    assert.ok(Math.abs(passes.median - 4e-4) < 1e-12);
    assert.equal(fastestPass([]), null);
});

test('--non-finite and --repeat are read as faust-rs reads them', () => {
    const file = ['x.dsp'];
    assert.equal(parseArgs(file).nonFinite, 'fail');
    assert.equal(parseArgs(['--non-finite', 'report', ...file]).nonFinite, 'report');
    assert.throws(() => parseArgs(['--non-finite', 'skip', ...file]), /invalid value 'skip' for '--non-finite <fail\|report>'/);
    assert.equal(parseArgs(['--time', '--repeat', '5', ...file]).repeat, 5);
    assert.throws(() => parseArgs(['--repeat', '5', ...file]), /required arguments were not provided:\n  --time$/);
    assert.throws(() => parseArgs(['--time', '--repeat', 'x', ...file]), /invalid value 'x' for '--repeat'/);
});

test('--segment cuts the window and measures each part', () => {
    // a window from frame 2, in segments of 3 frames: 2..5, 5..8, 8..9
    const segmenter = new Segmenter(3, 2, true);
    const frames = [[1, 0], [-2, 0], [0.5, 0], [0, NaN], [4, 0], [0, 1e-310], [3, 0]];
    frames.forEach((samples, k) => segmenter.push(k + 2, samples));
    const segments = segmenter.finish();
    assert.deepEqual(
        segments.map((s) => [s.windowStart, s.windowLen]),
        [[2, 3], [5, 3], [8, 1]]
    );
    assert.equal(segments[0].channels[0].peak, 2);
    assert.equal(segments[0].channels[0].peakAt, 3);
    assert.equal(firstNonFinite(segments[0]), null);
    // the NaN at frame 5 belongs to the second segment alone
    const [ch, at] = firstNonFinite(segments[1]);
    assert.deepEqual([ch, at.frame], [1, 5]);
    assert.equal(segments[1].nonFiniteFrames, 1);
    assert.equal(segments[1].channels[1].subnormalAt, 7);
    assert.equal(firstNonFinite(segments[2]), null);
    assert.equal(segments[2].channels[0].peak, 3);
    // an empty window has no segment
    assert.deepEqual(new Segmenter(4, 1, false).finish(), []);
});
