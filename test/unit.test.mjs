// The pieces that need no compiler: number formats, BS.1770, parsers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { debugF32, debugF64, displayF64, jsonF64, prettyJson, f64 } from '../dist/number.js';
import * as bs1770 from '../dist/bs1770.js';
import {
    checkDescriptors,
    checkEvery,
    checkPitch,
    DEFAULT_DESCRIBE_SETTINGS,
    describe,
    extremes,
    follow,
    missing,
    parseDescriptors,
    stretches,
} from '../dist/describe.js';
import * as pitch from '../dist/pitch.js';
import { DEFAULT_SPL, NOISE_BANDWIDTH } from '../dist/psychoacoustics.js';
import { roughness } from '../dist/roughness.js';
import { acum, bandLevels, filterResponses, sharpness, specificLoudness, weightedMoment } from '../dist/sharpness.js';
import { parseNote, parseAt, parsePoints } from '../dist/schedule.js';
import { parseArgs } from '../dist/args.js';
import { white, parseInput, parseRustF64, Segmenter, firstNonFinite } from '../dist/render.js';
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

/** `x` brought to `db` dB SPL, an RMS of 1 being 94. */
function at(x, db) {
    const rms = Math.sqrt(x.reduce((sum, v) => sum + v * v, 0) / x.length);
    return x.map((v) => (v * Math.pow(10, (db - DEFAULT_SPL) / 20)) / rms);
}

/** `seconds` of a tone at `fc`, modulated in amplitude at `fm`, at `db` dB SPL. */
function am(fc, fm, depth, db, seconds = 0.2, sr = 48000) {
    const w = (2 * Math.PI) / sr;
    const x = Float64Array.from({ length: Math.round(seconds * sr) }, (_, i) => Math.sin(fc * w * i) * (1 + depth * Math.sin(fm * w * i)));
    return at(x, db);
}

const asper = (x, sr = 48000) => roughness(x, sr, DEFAULT_SPL);
const within = (value, expected, by, what) => assert.ok(Math.abs(value - expected) <= by, `${what}: ${value} for ${expected}`);

test('roughness: 1 kHz at 60 dB SPL modulated at 70 Hz is one asper at every rate, a steady sine is not rough', () => {
    for (const sr of [32000, 44100, 48000, 96000]) within(asper(am(1000, 70, 1, 60, 0.2, sr), sr), 1, 0.005, `${sr} Hz`);
    for (const [hz, db] of [[50, 80], [100, 70], [440, 74], [1003.7, 60], [6000, 90]]) {
        within(asper(am(hz, 0, 0, db)), 0, 0.005, `${hz} Hz at ${db} dB`);
    }
    // slower than 15 Hz the ear follows the beats, much faster it hears three tones
    for (const fm of [4, 500]) within(asper(am(1000, fm, 1, 60)), 0, 0.005, `modulated at ${fm} Hz`);
});

test('roughness: the model of Daniel & Weber (1997) follows what was measured', () => {
    // Fastl & Zwicker, figure 11.2: carrier, modulation, asper measured, and how far the model is
    for (const [fc, fm, measured, by] of [
        [125, 40, 0.33, 0.12], [250, 40, 0.48, 0.12], [500, 50, 0.67, 0.12], [1000, 30, 0.43, 0.12], [1000, 50, 0.85, 0.12],
        [1000, 100, 0.75, 0.12], [8000, 70, 0.44, 0.12], [2000, 70, 0.84, 0.2], [4000, 100, 0.49, 0.2],
    ]) {
        within(asper(am(fc, fm, 1, 60)), measured, by, `${fc} Hz modulated at ${fm} Hz`);
    }
    // Daniel & Weber, figure 5, at 70 dB: 1.36 m^1.6; the smallest difference heard is 17 %
    for (const depth of [0.25, 0.5, 1]) within(asper(am(1000, 70, depth, 70)), 1.36 * depth ** 1.6, 0.17, `depth ${depth}`);
});

test('roughness: a channel moved by rounding alone does not count, and what is not heard is NaN', () => {
    for (const fm of [4, 30, 70]) {
        const x = am(1000, fm, 1, 60);
        const rounded = x.map((v, i) => v * (1 + 1e-14 * ((i * i) % 17)));
        within(asper(x) / asper(rounded), 1, 1e-8, `${fm} Hz`);
    }
    assert.ok(Number.isNaN(asper(new Float64Array(9600))));
    assert.ok(Number.isNaN(asper(am(1000, 0, 0, -5))), 'under the threshold');
    assert.ok(Number.isNaN(asper(am(1000, 70, 1, 60, 0.19))), 'shorter than a frame');
});

/** The bins of a flat band at 1 Hz, for the sounds of DIN 45692: what a long measure of the noise tends to. */
const flat = { binHz: 1, first: 20, re: new Float64Array(19981), im: new Float64Array(19981) };
const filters = filterResponses(flat);
function flatBand(from, to, db) {
    flat.re.fill(0).fill(Math.sqrt((Math.pow(10, db / 10) * NOISE_BANDWIDTH) / (to - from)), from - 20, to - 20);
    const specific = specificLoudness(bandLevels(flat, filters));
    return { sone: specific.total, acum: acum(weightedMoment(specific), specific.total) };
}

test('sharpness: the 41 sounds of DIN 45692 within 4 %, for the 5 % it allows', () => {
    // the definition of the sone: 1 at 40 dB, doubled every 10 dB
    for (const [db, sone] of [[40, 1], [60, 4], [80, 16]]) within(flatBand(1000, 1001, db).sone / sone, 1, 0.05, `${db} dB`);
    // tables A.2 and A.3: the critical bands from 2 to 23 Bark, then the bands from the centre of each to 10 kHz
    const edges = [200, 300, 400, 510, 630, 770, 920, 1080, 1270, 1480, 1720, 2000, 2320, 2700, 3150, 3700, 4400, 5300, 6400, 7700, 9500, 12000];
    const narrow = [0.38, 0.49, 0.6, 0.71, 0.82, 0.93, 1, 1.13, 1.26, 1.35, 1.49, 1.64, 1.78, 2.06, 2.4, 2.82, 3.48, 4.43, 5.52, 6.81, 8.55];
    const centres = [250, 350, 450, 570, 700, 840, 1000, 1170, 1370, 1600, 1850, 2150, 2500, 2900, 3400, 4000, 4800, 5800, 7000, 8500];
    const wide = [2.7, 2.74, 2.78, 2.85, 2.91, 2.96, 3.05, 3.12, 3.2, 3.3, 3.42, 3.53, 3.69, 3.89, 4.12, 4.49, 5.04, 5.69, 6.47, 7.46];
    const sounds = [...narrow.map((acum, i) => [edges[i], edges[i + 1], acum]), ...wide.map((acum, i) => [centres[i], 10000, acum])];
    assert.equal(sounds.length, 41);
    for (const [from, to, expected] of sounds) {
        // brought to 4 sone, as the standard asks
        let [low, high] = [30, 90];
        for (let i = 0; i < 12; i++) {
            const middle = (low + high) / 2;
            if (flatBand(from, to, middle).sone < 4) low = middle;
            else high = middle;
        }
        within(flatBand(from, to, low).acum / expected, 1, 0.04, `${from} to ${to} Hz`);
    }
});

test('sharpness: a 1 kHz tone is one acum at every rate, and the silence after it does not count', () => {
    for (const sr of [44100, 48000, 96000]) {
        const x = am(1000, 0, 0, 60, 0.4, sr);
        const alone = sharpness(x, sr, DEFAULT_SPL);
        within(alone, 1, 0.02, `${sr} Hz`);
        const followed = new Float64Array(3 * x.length);
        followed.set(x);
        within(sharpness(followed, sr, DEFAULT_SPL) / alone, 1, 0.02, 'then silence');
        assert.ok(Number.isNaN(sharpness(followed.subarray(2 * x.length), sr, DEFAULT_SPL)));
    }
});

test('--describe-spl is the level roughness and sharpness are heard at', () => {
    const list = parseDescriptors('roughness,sharpness:0.1..0.4');
    const x = am(1000, 70, 1, 60, 0.4);
    const reference = describe([x], 48000, list);
    const spl80 = { ...DEFAULT_DESCRIBE_SETTINGS, spl: 80 };
    describe([at(x, 74)], 48000, list, spl80).forEach((v, i) => within(v, reference[i], 1e-9, `descriptor ${i}`));
    const check = (text, frames, settings = DEFAULT_DESCRIBE_SETTINGS) => () => checkDescriptors(parseDescriptors(text), settings, 1, frames, 48000);
    check('roughness,sharpness:0..0.2', 9600, spl80)();
    assert.throws(check('roughness', 9599), /`roughness` covers 9599 samples, fewer than one frame of 0\.2 s \(9600\)/);
    assert.throws(check('sharpness:0.1..0.2', 9600), /`sharpness:0\.1\.\.0\.2` covers 4800 samples/);
    assert.throws(check('loudness', 9600, spl80), /neither is asked/);
    assert.throws(check('roughness', 9600, { ...spl80, spl: NaN }), /--describe-spl NaN is not a number of dB/);
});

/** A band-limited tone like a sawtooth, its frequency given at each second. */
function tone(hz, seconds, sr = 48000) {
    let phase = 0;
    return Float64Array.from({ length: Math.trunc(seconds * sr) }, (_, i) => {
        const f = hz(i / sr);
        phase = (phase + f / sr) % 1;
        let sum = 0;
        for (let k = 1; k <= 20 && k * f < 0.45 * sr; k++) sum += Math.sin(2 * Math.PI * k * phase) / k;
        return 0.2 * sum;
    });
}

const noise = (n) => Float64Array.from({ length: n }, (_, i) => white(5n, 0, i));
const detuned = (hz, cents) => hz * Math.pow(2, cents / 1200);
const constant = (value, n) => new Float64Array(n).fill(value);

/** The pitch, in cents from `hz`, and its clarity. */
function against(signal, hz, sr = 48000) {
    const frames = pitch.track(signal, constant(hz, signal.length), sr);
    return [pitch.pitch(frames), pitch.clarity(frames)];
}

test('pitch: a tone is as far as it is detuned, at every rate', () => {
    for (const sr of [44100, 48000, 192000]) {
        for (const hz of [41.2, 110, 440, 1760, 4186]) {
            for (const off of [-94, -10, 0, 3, 60]) {
                const [cents, clear] = against(tone(() => detuned(hz, off), 0.2, sr), hz, sr);
                within(cents, off, 2, `${hz} Hz at ${sr}`);
                // the parabola reads a dip of few samples a little high
                assert.ok(clear > (sr / hz < 30 ? 0.95 : 0.99), `${hz} Hz, ${off} cents at ${sr}: ${clear}`);
            }
        }
    }
});

test('pitch: an octave above reads +1200, an octave below, a noise and a silence have none', () => {
    within(against(tone(() => 440, 0.2), 220)[0], 1200, 2, 'an octave above');
    let [cents, clear] = against(tone(() => 110, 0.2), 220);
    assert.ok(Number.isNaN(cents) && clear < pitch.CLEAR, `an octave below: ${cents} ${clear}`);
    [cents, clear] = against(noise(24000), 440);
    assert.ok(Number.isNaN(cents) && clear < 0.4, `noise: ${cents} ${clear}`);
    // a constant is a silence, not a period
    for (const level of [0, 0.5]) assert.deepEqual(against(constant(level, 24000), 440), [NaN, NaN]);
});

test('clarity: a noise N dB below a tone reads 1 - 1/(1 + 10^(N/10))', () => {
    const x = tone(() => 440, 0.5);
    const n = noise(x.length);
    const power = (v) => v.reduce((sum, s) => sum + s * s, 0);
    for (const below of [5, 10, 20]) {
        const gain = Math.sqrt(power(x) / power(n) / Math.pow(10, below / 10));
        const [cents, clear] = against(x.map((v, i) => v + gain * n[i]), 440);
        within(clear, 1 - 1 / (1 + Math.pow(10, below / 10)), 0.03, `${below} dB`);
        if (clear >= pitch.CLEAR) within(cents, 0, 5, `${below} dB`);
    }
});

test('pitch: a change of the pitch asked mixes no two notes, and the shortest stretch holds one window', () => {
    const hz = (t) => (t < 0.3 ? 220 : 330);
    const x = tone(hz, 0.6);
    const frames = pitch.track(x, x.map((_, i) => hz(i / 48000)), 48000);
    assert.ok(frames.length > 100 && frames.every((f) => Math.abs(f.cents) < 2 && f.clarity > 0.99));
    assert.deepEqual(pitch.track(x, constant(0, x.length), 48000), []);
    assert.equal(pitch.shortest([0, NaN], 48000), null);
    for (const f of [41.2, 440, 4186]) {
        const n = pitch.shortest([f], 48000);
        const y = tone(() => f, 0.2);
        assert.equal(pitch.track(y.subarray(0, n), constant(f, n), 48000).length, 1);
        assert.equal(pitch.track(y.subarray(0, n - 1), constant(f, n - 1), 48000).length, 0);
    }
    assert.ok(Number.isNaN(pitch.median([])));
    assert.equal(pitch.median([3, 1, 2]), 2);
    assert.equal(pitch.median([4, 1, 2, 3]), 2.5);
    assert.equal(pitch.median([-Infinity, -Infinity]), -Infinity);
});

/** `follow` at 32 kHz, checked as the command checks it. */
function followed(channels, text, hz, every) {
    const list = parseDescriptors(text);
    const n = channels[0].length;
    checkDescriptors(list, DEFAULT_DESCRIBE_SETTINGS, channels.length, n, 32000);
    checkPitch(list, [{ from: 0, to: n, hz }], n, 32000);
    checkEvery(list, every, n, 32000);
    return follow(channels, 32000, list, DEFAULT_DESCRIBE_SETTINGS, constant(hz, n), every);
}

test('--describe-every: what changes is seen on its stretch', () => {
    // 440 Hz, 60 cents flat and half as loud from 0.4 to 0.5 s
    let phase = 0;
    const x = Float64Array.from({ length: 32000 }, (_, i) => {
        const low = i >= 12800 && i < 16000;
        phase += detuned(440, low ? -60 : 0) / 32000;
        return Math.sin(2 * Math.PI * phase) * (low ? 0.25 : 0.5);
    });
    const all = followed([x], 'pitch,clarity,loudness,sample-peak,attack', 440, 0.05);
    // attack is a whole note's
    assert.deepEqual(all.map((f) => f.descriptor.kind), ['pitch', 'clarity', 'loudness', 'sample-peak']);
    assert.ok(all.every((f) => f.values.length === 20 && missing(f) === 0));
    const [least, most] = extremes(all[0]);
    assert.equal(least[0], 8);
    within(least[1], -60, 1, 'the lowest');
    within(most[1], 0, 1, 'the highest');
    for (const f of all.slice(2)) {
        const [low, high] = extremes(f);
        assert.ok(low[0] >= 8 && low[0] < 10 && high[0] !== 8, f.descriptor.kind);
        within(high[1] - low[1], 6.0206, 0.1, f.descriptor.kind);
    }
});

test('--describe-every: a stretch is read alone, or over the shortest that can be', () => {
    const x = Float64Array.from({ length: 32000 }, (_, i) => Math.sin(i * i * 1e-5));
    const alone = (from, to) => describe([x.subarray(from, to)], 32000, parseDescriptors('centroid'))[0];
    const read = (text, every) => followed([x], text, 440, every)[0].values;
    // 0.1 s is 3200 samples, more than a transform
    assert.deepEqual(read('centroid', 0.1), Array.from({ length: 10 }, (_, k) => alone(k * 3200, (k + 1) * 3200)));
    // 0.01 s is 320: 2048 around it, moved within the window at its ends
    let values = read('centroid', 0.01);
    assert.equal(values.length, 100);
    assert.deepEqual([values[0], values[50], values[99]], [alone(0, 2048), alone(16000 - 864, 16000 + 1184), alone(32000 - 2048, 32000)]);
    // and within its own stretch, outside which it has no value
    values = read('centroid:0.2..0.4', 0.01);
    assert.equal(values.filter((v) => v !== null).length, 20);
    assert.deepEqual([values[19], values[20], values[39], values[40]], [null, alone(6400, 8448), alone(12800 - 2048, 12800), null]);
});

test('--describe-every: stretches are whole, extremes leave out what is no number', () => {
    assert.equal(stretches(32000, 0.05, 32000), 20);
    assert.equal(stretches(31999, 0.05, 32000), 19);
    assert.equal(stretches(44100, 0.1, 44100), 10);
    assert.equal(stretches(100, 0.05, 32000), 0);
    // 0.7 / 0.1 is 6.999...
    assert.equal(stretches(33600, 0.1, 48000), 7);
    const of = (...values) => ({ descriptor: { kind: 'loudness' }, values });
    assert.deepEqual(extremes(of(null, NaN, 2, -1, 2)), [[3, -1], [2, 2]]);
    assert.equal(missing(of(null, NaN, 2, -1, 2)), 1);
    assert.equal(extremes(of(null, NaN)), null);
    // the first of values that rounding alone tells apart
    assert.deepEqual(extremes(of(1 + 1e-12, 1, 1 + 2e-12)), [[0, 1], [0, 1 + 2e-12]]);
    assert.deepEqual(extremes(of(-3, -Infinity, -Infinity)), [[1, -Infinity], [0, -3]]);
});

test('what cannot be followed is refused', () => {
    const every = (text, seconds) => () => checkEvery(parseDescriptors(text), seconds, 32000, 32000);
    every('loudness,attack', 0.05)();
    assert.throws(every('attack,decay,lufs,true-peak', 0.05), /none is asked/);
    for (const seconds of [0, -1, NaN, Infinity]) assert.throws(every('loudness', seconds), /must be a positive number of seconds/);
    assert.throws(every('loudness', 1e-6), /--describe-every 0\.000001 is shorter than one sample at 32000 Hz/);
    assert.throws(every('loudness', 1.5), /longer than the window of 1 s \(32000 frames\)/);
    assert.throws(every('centroid:0.21..0.29', 0.1), /`centroid:0\.21\.\.0\.29` holds no whole stretch/);
    const list = parseDescriptors('pitch:0.1..0.15');
    // 0.1..0.15 s is 3200..4800; what is asked before and after it does not count
    const asked = (...spans) => () => checkPitch(list, spans.map(([from, to, hz]) => ({ from, to, hz })), 32000, 32000);
    asked([0, 32000, 440])();
    asked([0, 3200, 41], [3200, 4800, 440], [4800, 32000, 41])();
    assert.throws(asked([0, 4000, 440], [4000, 32000, 41]), /covers 1600 samples; the lowest pitch asked needs/);
    for (const spans of [[[0, 32000, 0], [0, 32000, 1]], [[0, 3200, 440], [4800, 32000, 440]], []]) {
        assert.throws(asked(...spans), /from 20 Hz to 5 kHz; none is/);
    }
    assert.throws(() => describe([new Float64Array(32000)], 32000, list), /needs the pitch asked at each of the 32000 frames/);
});

test('a frequency is read as Rust reads an f64', () => {
    for (const [text, value] of [['440', 440], ['4.4e2', 440], ['+.5', 0.5], ['inf', Infinity], ['-Infinity', -Infinity], ['NaN', NaN]]) {
        assert.ok(Object.is(parseRustF64(text), value), text);
    }
    for (const text of ['', '0x10', ' 440', '440 ', '4_4', '.', '1e', '+-inf']) assert.equal(parseRustF64(text), null, `\`${text}\``);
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
