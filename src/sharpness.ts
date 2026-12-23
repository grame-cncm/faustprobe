/**
 * `sharpness`: how much of a sound's loudness lies high, in acum. A port of
 * faust-rs's `probe/sharpness.rs`.
 *
 * One acum is the sharpness of a band of noise one critical band wide around
 * 1 kHz, at 60 dB SPL.
 *
 * References:
 * - DIN 45692:2009, Measurement technique for the simulation of the auditory
 *   sensation of sharpness: the weighting below, and the 41 test sounds of its
 *   tables A.2 and A.3, which the tests synthesize.
 * - ISO 532-1:2017, Methods for calculating loudness - Part 1: Zwicker method,
 *   stationary sounds in a free field: the specific loudness, and its tables,
 *   after the program of E. Zwicker, H. Fastl, U. Widmann, K. Kurakata,
 *   S. Kuwano, S. Namba, Program for calculating loudness according to DIN
 *   45631, J. Acoust. Soc. Japan (E) 12 (1991).
 * - MoSQITo (Apache-2.0), `loudness_zwst`, and SQAT, `Sharpness_DIN45692`: where
 *   the tables of the two standards were read, as numbers. No code is taken
 *   from either.
 *
 * Definition, on each frame of `psychoacoustics.ts` (200 ms, every 100 ms):
 *
 * 1. The levels of the 28 third-octave bands from 25 Hz to 12.5 kHz, from the
 *    power of the bins through the response of the filters of ISO 532-1
 *    (third-order Butterworth band-passes designed at 48 kHz).
 * 2. The specific loudness `N'(z)`, sone per Bark every 0.1 Bark up to 24, and
 *    its integral, the loudness `N`: ISO 532-1.
 * 3. `S = 0.11 ∫ N'(z) g(z) z dz / N`, with `g(z) = 1` up to 15.8 Bark (3.1 kHz)
 *    and `0.15 exp(0.42 (z - 15.8)) + 0.85` above: DIN 45692.
 *
 * The two integrals are summed over the frames before the division, so that a
 * frame counts by its loudness and the silence after a note not at all.
 *
 * The standard measures stationary sounds; here each frame is taken for one. It
 * allows 5 % on its test sounds: this is within 4 % on all of them.
 */

import { Analysis, NOISE_BANDWIDTH, type Spectrum } from './psychoacoustics.js';

/** The third-octave bands, 25 Hz to 12.5 kHz. */
const BANDS = 28;
/** The bands up to 250 Hz, which three critical bands gather. */
const LOW_BANDS = 11;
/** The critical bands of the method, the last one empty. */
const CRITICAL_BANDS = 21;
/** Samples of the specific loudness: every 0.1 Bark up to 24. */
const PATTERN = 240;
/** Brings the reference sound to 1 acum: DIN 45692 leaves it between 0.105 and 0.115. */
const SCALE = 0.11;
/** The sample rate at which ISO 532-1 gives its filters. */
const FILTER_RATE = 48000;

/** Upper limits of the ranges of level of `LOW_CORRECTION`, dB. */
const LOW_RANGES = [45.0, 55.0, 65.0, 71.0, 80.0, 90.0, 100.0, 120.0];

/** Correction of the low bands after the equal-loudness contours, dB, by range of level. */
const LOW_CORRECTION = [
    [-32.0, -24.0, -16.0, -10.0, -5.0, 0.0, -7.0, -3.0, 0.0, -2.0, 0.0],
    [-29.0, -22.0, -15.0, -10.0, -4.0, 0.0, -7.0, -2.0, 0.0, -2.0, 0.0],
    [-27.0, -19.0, -14.0, -9.0, -4.0, 0.0, -6.0, -2.0, 0.0, -2.0, 0.0],
    [-25.0, -17.0, -12.0, -9.0, -3.0, 0.0, -5.0, -2.0, 0.0, -2.0, 0.0],
    [-23.0, -16.0, -11.0, -7.0, -3.0, 0.0, -4.0, -1.0, 0.0, -1.0, 0.0],
    [-20.0, -14.0, -10.0, -6.0, -3.0, 0.0, -4.0, -1.0, 0.0, -1.0, 0.0],
    [-18.0, -12.0, -9.0, -6.0, -2.0, 0.0, -3.0, -1.0, 0.0, -1.0, 0.0],
    [-15.0, -10.0, -8.0, -4.0, -2.0, 0.0, -3.0, -1.0, 0.0, -1.0, 0.0],
];

/**
 * Per critical band: its level at the threshold in quiet, the transmission of
 * the ear in a free field, and what brings the level of its third-octave band
 * to the level of the critical band, all in dB.
 */
const CRITICAL = [
    [30.0, 0.0, -0.25], [18.0, 0.0, -0.6], [12.0, 0.0, -0.8], [8.0, 0.0, -0.8], [7.0, 0.0, -0.5],
    [6.0, 0.0, 0.0], [5.0, 0.0, 0.5], [4.0, 0.0, 1.1], [3.0, 0.0, 1.5], [3.0, 0.0, 1.7], [3.0, -0.5, 1.8],
    [3.0, -1.6, 1.8], [3.0, -3.2, 1.7], [3.0, -5.4, 1.6], [3.0, -5.6, 1.4], [3.0, -4.0, 1.2], [3.0, -1.5, 0.8],
    [3.0, 2.0, 0.5], [3.0, 5.0, 0.0], [3.0, 12.0, -0.5],
];

/** Upper edges of the critical bands, Bark. */
const EDGES = [
    0.9, 1.8, 2.8, 3.5, 4.4, 5.4, 6.6, 7.9, 9.2, 10.6, 12.3, 13.8, 15.2, 16.7, 18.1, 19.3, 20.6, 21.8, 22.7,
    23.6, 24.0,
];

/** Lower limits of the ranges of specific loudness of `FALLS`, sone/Bark. */
const FALL_RANGES = [
    21.5, 18.0, 15.1, 11.5, 9.0, 6.1, 4.4, 3.1, 2.13, 1.36, 0.82, 0.42, 0.3, 0.22, 0.15, 0.1, 0.035, 0.0,
];

/**
 * How fast the specific loudness falls above a critical band, sone/Bark per
 * Bark, by range of specific loudness and by band from the second to the ninth,
 * which stands for those above it.
 */
const FALLS = [
    [13.0, 8.2, 6.3, 5.5, 5.5, 5.5, 5.5, 5.5],
    [9.0, 7.5, 6.0, 5.1, 4.5, 4.5, 4.5, 4.5],
    [7.8, 6.7, 5.6, 4.9, 4.4, 3.9, 3.9, 3.9],
    [6.2, 5.4, 4.6, 4.0, 3.5, 3.2, 3.2, 3.2],
    [4.5, 3.8, 3.6, 3.2, 2.9, 2.7, 2.7, 2.7],
    [3.7, 3.0, 2.8, 2.35, 2.2, 2.2, 2.2, 2.2],
    [2.9, 2.3, 2.1, 1.9, 1.8, 1.7, 1.7, 1.7],
    [2.4, 1.7, 1.5, 1.35, 1.3, 1.3, 1.3, 1.3],
    [1.95, 1.45, 1.3, 1.15, 1.1, 1.1, 1.1, 1.1],
    [1.5, 1.2, 0.94, 0.86, 0.82, 0.82, 0.82, 0.82],
    [0.72, 0.67, 0.64, 0.63, 0.62, 0.62, 0.62, 0.62],
    [0.59, 0.53, 0.51, 0.5, 0.42, 0.42, 0.42, 0.42],
    [0.4, 0.33, 0.26, 0.24, 0.24, 0.22, 0.22, 0.22],
    [0.27, 0.21, 0.2, 0.18, 0.17, 0.17, 0.17, 0.17],
    [0.16, 0.15, 0.14, 0.12, 0.11, 0.11, 0.11, 0.11],
    [0.12, 0.11, 0.1, 0.08, 0.08, 0.08, 0.08, 0.08],
    [0.09, 0.08, 0.07, 0.06, 0.06, 0.06, 0.06, 0.05],
    [0.06, 0.05, 0.03, 0.02, 0.02, 0.02, 0.02, 0.02],
];

/** The power response of each third-octave filter on the bins of `spectrum`. */
export function filterResponses(spectrum: Spectrum): Float64Array[] {
    // the bilinear transform's frequency axis
    const warp = (hz: number) => Math.tan((Math.PI * hz) / FILTER_RATE);
    return Array.from({ length: BANDS }, (_, band) => {
        const centre = Math.pow(10, (band + 14) / 10);
        const low = warp(centre * Math.pow(10, -0.05));
        const high = warp(centre * Math.pow(10, 0.05));
        const product = low * high;
        const width = high - low;
        return Float64Array.from(spectrum.re, (_, i) => {
            const w = warp((spectrum.first + i) * spectrum.binHz);
            const cube = ((w * w - product) / (width * w)) ** 3;
            return 1 / (1 + cube * cube);
        });
    });
}

/** The levels of the third-octave bands, dB SPL. */
export function bandLevels(spectrum: Spectrum, responses: Float64Array[]): number[] {
    return responses.map((response) => {
        let power = 0;
        for (let i = 0; i < response.length; i++) {
            power += response[i] * (spectrum.re[i] * spectrum.re[i] + spectrum.im[i] * spectrum.im[i]);
        }
        return 10 * Math.log10(power / NOISE_BANDWIDTH);
    });
}

/** The loudness of each critical band without what its neighbours spread over it, sone/Bark. */
function coreLoudness(levels: number[]): number[] {
    // the bands up to 250 Hz, corrected, then gathered into three critical bands
    const gathered = [0, 0, 0];
    for (let band = 0; band < LOW_BANDS; band++) {
        const range = LOW_RANGES.findIndex((top, r) => levels[band] <= top - LOW_CORRECTION[r][band]);
        const correction = range < 0 ? 0 : LOW_CORRECTION[range][band];
        gathered[band < 6 ? 0 : band < 9 ? 1 : 2] += Math.pow(10, (levels[band] + correction) / 10);
    }
    const bands = [...gathered.map((power) => 10 * Math.log10(power)), ...levels.slice(LOW_BANDS)];
    const core = new Array<number>(CRITICAL_BANDS).fill(0);
    CRITICAL.forEach(([threshold, ear, width], band) => {
        const level = bands[band] - ear;
        if (level > threshold) {
            const over = Math.pow(10, (level - width - threshold) / 10);
            const value = 0.0635 * Math.pow(10, 0.025 * threshold) * (Math.pow(0.75 + 0.25 * over, 0.25) - 1);
            core[band] = Math.max(value, 0);
        }
    });
    // the threshold falls steeply within the lowest band
    core[0] *= Math.min(0.4 + 0.32 * Math.pow(core[0], 0.2), 1);
    return core;
}

/** The specific loudness of a frame. */
export interface SpecificLoudness {
    /** Its integral, the loudness, sone. */
    total: number;
    /** Its values at 0.1, 0.2, ... 24 Bark, sone/Bark. */
    pattern: number[];
}

/**
 * The specific loudness of ISO 532-1 from the third-octave `levels`: each core
 * loudness is spread above its band, `N'` rising at once to a louder band, and
 * falling to a softer one by the slopes of `FALLS`.
 */
export function specificLoudness(levels: number[]): SpecificLoudness {
    const pattern: number[] = [];
    let total = 0;
    let value = 0;
    let z = 0;
    coreLoudness(levels).forEach((core, band) => {
        const edge = EDGES[band];
        while (z < edge) {
            let fall = 0;
            let floor = core;
            if (value <= core) {
                value = core;
            } else {
                // the first range whose lower limit is under the value
                const range = FALL_RANGES.findIndex((limit) => limit < value);
                fall = FALLS[range][Math.min(Math.max(band - 1, 0), 7)];
                floor = Math.max(FALL_RANGES[range], core);
            }
            // to the edge of the band, or to where the value reaches the floor of its range; a
            // flat stretch goes to the edge
            let next = edge;
            let end = value - fall * (edge - z);
            if (fall > 0 && z + (value - floor) / fall < edge) {
                next = z + (value - floor) / fall;
                end = floor;
            }
            while (pattern.length < PATTERN) {
                const at = (pattern.length + 1) * 0.1;
                if (at > next + 1e-9) break;
                pattern.push(value - fall * (at - z));
            }
            total += ((value + end) / 2) * (next - z);
            value = end;
            z = next;
        }
    });
    return { total, pattern };
}

/** `∫ N'(z) g(z) z dz` of DIN 45692. */
export function weightedMoment(specific: SpecificLoudness): number {
    let sum = 0;
    specific.pattern.forEach((value, i) => {
        const z = (i + 1) * 0.1;
        const g = z > 15.8 ? 0.15 * Math.exp(0.42 * (z - 15.8)) + 0.85 : 1;
        sum += value * g * z * 0.1;
    });
    return sum;
}

/** The sharpness, acum, of a weighted moment and a loudness; `NaN` without loudness. */
export function acum(moment: number, loudness: number): number {
    return loudness > 0 ? (SCALE * moment) / loudness : NaN;
}

/**
 * The sharpness of `signal` at `sr`, acum; `NaN` when it has no loudness or is
 * shorter than a frame. A signal of RMS 1 is heard at `spl` dB SPL.
 */
export function sharpness(signal: Float64Array, sr: number, spl: number): number {
    let responses: Float64Array[] | null = null;
    let loudness = 0;
    let moment = 0;
    for (const spectrum of new Analysis(sr, spl).frames(signal)) {
        responses ??= filterResponses(spectrum);
        const specific = specificLoudness(bandLevels(spectrum, responses));
        loudness += specific.total;
        moment += weightedMoment(specific);
    }
    return acum(moment, loudness);
}
