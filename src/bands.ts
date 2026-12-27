/**
 * Bands: the level in one (`--describe band:HZ`) and how long it rings
 * (`--describe t60:HZ`). A port of faust-rs's `probe/bands.rs`.
 *
 * The bands are those of IEC 61260-1:2014, named by their nominal frequency,
 * 20 Hz to 20 kHz: `1250` is centred on `1000 * 10^(1/10)` = 1258.9 Hz. A band
 * goes from its centre over `10^(1/20)` to its centre times it, so that the
 * bands touch and the powers of all of them add up to that of the sound.
 * `LO-HI` is any other band, by its exact edges (`2000-5000`); its centre is
 * `sqrt(LO HI)`.
 *
 * The level is the mean square of the sound in the band, dB: a full-scale sine
 * reads -3.01 dB in its band. It is read on power spectra of a periodic Hann
 * window, hop half of it, the transform being the shortest power of two that
 * puts 4 bins in the band (17 to 35 ms at 1 kHz, 0.17 to 0.35 s at 100 Hz). A
 * bin that crosses an edge counts for its share on each side. For `LO-HI`, the 4
 * bins are in the narrower of the band and of the third octave that starts at
 * `LO`: a wide band also needs a lower edge as sharp.
 *
 * The decay is the reverberation time of ISO 3382, T30: the energy left after
 * each instant (M. R. Schroeder's backward integration, JASA 37, 1965), from
 * the loudest frame on; a line is fitted to its level between -5 and -35 dB,
 * and the time is what that line takes to fall by 60 dB. `NaN` when the last
 * tenth of the sound is not 50 dB below its loudest frame: it still rings, or
 * is held, and the energy after the window's end is missing from the integral.
 *
 * The band of a decay is taken by the magnitude of the third-order Butterworth
 * band-pass of the standard, `1 / sqrt(1 + (Q (f/fm - fm/f))^6)`, without its
 * phase, over a spectrum padded with as many zeros. The filter rings too: a
 * time shorter than about `16 / (0.23 HZ)` s (70 ms at 1 kHz) is the filter's
 * as much as the sound's.
 */

import { displayF64 } from './number.js';
import { fft, nextPowerOfTwo } from './spectrum.js';

/** The nominal frequencies of the bands, Hz. */
export const NOMINAL: readonly number[] = [
    20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
    4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000,
];
/** Those from 100 Hz to 10 kHz, which `bands` stands for. */
export const USUAL: readonly number[] = NOMINAL.slice(7, 28);
/** The place of 1 kHz in `NOMINAL`. */
const REFERENCE = 17;
/** The fewest bins in a band. */
const BINS = 4;
/** How far below the loudest frame the end of a decay must be, dB. */
const FALL = 50;

/** A band: the nominal frequency of a third-octave one, or two edges, Hz. */
export type Band = number | readonly [number, number];

/** `1000`, `2000-5000`. */
export function bandName(band: Band): string {
    return typeof band === 'number' ? displayF64(band) : band.map(displayF64).join('-');
}

/** The exact centre of a band. */
export function centre(hz: Band): number {
    if (typeof hz !== 'number') return Math.sqrt(hz[0] * hz[1]);
    const place = Math.max(NOMINAL.indexOf(hz), 0);
    return 1000 * Math.pow(10, (place - REFERENCE) / 10);
}

/** The edges of a band, Hz. */
export function edges(hz: Band): [number, number] {
    if (typeof hz !== 'number') return [hz[0], hz[1]];
    const half = Math.pow(10, 0.05);
    return [centre(hz) / half, centre(hz) * half];
}

/** The transform that reads the band `hz`, and so the fewest samples it needs. */
export function transform(hz: Band, sr: number): number {
    const [low, high] = edges(hz);
    const width = typeof hz === 'number' ? high - low : Math.min(high - low, low * (Math.pow(10, 0.1) - 1));
    return nextPowerOfTwo(Math.ceil((BINS * sr) / width));
}

/**
 * The part of `power`, one value per bin of a transform of `n` samples, that
 * lies between the two frequencies, Hz.
 */
export function within(power: Float64Array, n: number, sr: number, [from, to]: [number, number]): number {
    const low = (from * n) / sr;
    const high = (to * n) / sr;
    let sum = 0;
    for (let k = 0; k < power.length; k++) {
        const share = Math.min(k + 0.5, high) - Math.max(k - 0.5, low);
        if (share > 0) sum += share * power[k];
    }
    return sum;
}

/** The mean square of `signal` in the band `hz`. */
export function power(signal: Float64Array, sr: number, hz: Band): number {
    const n = transform(hz, sr);
    const hann = new Float64Array(n);
    for (let i = 0; i < n; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    const sums = new Float64Array(n / 2);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    let frames = 0;
    for (let start = 0; start + n <= signal.length; start += n / 2) {
        for (let i = 0; i < n; i++) {
            re[i] = hann[i] * signal[start + i];
            im[i] = 0;
        }
        fft(re, im);
        for (let k = 0; k < n / 2; k++) sums[k] += re[k] * re[k] + im[k] * im[k];
        frames++;
    }
    // the square of the window sums to 3n/8
    const scale = 2 / (n * n * 0.375 * frames);
    return scale * within(sums, n, sr, edges(hz));
}

/** `signal` through the band `hz`. */
export function filter(signal: Float64Array, sr: number, hz: Band): Float64Array {
    const n = nextPowerOfTwo(2 * signal.length);
    const re = new Float64Array(n);
    re.set(signal);
    const im = new Float64Array(n);
    fft(re, im);
    const middle = centre(hz);
    const [low, high] = edges(hz);
    const quality = middle / (high - low);
    // a real and even gain: the inverse is a second forward transform, of the
    // conjugate; twice the positive frequencies stand for both
    for (let k = 0; k < n; k++) {
        let gain = 0;
        if (k > 0 && k < n / 2) {
            const f = (k * sr) / n;
            const x = quality * (f / middle - middle / f);
            const cube = x * x * x;
            gain = 2 / (n * Math.sqrt(1 + cube * cube));
        }
        re[k] *= gain;
        im[k] *= -gain;
    }
    fft(re, im);
    return re.slice(0, signal.length);
}

/** The energy of `x[from..to]`. */
function energy(x: Float64Array, from: number, to: number): number {
    let sum = 0;
    for (let i = from; i < to; i++) sum += x[i] * x[i];
    return sum;
}

/**
 * How long `signal` takes to fall by 60 dB, seconds, by the T30 of ISO 3382,
 * from its loudest frame of `hop` samples; `NaN` when it does not fall enough.
 */
export function t60(signal: Float64Array, sr: number, hop: number): number {
    let start = 0;
    let peak = 0;
    for (let from = 0; from + hop <= signal.length; from += hop) {
        const mean = energy(signal, from, from + hop) / hop;
        if (mean > peak) {
            start = from;
            peak = mean;
        }
    }
    const length = signal.length - start;
    const tail = Math.min(Math.max(Math.floor(length / 10), 1), length);
    const left = energy(signal, signal.length - tail, signal.length) / tail;
    if (!(peak > 0 && left <= peak * Math.pow(10, -FALL / 10))) return NaN;
    // the energy from each sample to the end
    const after = signal.slice(start);
    let sum = 0;
    for (let i = length - 1; i >= 0; i--) {
        sum += after[i] * after[i];
        after[i] = sum;
    }
    // the line through its level from -5 to -35 dB
    let [n, st, sl, stt, stl] = [0, 0, 0, 0, 0];
    let first = -1;
    for (let i = 0; i < length; i++) {
        const level = 10 * Math.log10(after[i] / sum);
        if (level > -5) continue;
        if (level < -35) break;
        if (first < 0) first = i;
        const t = i - first;
        n++;
        st += t;
        sl += level;
        stt += t * t;
        stl += t * level;
    }
    const slope = (n * stl - st * sl) / (n * stt - st * st);
    return n >= 2 && slope < 0 ? -60 / slope / sr : NaN;
}
