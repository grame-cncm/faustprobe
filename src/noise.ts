/**
 * What a pitched sound holds beside its partials: `--describe noise` and
 * `--describe noise-band:HZ`. A port of faust-rs's `probe/noise.rs`.
 *
 * Power spectra of `n` samples, a power of two that holds 16 periods of the
 * pitch asked, hop `n/2`, four-term Blackman-Harris window (F. J. Harris, *On
 * the use of windows for harmonic analysis with the discrete Fourier
 * transform*, Proc. IEEE 66, 1978: sidelobes under -92 dB). The pitch played at
 * the middle of each is that of `pitch.ts`, or the one asked where none is clear
 * within 120 cents.
 *
 * The spectrum is cut into one stretch per harmonic of that pitch, half the
 * pitch on each side. The strongest bin within an eighth of the pitch of the
 * harmonic's place is a partial when it is more than 5 times (7 dB) the mean of
 * the bins farther than 5 from it. The partial is then that bin and 5 on each
 * side, under which the noise is that mean; all the rest is noise. What lies
 * under half the pitch is noise too, but for the constant.
 *
 * - `noise`: the noise over the whole sound, dB: -20 for a noise 20 dB below the
 *   rest, 0 for a sound that has no partials there, `NaN` for a silence.
 * - `noise-band:HZ`: the level of that noise in a third-octave band, dB as
 *   `band:HZ` counts it: the difference of the two is what the partials rise
 *   above it.
 *
 * What is not at a harmonic is noise: breath, bow and hiss, but also aliasing,
 * the partials of a bell, a second note, and what a fast vibrato or a decay
 * spreads beyond 5 bins. A steady stretch reads best. A pure tone reads under
 * -75 dB, and white noise alone 0 dB within 0.5. A lone tone between two
 * partials reads up to 5 dB high: what is under them is guessed from it.
 */

import * as bands from './bands.js';
import * as pitch from './pitch.js';
import { blackmanHarris, fft, nextPowerOfTwo } from './spectrum.js';

/** The fewest periods, and so of bins between two partials. */
const PERIODS = 16;
/** Bins of a partial on each side of its strongest. */
const LOBE = 5;
/** How many times the mean of the others the strongest bin of a partial is. */
const PARTIAL = 5;
/** The bins that hold a constant. */
const CONSTANT = 4;

/** The mean square under which a sound is silent (-120 dBFS): there is nothing to compare. */
export const SILENT = 1e-12;

/** The transform for the pitch `asked`, and for `band`. */
function transform(asked: number, band: bands.Band | null, sr: number): number {
    const periods = Math.ceil((PERIODS * sr) / asked);
    const n = nextPowerOfTwo(Math.max(periods, pitch.shortest([asked], sr) ?? 1));
    return band === null ? n : Math.max(n, bands.transform(band, sr));
}

/**
 * The fewest samples a stretch needs for one spectrum at every pitch of
 * `asked`; null when none of them is followed.
 */
export function shortest(asked: ArrayLike<number>, band: bands.Band | null, sr: number): number | null {
    let longest: number | null = null;
    let last = NaN;
    for (let i = 0; i < asked.length; i++) {
        // a track repeats its pitch
        if (asked[i] === last) continue;
        last = asked[i];
        if (pitch.isFollowed(last)) longest = Math.max(longest ?? 0, transform(last, band, sr));
    }
    return longest;
}

function sumOf(x: Float64Array, from: number, to: number): number {
    let sum = 0;
    for (let i = from; i < to; i++) sum += x[i];
    return sum;
}

/**
 * Splits the spectrum `power` of a sound of pitch `spacing`, in bins: what is
 * left in it is the noise.
 */
function removePartials(power: Float64Array, spacing: number): void {
    const search = Math.trunc(spacing / 8);
    for (let k = 1; ; k++) {
        const place = k * spacing;
        const from = Math.round(place - 0.5 * spacing);
        const to = Math.min(Math.round(place + 0.5 * spacing), power.length);
        const near = Math.round(place);
        if (near >= power.length) return;
        let best = near - search;
        for (let i = best; i <= Math.min(near + search, power.length - 1); i++) if (power[i] > power[best]) best = i;
        const start = Math.max(best - LOBE, from);
        const end = Math.min(best + LOBE + 1, to);
        const others = to - from - (end - start);
        const sum = sumOf(power, from, start) + sumOf(power, end, to);
        const mean = others > 0 ? sum / others : 0;
        if (power[best] > PARTIAL * mean) power.fill(mean, start, end);
    }
}

/** The noise of a stretch. */
export interface Noise {
    /** Its mean square, in the band asked when one is. */
    noise: number;
    /** That of the sound, but for the constant. */
    whole: number;
}

/**
 * The noise of `signal` against `asked`, the pitch asked at each of its samples,
 * over it or in `band`; null when nothing could be read.
 */
export function split(signal: Float64Array, asked: Float64Array, sr: number, band: bands.Band | null): Noise | null {
    let window: Float64Array = new Float64Array(0);
    let squares = 0;
    let noise = 0;
    let whole = 0;
    let frames = 0;
    const hop = pitch.hopSamples(sr);
    let start = 0;
    while (start < signal.length) {
        const hz = asked[start];
        const n = pitch.isFollowed(hz) ? transform(hz, band, sr) : null;
        // a higher pitch after one that has no room may have some
        if (n === null || start + n > signal.length) {
            start += hop;
            continue;
        }
        const x = signal.subarray(start, start + n);
        const want = asked.subarray(start, start + n);
        start += n / 2;
        if (!pitch.isSteady(want)) continue;
        if (window.length !== n) {
            window = blackmanHarris(n);
            squares = window.reduce((sum, w) => sum + w * w, 0);
        }
        const re = x.map((v, i) => v * window[i]);
        const im = new Float64Array(n);
        fft(re, im);
        const power = new Float64Array(n / 2);
        for (let k = CONSTANT; k < n / 2; k++) power[k] = re[k] * re[k] + im[k] * im[k];
        const scale = 2 / (n * squares);
        whole += scale * sumOf(power, 0, power.length);
        removePartials(power, (pitch.atTheMiddle(x, want, sr) * n) / sr);
        noise += scale * (band === null ? sumOf(power, 0, power.length) : bands.within(power, n, sr, bands.edges(band)));
        frames++;
    }
    return frames > 0 ? { noise: noise / frames, whole: whole / frames } : null;
}
