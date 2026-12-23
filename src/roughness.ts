/**
 * `roughness`: the sensation of beats too fast to be followed, from about 20 to
 * 250 Hz, in asper. A port of faust-rs's `probe/roughness.rs`.
 *
 * The definition is the published one of Daniel & Weber (1997), cited in full
 * below. One asper is the roughness of a 1 kHz tone at 60 dB SPL, fully
 * modulated in amplitude at 70 Hz.
 *
 * References:
 * - P. Daniel, R. Weber, Psychoacoustical roughness: implementation of an
 *   optimized model, Acustica united with Acta Acustica 83 (1997) 113-123: the
 *   model below, after W. Aures (1985).
 * - E. Terhardt, Calculating virtual pitch, Hearing Research 1 (1979): the
 *   slopes of the excitation.
 * - H. Fastl, E. Zwicker, Psychoacoustics: facts and models (2007), ch. 11: the
 *   unit, the measured roughness the tests compare with, the transmission of
 *   the outer and middle ear `a0`.
 * - SQAT (MIT), `Roughness_Daniel1997`, and MoSQITo (Apache-2.0),
 *   `roughness_dw`: where the model and the curves of the paper were read, as
 *   tables of numbers, with SQAT's correction of September 2026 (`g(z)` weighs
 *   the roughness, not its square root). No code is taken from either.
 *
 * Definition, on each frame of `psychoacoustics.ts` (200 ms, every 100 ms):
 *
 * 1. Every component of the spectrum is weighted by `a0`; those under the
 *    threshold in quiet are dropped.
 * 2. 47 channels, one Bark wide, every half Bark. A channel receives the
 *    components of its band as they are, and those outside it lowered by the
 *    slopes of the excitation up to its nearest edge: 27 dB per Bark from
 *    above, `24 + 230/f - 0.2 L` dB per Bark from below.
 * 3. The envelope of each channel, and its mean `h0`. Its movement from 15 Hz
 *    up is weighted by `H(fmod)`, a band-pass that depends on the channel:
 *    highest near 30 Hz in the low channels, near 70 Hz above 1 kHz. The RMS of
 *    what is left, over `h0`, is the modulation depth `m`, at most 1.
 * 4. The correlation `k` of that movement with the one of the channels one Bark
 *    below and above: a modulation counts when neighbours move together. That
 *    is what tells it from noise, whose channels each have their own. A channel
 *    that does not move correlates with none.
 * 5. The roughness of a channel is `g(z) (m k_below k_above)²`, and the
 *    roughness of the frame the sum over the channels, scaled to the asper.
 *
 * Where it departs from Daniel & Weber (1997): the envelope is the magnitude of
 * the analytic signal, not the rectified signal: `|sin|` moves at twice the
 * frequency of the sine, which read as 0.08 asper in a steady 100 Hz tone. The
 * two agree above 250 Hz. `H` is read in five tables, for the channels 1-4,
 * 5-15, 16-20, 21-41 and 42-47, as in the two implementations cited.
 */

import { Analysis, bark, interpolate, inverseFft, type Spectrum, type Table } from './psychoacoustics.js';
import { fft } from './spectrum.js';

const CHANNELS = 47;
/** Length of the transform that gives an envelope: at 5 Hz per bin, 40.96 kHz, the sample rate of Daniel & Weber (1997). */
const SYNTHESIS = 8192;
/** The modulation bins read, 15 to 645 Hz: under them, the 5 and 10 Hz of the window itself; above them `H` is 0. */
const MODULATION_FIRST = 3;
const MODULATION_END = 130;
/** Brings the reference tone to 1 asper. Daniel & Weber (1997) have 0.25. */
const SCALE = 0.2508;
/**
 * The depth of modulation (-120 dB) under which an envelope is still. A channel
 * that holds a single component has none, but for what the rounding of the
 * transforms leaves, near 1e-15: its correlation with a neighbour that does
 * move is a number at random, which would reach the fourth decimal of the
 * roughness and differ from an engine to another.
 */
const STILL = 1e-6;

/** The transmission of the outer and middle ear, dB against Bark. */
const A0: Table = [
    [0.0, 0.0], [10.0, 0.0], [12.0, 1.15], [13.0, 2.31], [14.0, 3.85], [15.0, 5.62], [16.0, 6.92], [16.5, 7.38],
    [17.0, 6.92], [18.0, 4.23], [18.5, 2.31], [19.0, 0.0], [20.0, -1.43], [21.0, -2.59], [21.5, -3.57],
    [22.0, -5.19], [22.5, -7.41], [23.0, -11.3], [23.5, -20.0], [24.0, -40.0], [25.0, -130.0],
];

/** The threshold in quiet, dB SPL against Bark. */
const THRESHOLD: Table = [
    [0.0, 130.0], [0.01, 70.0], [0.17, 60.0], [0.8, 30.0], [1.0, 25.0], [1.5, 20.0], [2.0, 15.0], [3.3, 10.0],
    [4.0, 8.1], [5.0, 6.3], [6.0, 5.0], [8.0, 3.5], [10.0, 2.5], [12.0, 1.7], [13.3, 0.0], [15.0, -2.5],
    [16.0, -4.0], [17.0, -3.7], [18.0, -1.5], [19.0, 1.4], [20.0, 3.8], [21.0, 5.0], [22.0, 7.5], [23.0, 15.0],
    [24.0, 48.0], [24.5, 60.0], [25.0, 130.0],
];

/** The weight `g(z)` of each critical band, at 0, 1, ... 24 Bark: Aures (1985), as Daniel & Weber (1997) use it. */
const G = [
    0.15, 0.26, 0.38, 0.47, 0.54, 0.65, 0.76, 0.83, 0.9, 0.98, 0.98, 0.9, 0.8, 0.7, 0.62, 0.54, 0.49, 0.43,
    0.39, 0.35, 0.3, 0.3, 0.3, 0.3, 0.3,
];

/** The weight of a modulation frequency (Hz) in the channels up to `last`, counted from 1 (Daniel & Weber 1997, figure 2). */
const H: readonly { last: number; curve: Table }[] = [
    {
        last: 4,
        curve: [
            [0.0, 0.0], [17.0, 0.8], [23.0, 0.95], [25.0, 0.975], [32.0, 1.0], [37.0, 0.975], [48.0, 0.9],
            [67.0, 0.8], [90.0, 0.7], [114.0, 0.6], [171.0, 0.4], [206.0, 0.3], [247.0, 0.2], [294.0, 0.1],
            [358.0, 0.0],
        ],
    },
    {
        last: 15,
        curve: [
            [0.0, 0.0], [32.0, 0.8], [43.0, 0.95], [56.0, 1.0], [69.0, 0.975], [92.0, 0.9], [120.0, 0.8],
            [142.0, 0.7], [165.0, 0.6], [231.0, 0.4], [277.0, 0.3], [331.0, 0.2], [397.0, 0.1], [502.0, 0.0],
        ],
    },
    {
        last: 20,
        curve: [
            [0.0, 0.0], [23.5, 0.4], [34.0, 0.6], [47.0, 0.8], [56.0, 0.9], [63.0, 0.95], [79.0, 1.0],
            [100.0, 0.975], [115.0, 0.95], [135.0, 0.9], [159.0, 0.85], [172.0, 0.8], [194.0, 0.7],
            [215.0, 0.6], [244.0, 0.5], [290.0, 0.4], [348.0, 0.3], [415.0, 0.2], [500.0, 0.1], [645.0, 0.0],
        ],
    },
    {
        last: 41,
        curve: [
            [0.0, 0.0], [19.0, 0.4], [44.0, 0.8], [52.5, 0.9], [58.0, 0.95], [75.0, 1.0], [101.5, 0.95],
            [114.5, 0.9], [132.5, 0.85], [143.5, 0.8], [165.5, 0.7], [197.5, 0.6], [241.0, 0.5], [290.0, 0.4],
            [348.0, 0.3], [415.0, 0.2], [500.0, 0.1], [645.0, 0.0],
        ],
    },
    {
        last: 47,
        curve: [
            [0.0, 0.0], [15.0, 0.4], [41.0, 0.8], [49.0, 0.9], [53.0, 0.965], [64.0, 0.99], [71.0, 1.0],
            [88.0, 0.95], [94.0, 0.9], [106.0, 0.85], [115.0, 0.8], [137.0, 0.7], [180.0, 0.6], [238.0, 0.5],
            [290.0, 0.4], [348.0, 0.3], [415.0, 0.2], [500.0, 0.1], [645.0, 0.0],
        ],
    },
];

/** A component of the spectrum above the threshold. */
interface Component {
    bin: number;
    re: number;
    im: number;
    /** Critical-band rate, Bark. */
    z: number;
    /** Level, dB SPL. */
    level: number;
    /** Fall of its excitation above it, dB per Bark. */
    upperSlope: number;
}

function audibleComponents(spectrum: Spectrum): Component[] {
    const components: Component[] = [];
    for (let i = 0; i < spectrum.re.length; i++) {
        const hz = (spectrum.first + i) * spectrum.binHz;
        const z = bark(hz);
        const a0 = Math.pow(10, interpolate(A0, z) / 20);
        const re = a0 * spectrum.re[i];
        const im = a0 * spectrum.im[i];
        const level = 10 * Math.log10(re * re + im * im);
        if (level > interpolate(THRESHOLD, z)) {
            const upperSlope = Math.max(24 + 230 / hz - 0.2 * level, 0);
            components.push({ bin: spectrum.first + i, re, im, z, level, upperSlope });
        }
    }
    return components;
}

/** The movement of one channel's envelope, weighted by `H`. */
interface Movement {
    /** The modulation depth, 0 to 1: the RMS of the movement over the mean of the envelope. */
    depth: number;
    /** The mean square of the movement, 0 when the envelope is still. */
    power: number;
    /** Its transform on the modulation bins. */
    re: Float64Array;
    im: Float64Array;
}

/** The movement of `channel`: `sum` is that of its envelope, `x` and `y` give twice its transform at bin k. */
function movementOf(channel: number, sum: number, binHz: number, x: (k: number) => number, y: (k: number) => number): Movement {
    const { curve } = H.find((h) => channel <= h.last)!;
    const re = new Float64Array(MODULATION_END - MODULATION_FIRST);
    const im = new Float64Array(re.length);
    let power = 0;
    for (let i = 0; i < re.length; i++) {
        const k = MODULATION_FIRST + i;
        const weight = interpolate(curve, k * binHz) / (2 * SYNTHESIS);
        re[i] = weight * x(k);
        im[i] = weight * y(k);
        power += 2 * (re[i] * re[i] + im[i] * im[i]);
    }
    const mean = sum / SYNTHESIS;
    const depth = mean > 0 ? Math.min(Math.sqrt(power) / mean, 1) : 0;
    return depth < STILL ? { depth: 0, power: 0, re, im } : { depth, power, re, im };
}

/** The correlation coefficient of two movements, 0 when one is still. */
function correlation(a: Movement, b: Movement): number {
    const norm = Math.sqrt(a.power * b.power);
    if (norm <= 0) return 0;
    let re = 0;
    let im = 0;
    for (let i = 0; i < a.re.length; i++) {
        re += a.re[i] * b.re[i];
        im += a.im[i] * b.im[i];
    }
    return (2 * (re + im)) / norm;
}

/** The envelope of `channel` (counted from 1) over one frame. */
function envelope(components: Component[], channel: number): Float64Array {
    const lower = channel / 2 - 0.5;
    const upper = channel / 2 + 0.5;
    const lowerThreshold = interpolate(THRESHOLD, lower);
    const upperThreshold = interpolate(THRESHOLD, upper);
    const re = new Float64Array(SYNTHESIS);
    const im = new Float64Array(SYNTHESIS);
    for (const c of components) {
        let fall = 0;
        let threshold = -Infinity;
        if (c.z > upper) {
            fall = 27 * (c.z - upper);
            threshold = upperThreshold;
        } else if (c.z < lower) {
            fall = c.upperSlope * (lower - c.z);
            threshold = lowerThreshold;
        }
        if (c.level - fall > threshold) {
            const gain = Math.pow(10, -fall / 20);
            re[c.bin] = gain * c.re;
            im[c.bin] = gain * c.im;
        }
    }
    // only positive frequencies: the inverse transform is the analytic signal
    inverseFft(re, im);
    for (let i = 0; i < SYNTHESIS; i++) re[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
    return re;
}

/** The roughness of one frame (Daniel & Weber 1997), null when nothing in it is audible. */
function frameRoughness(spectrum: Spectrum): number | null {
    const components = audibleComponents(spectrum);
    if (components.length === 0) return null;
    // two channels per transform: a real envelope in each part
    const movements: Movement[] = [];
    for (let channel = 1; channel <= CHANNELS; channel += 2) {
        const re = envelope(components, channel);
        const im = channel < CHANNELS ? envelope(components, channel + 1) : new Float64Array(SYNTHESIS);
        fft(re, im);
        const n = SYNTHESIS;
        movements.push(movementOf(channel, re[0], spectrum.binHz, (k) => re[k] + re[n - k], (k) => im[k] - im[n - k]));
        if (channel < CHANNELS) {
            movements.push(movementOf(channel + 1, im[0], spectrum.binHz, (k) => im[k] + im[n - k], (k) => re[n - k] - re[k]));
        }
    }
    // together[i]: the channels i and i + 2, one Bark apart
    const together: number[] = [];
    for (let i = 0; i + 2 < CHANNELS; i++) together.push(correlation(movements[i], movements[i + 2]));
    let sum = 0;
    movements.forEach((movement, i) => {
        const below = i >= 2 ? together[i - 2] : 1;
        const above = i < together.length ? together[i] : 1;
        const z = (i + 1) / 2;
        const low = Math.floor(z);
        const weight = G[low] + (G[low + 1] - G[low]) * (z - low);
        sum += weight * (movement.depth * below * above) ** 2;
    });
    return SCALE * sum;
}

/**
 * The roughness of `signal` at `sr`, asper, by the published definition of
 * Daniel & Weber (1997): the mean over its frames, an inaudible one counting 0;
 * `NaN` when none is audible or `signal` is shorter than one. A signal of RMS 1
 * is heard at `spl` dB SPL.
 */
export function roughness(signal: Float64Array, sr: number, spl: number): number {
    let total = 0;
    let frames = 0;
    let audible = false;
    for (const spectrum of new Analysis(sr, spl).frames(signal)) {
        frames++;
        const value = frameRoughness(spectrum);
        if (value !== null) {
            audible = true;
            total += value;
        }
    }
    return audible ? total / frames : NaN;
}
