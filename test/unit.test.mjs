// The pieces that need no compiler: number formats, BS.1770, parsers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { debugF32, debugF64, displayF64, jsonF64, prettyJson, f64 } from '../dist/number.js';
import * as bands from '../dist/bands.js';
import { Tolerances, differenceOf, limitAround, unitOf } from '../dist/likeness.js';
import * as bs1770 from '../dist/bs1770.js';
import * as clicks from '../dist/clicks.js';
import {
    checkDescriptors,
    checkEvery,
    checkPitch,
    DEFAULT_DESCRIBE_SETTINGS,
    describe,
    descriptorName,
    extremes,
    follow,
    midCancels,
    missing,
    parseDescriptors,
    readsTheMid,
    stretches,
} from '../dist/describe.js';
import * as modulation from '../dist/modulation.js';
import * as noises from '../dist/noise.js';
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
function tone(hz, seconds, sr = 48000, harmonics = 20) {
    let phase = 0;
    return Float64Array.from({ length: Math.trunc(seconds * sr) }, (_, i) => {
        const f = hz(i / sr);
        phase = (phase + f / sr) % 1;
        let sum = 0;
        for (let k = 1; k <= harmonics && k * f < 0.45 * sr; k++) sum += Math.sin(2 * Math.PI * k * phase) / k;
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

test('--describe-outputs: which descriptors read the mid, and when it cancels', () => {
    const every = parseDescriptors('width,click,click-at,lufs,lufs-momentary,lufs-short,lra,sample-peak,true-peak');
    assert.ok(!every.some(readsTheMid));
    assert.ok(parseDescriptors('loudness,attack,decay,t60,t60:1000,band:1000,centroid,roughness,sharpness,pitch,noise,tremolo').every(readsTheMid));
    const left = Float64Array.from({ length: 1000 }, (_, i) => Math.sin(i / 7));
    const times = (g) => left.map((x) => g * x);
    assert.ok(midCancels([left, times(-1)]));
    assert.ok(midCancels([left, times(-0.999)]));
    assert.ok(!midCancels([left, times(-0.99)]));
    assert.ok(!midCancels([left, left]));
    assert.ok(!midCancels([left]), 'one output');
    assert.ok(!midCancels([times(0), times(0)]), 'silence');
});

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
    assert.throws(every('attack,decay,t60,lufs,true-peak', 0.05), /no other is asked/);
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

const power = (x) => x.reduce((sum, v) => sum + v * v, 0) / x.length;
const dB = (energy) => 10 * Math.log10(energy);
/** `seconds` at 48 kHz of what `f` gives at each second. */
const made = (f, seconds = 1) => Float64Array.from({ length: Math.trunc(seconds * 48000) }, (_, i) => f(i / 48000));
const wave = (hz, t) => 0.5 * Math.sin(2 * Math.PI * hz * t);

test('bands: they touch, and are near their nominal names', () => {
    assert.equal(bands.centre(1000), 1000);
    assert.deepEqual([bands.USUAL.length, bands.USUAL[0], bands.USUAL[20]], [21, 100, 10000]);
    bands.NOMINAL.forEach((hz, k) => {
        within(bands.centre(hz) / hz, 1, 0.013, `${hz} Hz`);
        if (k > 0) within(bands.edges(bands.NOMINAL[k - 1])[1] / bands.edges(hz)[0], 1, 1e-12, `under ${hz} Hz`);
    });
});

test('band: a tone is in its own and in no other, at every rate', () => {
    for (const sr of [44100, 48000, 96000]) {
        for (const hz of [50, 100, 1000, 16000]) {
            const x = sine(bands.centre(hz), 1, 1.5, sr);
            const level = (band) => dB(bands.power(x, sr, band));
            const place = bands.NOMINAL.indexOf(hz);
            within(level(hz), -3.0103, 0.02, `${hz} Hz at ${sr}`);
            assert.ok(level(bands.NOMINAL[place - 1]) < -25, `${hz} Hz at ${sr}, one below`);
            assert.ok(level(bands.NOMINAL[place - 2]) < -60, `${hz} Hz at ${sr}, two below`);
        }
    }
});

test('band: they add up to the sound', () => {
    // white noise: each band has the share of its width
    const x = noise(480000);
    for (const hz of [100, 1000, 10000]) {
        const [low, high] = bands.edges(hz);
        const expected = dB((power(x) * (high - low)) / 24000);
        within(dB(bands.power(x, 48000, hz)), expected, 4 / Math.sqrt(high - low) + 0.05, `${hz} Hz`);
    }
    // a tone between two bands is shared by them
    const y = sine(bands.edges(1000)[1], 1, 1, 48000);
    within(dB(bands.power(y, 48000, 1000) + bands.power(y, 48000, 1250)), -3.0103, 0.1, 'the sum');
});

test('band: the filter of a decay keeps its band, its edge at -3 dB', () => {
    const level = (hz) => dB(power(bands.filter(sine(hz, 1, 1, 48000), 48000, 1000).subarray(12000, 36000)));
    within(level(1000), -3.0103, 0.001, 'the centre');
    within(level(bands.edges(1000)[1]), -6.0206, 0.01, 'the edge');
});

test('t60: a decay is as long as it is made, and what still rings has none', () => {
    const fall = (seconds, t) => Math.pow(10, (-3 * t) / seconds);
    const decay = (seconds, length) => noise(Math.trunc(length * 48000)).map((v, i) => v * fall(seconds, i / 48000));
    for (const seconds of [0.3, 1, 2]) {
        within(bands.t60(decay(seconds, 1.5 * seconds), 48000, 480) / seconds, 1, 0.03, `${seconds} s`);
    }
    // two bands of one sound, each with its own time
    const x = made((t) => wave(250, t) * fall(1.5, t) + wave(4000, t) * fall(0.4, t), 2);
    for (const [hz, seconds] of [[250, 1.5], [4000, 0.4]]) {
        within(bands.t60(bands.filter(x, 48000, hz), 48000, 480) / seconds, 1, 0.02, `${hz} Hz`);
        within(bands.t60(bands.filter(x, 48000, [0.8 * hz, 1.2 * hz]), 48000, 480) / seconds, 1, 0.02, `around ${hz} Hz`);
    }
    for (const y of [decay(2, 1), sine(440, 1, 1, 48000), constant(0, 48000)]) {
        assert.ok(Number.isNaN(bands.t60(y, 48000, 480)));
    }
});

test('a band LO-HI holds what is between its edges', () => {
    const wide = [100, 10000];
    const level = (x, band) => dB(bands.power(x, 48000, band));
    assert.deepEqual([bands.bandName(31.5), bands.bandName(wide)], ['31.5', '100-10000']);
    within(level(sine(120, 1, 4, 48000), wide), -3.0103, 0.02, '120 Hz');
    assert.ok(level(sine(60, 1, 4, 48000), wide) < -60, '60 Hz');
    // four third octaves, and one band from the first edge to the last
    const x = noise(96000);
    const sum = [2000, 2500, 3150, 4000].reduce((all, hz) => all + bands.power(x, 48000, hz), 0);
    within(level(x, [bands.edges(2000)[0], bands.edges(4000)[1]]), dB(sum), 0.02, 'the sum');
    assert.deepEqual([bands.transform([1000, 1010], 48000), bands.transform([1000, 9000], 48000)], [32768, 1024]);
    // the filter of a decay is that of the third octave of the same edges
    const y = bands.filter(x, 48000, bands.edges(1000));
    bands.filter(x, 48000, 1000).forEach((v, i) => assert.ok(Math.abs(v - y[i]) < 1e-12));
});

test('--describe-tolerance: the difference of two values, its floor and what a tolerance judges', () => {
    const [level, centroid, one, all] = parseDescriptors('band:1000,centroid,band:500,loudness');
    assert.deepEqual([unitOf(level), unitOf(centroid)], ['dB', 'Hz']);
    assert.equal(differenceOf(level, -20, -23, -80), 3);
    // both under the floor are the same level; one under it is read at the floor
    assert.equal(differenceOf(level, -90, -Infinity, -80), 0);
    assert.equal(differenceOf(level, -70, -Infinity, -80), 10);
    assert.equal(differenceOf(centroid, NaN, NaN, -80), null);
    assert.equal(differenceOf(centroid, NaN, 440, -80), Infinity);
    const asked = [level, centroid, one, all];
    const tolerances = new Tolerances('0.2,centroid=1%,band=0.5,band:500=1', asked);
    assert.equal(tolerances.text(), '0.2 dB, centroid=1%, band=0.5 dB, band:500=1 dB');
    assert.deepEqual(asked.map((d) => limitAround(tolerances.of(d), 1000)), [0.5, 10, 1, 0.2]);
    for (const text of ['', 'x', '-1', '0.2,0.3', 'width=1', 'band=1%', 'centroid=x%', 'band:1e3=1,band:1000=2']) {
        assert.throws(() => new Tolerances(text, asked), Error, text);
    }
});

/** The largest ratio of a sound, dB, and where its click is. */
function click(...channels) {
    const ratios = clicks.track(channels, 48000);
    return [clicks.largest(ratios), clicks.place(ratios)];
}

test('click: the largest of the samples to come', () => {
    const x = Float64Array.of(3, 1, 2, 0, 5, 4);
    assert.deepEqual([...clicks.slidingMax(x, 1)], [...x]);
    assert.deepEqual([...clicks.slidingMax(x, 3)], [3, 2, 5, 5, 5, 4]);
    assert.deepEqual([...clicks.slidingMax(x, 9)], [5, 5, 5, 5, 5, 4]);
});

test('click: a sound that repeats and a noise have none', () => {
    for (const hz of [20.5, 110, 440, 5000]) {
        for (const x of [made((t) => wave(hz, t)), made((t) => ((hz * t) % 1) - 0.5)]) {
            const [level, place] = click(x);
            assert.ok(level < 1 && place === null, `${hz} Hz: ${level}`);
        }
    }
    for (let seed = 1n; seed < 6n; seed++) {
        const [level, place] = click(Float64Array.from({ length: 48000 }, (_, i) => white(seed, 0, i)));
        assert.ok(level >= 0 && level < 5 && place === null, `noise ${seed}: ${level}`);
    }
    assert.deepEqual(click(constant(0, 48000)), [-Infinity, null]);
    // too quiet to be heard
    assert.equal(click(made((t) => (t < 0.5 ? 0 : 0.9e-5)))[1], null);
});

test('click: a cut, a step and a corner are found where they are', () => {
    for (const [name, x, least] of [
        ['cut', made((t) => (t < 0.4004 ? wave(440, t) : 0)), 40],
        ['corner', made((t) => wave(440, t) + Math.max(t - 0.4, 0) * 1000), 20],
        ['step', made((t) => (t < 0.4 ? 0.1 : 0.2)), 79],
    ]) {
        const [level, place] = click(x);
        assert.ok(level > least, `${name}: ${level}`);
        assert.ok(place >= 19198 && place < 19222, `${name}: ${place}`);
    }
    // a jump where the sound is 0 is a corner only
    assert.ok(click(made((t) => wave(440, t) * (t < 0.4 ? 0.3 : 1)))[0] > 10);
    // the same in 10 ms is none
    const [level, place] = click(made((t) => wave(440, t) * Math.min(Math.max((0.4 - t) / 0.01, 0), 1)));
    assert.ok(level < 6 && place === null, `faded: ${level}`);
});

test('click: one output is enough, and close clicks hide one another', () => {
    const quiet = made((t) => wave(440, t));
    const clicked = quiet.slice();
    clicked[20000] += 0.2;
    const [level, place] = click(quiet, clicked);
    assert.equal(place, 20000);
    within(level, click(clicked)[0], 1e-9, 'one output');
    // 0.2 twice over the bend of the sine
    within(level, 20 * Math.log10(0.4 / (0.5 * Math.pow((2 * Math.PI * 440) / 48000, 2))), 0.1, 'its height');
    clicked[21000] += 0.2;
    assert.ok(click(clicked)[0] < 1);
});

test("click-at: seconds from the window's start, on a stretch and in time", () => {
    const x = sine(440, 0.5, 1, 32000);
    x[10000] += 0.1;
    x[25000] += 0.3;
    const got = describe([x], 32000, parseDescriptors('click,click-at,click-at:0.1..0.5'));
    assert.ok(got[0] > 20, `${got[0]}`);
    assert.deepEqual(got.slice(1), [25000 / 32000, 10000 / 32000]);
    const list = parseDescriptors('click-at');
    const every = follow([x], 32000, list, DEFAULT_DESCRIBE_SETTINGS, [], 0.25);
    assert.deepEqual(every[0].values, [NaN, 10000 / 32000, NaN, 25000 / 32000]);
});

/** The noise of `x` against the whole, dB. */
function share(x, hz) {
    const got = noises.split(x, constant(hz, x.length), 48000, null);
    return dB(got.noise / got.whole);
}

/** `x` with a white noise `below` dB under it. */
function withNoise(x, below) {
    const n = noise(x.length);
    const gain = Math.sqrt(power(x) / power(n) / Math.pow(10, below / 10));
    return x.map((v, i) => v + gain * n[i]);
}

test('noise: a tone has none, a noise no partials, a constant nothing to compare', () => {
    for (const hz of [41.2, 196, 440, 1760, 4186]) {
        for (const off of [0, 37, -80]) {
            const level = share(tone(() => detuned(hz, off), 1), hz);
            assert.ok(level < -75, `${hz} Hz, ${off} cents: ${level}`);
        }
        const level = share(noise(48000), hz);
        assert.ok(level >= -0.5 && level <= 0, `noise against ${hz} Hz: ${level}`);
    }
    // an octave above is made of partials too
    assert.ok(share(tone(() => 440, 1), 220) < -75);
    assert.equal(noises.split(constant(0, 48000), constant(440, 48000), 48000, null).whole, 0);
    assert.equal(noises.split(constant(0, 48000), constant(0, 48000), 48000, null), null);
    for (const level of [0, 0.5]) {
        const [value] = describe([constant(level, 48000)], 48000, parseDescriptors('noise'), undefined, constant(440, 48000));
        assert.ok(Number.isNaN(value), `a constant ${level}: ${value}`);
    }
});

test('noise: what is under a tone is measured, over the sound and in a band', () => {
    for (const hz of [55, 440, 1760]) {
        const x = tone(() => hz, 2);
        for (const below of [10, 20, 40, 60]) {
            // over the sum of the two
            within(share(withNoise(x, below), hz), -dB(1 + Math.pow(10, below / 10)), 0.6, `${hz} Hz, ${below} dB`);
        }
    }
    const x = tone(() => 440, 4);
    const mixed = withNoise(x, 20);
    const alone = mixed.map((v, i) => v - x[i]);
    for (const hz of [400, 1000, 5000, 12500]) {
        const got = noises.split(mixed, constant(440, x.length), 48000, hz);
        within(dB(got.noise / bands.power(alone, 48000, hz)), 0, 0.6, `in the band ${hz}`);
    }
});

test('noise: a change of the pitch asked is left out, or followed when it is small', () => {
    const none = (x, asked) => {
        const got = noises.split(x, asked, 48000, null);
        assert.ok(got.noise / got.whole < 1e-7, `${got.noise} ${got.whole}`);
    };
    const hz = (t) => (t < 0.5 ? 220 : 330);
    none(tone(hz, 1), made(hz));
    // one small enough to be followed: the pitch is the one played there
    const x = tone(() => detuned(220, 45), 1);
    none(x, made((t) => detuned(220, t < 0.5 ? 0 : 45)));
    // and a low pitch at the end hides no higher one after it
    const asked = x.map((_, i) => (i < 30000 ? 25 : 220));
    none(x.subarray(18000), asked.subarray(18000));
});

const swing = (rate, t) => Math.sin(2 * Math.PI * rate * t + 0.7);

/** A tone of four harmonics whose cents and gain are given at each second. */
function moving(hz, cents, gain, seconds) {
    return tone((t) => detuned(hz, cents(t)), seconds, 48000, 4).map((v, i) => v * gain(i / 48000));
}
const vibrato = (x, hz) => modulation.vibrato(x, constant(hz, x.length), 48000);

test('vibrato and tremolo: as deep and as fast as they are made', () => {
    for (const hz of [55, 196, 440, 1760]) {
        for (const [rate, depth] of [[1.3, 10], [5.5, 30], [8, 50], [15, 20]]) {
            // a glide under it is not a vibrato
            const got = vibrato(moving(hz, (t) => 8 * t + depth * swing(rate, t), () => 1, 2), hz);
            within(got.rate, rate, 0.05, `vibrato of ${hz} Hz, rate`);
            within(got.depth / depth, 1, 0.05, `vibrato of ${hz} Hz at ${rate} Hz, depth`);
        }
    }
    for (const hz of [55, 95, 440]) {
        for (const [rate, m] of [[1.3, 0.5], [5.5, 0.1], [12, 0.3], [19, 0.2]]) {
            // under a decay of 10 dB/s
            const x = moving(hz, () => 0, (t) => (1 + m * swing(rate, t)) * Math.pow(10, -0.5 * t), 2);
            const got = modulation.tremolo(x, 48000);
            within(got.rate, rate, 0.05, `tremolo of ${hz} Hz, rate`);
            const depth = ((40 / Math.LN10) * (1 - Math.sqrt(1 - m * m))) / m;
            within(got.depth / depth, 1, 0.05, `tremolo of ${hz} Hz at ${rate} Hz, depth`);
        }
    }
});

test('vibrato: a low note smooths a fast one away', () => {
    const got = vibrato(moving(41.2, (t) => 20 * swing(8, t), () => 1, 2), 41.2);
    within(got.rate, 8, 0.05, 'the rate');
    within(got.depth, 20, 0.6, 'the depth');
    // one cycle in a window: next to nothing is left, and it is not made up
    const { depth, rate } = vibrato(moving(41.2, (t) => 20 * swing(19, t), () => 1, 2), 41.2);
    assert.ok(depth >= 0 && depth < 1 && Number.isNaN(rate), `${depth} ${rate}`);
});

test('vibrato and tremolo: what is steady has no rate, what cannot be read no depth', () => {
    const steady = moving(220, () => 12, () => 1, 1);
    for (const [got, most] of [[vibrato(steady, 220), 0.1], [modulation.tremolo(steady, 48000), 0.05]]) {
        assert.ok(!(got.depth > most) && Number.isNaN(got.rate), `${got.depth} ${got.rate}`);
    }
    // each without the other
    assert.ok(!(vibrato(moving(220, () => 0, (t) => 1 + 0.5 * swing(6, t), 1), 220).depth > 1));
    assert.ok(!(modulation.tremolo(moving(220, (t) => 40 * swing(6, t), () => 1, 1), 48000).depth > 0.1));
    for (const x of [noise(48000), constant(0, 48000)]) assert.ok(Number.isNaN(vibrato(x, 220).depth));
    assert.ok(Number.isNaN(modulation.tremolo(constant(0, 48000), 48000).depth));
});

test('vibrato and tremolo: the shortest stretch holds a fast one', () => {
    const n = Math.max(modulation.shortestVibrato([220], 48000), modulation.shortest(48000));
    const x = moving(220, (t) => 30 * swing(7, t), (t) => 1 + 0.2 * swing(9, t), 1).subarray(0, n);
    const got = vibrato(x, 220);
    within(got.rate, 7, 0.3, 'the vibrato');
    within(got.depth / 30, 1, 0.1, 'its depth');
    within(modulation.tremolo(x, 48000).rate, 9, 0.3, 'the tremolo');
});

test('--describe: the bands, clicks, noise and modulations are named, and what they need is checked', () => {
    const names = (text) => parseDescriptors(text).map(descriptorName);
    const list = [
        'band:31.5', 'band:1000:0..1', 't60', 't60:0..1', 't60:500', 't60:500:0..1', 'click', 'click-at:0.1..0.2',
        'noise', 'noise-band:12500', 'vibrato', 'vibrato-rate:0..1', 'tremolo', 'tremolo-rate', 'band:2000-5000:0..1',
        'noise-band:31.5-100', 't60:100-1000', 't60:200.5-300:0..1',
    ];
    assert.deepEqual(names(list.join()), list);
    assert.deepEqual(names('t60:1e2-1e3'), ['t60:100-1000']);
    for (const [short, first, last] of [
        ['bands:0..1', 'band:100:0..1', 'band:10000:0..1'],
        ['t60-bands', 't60:100', 't60:10000'],
        ['noise-bands', 'noise-band:100', 'noise-band:10000'],
    ]) {
        const all = names(short);
        assert.deepEqual([all.length, all[0], all[20]], [21, first, last]);
    }
    for (const text of ['band', 'band:0..1', 'band:1050', 'band:1000:', 't60:1000:2', 't60:inf', 'noise-band', 'noise:1000', 'bands:1000', 'bands,band:1000', 'click:0.1', 'band:0-100', 'band:-100-200', 'band:200-100', 'band:100-100', 'band:100-', 'band:100-inf', 'band:100-200-300', 'band:100-200,band:1e2-2e2', 't60-bands:1000']) {
        assert.throws(() => parseDescriptors(text), Error, text);
    }
    const check = (text, window, sr = 48000) => () => checkDescriptors(parseDescriptors(text), DEFAULT_DESCRIBE_SETTINGS, 1, window, sr);
    assert.throws(check('noise-band:16000', 96000, 32000), /half the sample rate/);
    assert.throws(check('band:100', 4096), /needs 16384/);
    assert.throws(check('band:1000-24001', 96000), /24001/);
    assert.throws(check('band:100-10000', 4096), /needs 8192/);
    assert.throws(check('tremolo:0..0.5', 48000), /needs 24960/);
    assert.throws(check('t60:0..0.05', 48000), /needs 4800/);
    assert.throws(check('click', 4799), /a window of 4800/);
    assert.throws(check('vibrato:0..2', 48000), /beyond the window/);
    // half a second and one window of the pitch
    const asks = (text, hz) => () => checkPitch(parseDescriptors(text), [{ from: 0, to: 24000, hz }], 24000, 48000);
    asks('noise', 440)();
    asks('noise-band:100', 440)();
    for (const [text, hz] of [['vibrato', 440], ['noise', 20], ['noise-band:50', 440]]) {
        assert.throws(asks(text, hz), /the lowest pitch asked needs/, text);
    }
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
