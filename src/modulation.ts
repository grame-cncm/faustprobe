/**
 * Slow modulations: `--describe vibrato`, `vibrato-rate`, `tremolo` and
 * `tremolo-rate`. A port of faust-rs's `probe/modulation.rs`.
 *
 * What moves is read every 5 ms:
 *
 * - for the vibrato, the pitch played, in cents from the pitch asked: the
 *   windows of `pitch.ts` that have a clear one within 120 cents;
 * - for the tremolo, the level of the mid, in dB: the mean square under a Hann
 *   window of 20 ms, no lower than 60 dB under the loudest.
 *
 * The straight line that fits it best is removed (a glide, a decay), then the
 * sinusoid is found that explains the most of it, under a Hann window over the
 * stretch, from 0.5 to 20 Hz, with at least two cycles in the stretch and at
 * most three quarters of one in a window (14 Hz for a note of 41 Hz). The depth
 * is its amplitude, half of what it moves from end to end, corrected for what
 * the windows smooth; the rate its frequency, Hz.
 *
 * A gain `1 + m sin` has a level that moves by `17.37 (1 - sqrt(1 - m^2)) / m`
 * dB: 0.87 dB for `m` = 0.1, 4.65 dB for 0.5.
 *
 * The depth is `NaN` when fewer than half of the windows can be read or nothing
 * moves back and forth, the rate also when the depth is under 1 cent or 0.1 dB:
 * there is no modulation to time. A sound that wanders has a depth too: the
 * regular part is what one sinusoid explains.
 */

import { maxF64 } from './number.js';
import * as pitch from './pitch.js';

/** The rates, Hz. */
const SLOWEST = 0.5;
const FASTEST = 20;
/** The most of a cycle in a window: it smooths a whole one away. */
const SMOOTHED = 0.75;
/** The fewest cycles in a stretch. */
const CYCLES = 2;
/** The shortest stretch, seconds. */
const SHORTEST = 0.5;
/** The window of the level, seconds. */
const LEVEL_SECONDS = 0.02;
/** The lowest level against the loudest, as a mean square (-60 dB). */
const LOWEST = 1e-6;
/** The depths from which there is a rate. */
const LEAST_CENTS = 1;
const LEAST_DB = 0.1;

/** A sinusoid. */
export interface Modulation {
    depth: number;
    /** `NaN` when the depth is too small for one. */
    rate: number;
}

const NONE: Modulation = { depth: NaN, rate: NaN };

/** The fewest samples of a stretch for a tremolo. */
export function shortest(sr: number): number {
    return Math.round((SHORTEST + LEVEL_SECONDS) * sr);
}

/**
 * The same for a vibrato around the pitches `asked`; null when none of them is
 * followed.
 */
export function shortestVibrato(asked: ArrayLike<number>, sr: number): number | null {
    const reach = pitch.shortest(asked, sr);
    return reach === null ? null : Math.round(SHORTEST * sr) + reach;
}

/** `sin(pi x) / (pi x)`. */
function sinc(x: number): number {
    const y = Math.PI * x;
    return Math.abs(y) < 1e-9 ? 1 : Math.sin(y) / y;
}

/**
 * The sinusoid that explains the most of `values`, one every `step` seconds,
 * each read over `width` seconds, `NaN` where there is none.
 */
function fit(values: Float64Array, step: number, width: number): Modulation {
    const count = values.length;
    // the instant, the value and the weight of each
    const points: [number, number, number][] = [];
    values.forEach((v, i) => {
        if (Number.isNaN(v)) return;
        const half = Math.sin((Math.PI * (i + 0.5)) / count);
        points.push([(i + 0.5 - 0.5 * count) * step, v, half * half]);
    });
    if (points.length === 0 || 2 * points.length < count) return NONE;
    // the line, under the same window
    const sum = (f: (t: number, v: number, w: number) => number) => points.reduce((s, [t, v, w]) => s + f(t, v, w), 0);
    const weight = sum((_t, _v, w) => w);
    const mt = sum((t, _v, w) => w * t) / weight;
    const mv = sum((_t, v, w) => w * v) / weight;
    const slope = sum((t, v, w) => w * (t - mt) * (v - mv)) / sum((t, _v, w) => w * (t - mt) * (t - mt));
    for (const p of points) p[1] -= mv + slope * (p[0] - mt);
    const amplitude = (rate: number) => {
        let re = 0;
        let im = 0;
        for (const [t, v, w] of points) {
            const angle = 2 * Math.PI * rate * t;
            re += w * v * Math.cos(angle);
            im += w * v * Math.sin(angle);
        }
        return (2 * Math.sqrt(re * re + im * im)) / weight;
    };
    const seconds = count * step;
    const slowest = Math.max(SLOWEST, CYCLES / seconds);
    const between = 0.25 / seconds;
    // one rate beyond each end, so that the ends can be the largest
    const fastest = Math.min(FASTEST, SMOOTHED / width);
    const rates = Math.max(Math.trunc((fastest - slowest) / between), 0) + 3;
    const rateOf = (k: number) => slowest + (k - 1) * between;
    const found = Array.from({ length: rates }, (_, k) => amplitude(rateOf(k)));
    let best = -1;
    for (let k = 1; k < rates - 1; k++) {
        if (found[k] > found[k - 1] && found[k] >= found[k + 1] && (best < 0 || found[k] > found[best])) best = k;
    }
    if (best < 0) return NONE;
    // the top is where the slope of the amplitude changes sign: a value there is
    // as flat as rounding, its slope is not
    const rises = (rate: number) => {
        let [re, im, dre, dim] = [0, 0, 0, 0];
        for (const [t, v, w] of points) {
            const angle = 2 * Math.PI * rate * t;
            const cos = Math.cos(angle);
            const sin = Math.sin(angle);
            re += w * v * cos;
            im += w * v * sin;
            dre -= w * v * t * sin;
            dim += w * v * t * cos;
        }
        return re * dre + im * dim > 0;
    };
    let low = rateOf(best - 1);
    let high = rateOf(best + 1);
    for (let i = 0; i < 50; i++) {
        const middle = 0.5 * (low + high);
        if (rises(middle)) low = middle;
        else high = middle;
    }
    const rate = 0.5 * (low + high);
    return { depth: amplitude(rate), rate };
}

/** `found` without what the windows smooth, and without a rate under `least`. */
function corrected(found: Modulation, kept: number, least: number): Modulation {
    const depth = found.depth / kept;
    return { depth, rate: depth >= least ? found.rate : NaN };
}

/** The vibrato of `signal` around `asked`, the pitch asked at each sample. */
export function vibrato(signal: Float64Array, asked: Float64Array, sr: number): Modulation {
    const hop = pitch.hopSamples(sr);
    const reach = pitch.shortest(asked, sr);
    if (reach === null || reach > signal.length) return NONE;
    const cents = new Float64Array(Math.floor((signal.length - reach) / hop) + 1).fill(NaN);
    for (const frame of pitch.track(signal, asked, sr)) {
        const place = frame.start / hop;
        if (place < cents.length && pitch.isNear(frame)) cents[place] = frame.cents;
    }
    // a window compares `width` samples with those a lag later: it averages the
    // pitch over both
    const [width, lag] = pitch.spans(asked.find(pitch.isFollowed) ?? NaN, sr);
    const found = fit(cents, hop / sr, width);
    const kept = sinc(found.rate * width) * sinc(found.rate * lag);
    return corrected(found, kept, LEAST_CENTS);
}

/** The tremolo of `signal`. */
export function tremolo(signal: Float64Array, sr: number): Modulation {
    const hop = pitch.hopSamples(sr);
    const width = Math.max(Math.round(LEVEL_SECONDS * sr), 1);
    if (signal.length < width) return NONE;
    const window = new Float64Array(width);
    for (let i = 0; i < width; i++) {
        const half = Math.sin((Math.PI * (i + 0.5)) / width);
        window[i] = half * half;
    }
    const levels = new Float64Array(Math.floor((signal.length - width) / hop) + 1);
    for (let k = 0; k < levels.length; k++) {
        let sum = 0;
        for (let i = 0; i < width; i++) sum += window[i] * signal[k * hop + i] * signal[k * hop + i];
        levels[k] = sum;
    }
    const loudest = levels.reduce((most, level) => maxF64(most, level), 0);
    if (loudest <= 0) return NONE;
    for (let k = 0; k < levels.length; k++) levels[k] = 10 * Math.log10(maxF64(levels[k] / loudest, LOWEST));
    const seconds = width / sr;
    const found = fit(levels, hop / sr, seconds);
    const x = found.rate * seconds;
    return corrected(found, sinc(x) / (1 - x * x), LEAST_DB);
}
