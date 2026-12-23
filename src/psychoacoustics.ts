/**
 * What `roughness` and `sharpness` share: the frames they analyse, the sound
 * pressure level a sample stands for, the critical-band rate. A port of
 * faust-rs's `probe/psychoacoustics.rs`.
 *
 * Level: hearing depends on it and a render has none, 0 dBFS being as loud as
 * the listener sets it. A signal whose RMS is 1 is taken to be `spl` dB SPL
 * (`--describe-spl`, default `DEFAULT_SPL`, which reads a sample as a pressure
 * in pascals). `loudness` says where a render lies: at -20 dBFS it is heard at
 * 74 dB.
 *
 * Frames: 200 ms, every 100 ms, Blackman window (Daniel & Weber 1997), whatever
 * the sample rate: bins are 5 Hz apart at every rate, so that neither the
 * resolution nor the result depends on it. A frame is therefore not a power of
 * two, and its transform goes through `fft` by Bluestein's chirp algorithm
 * (L. Bluestein, A linear filtering approach to the computation of discrete
 * Fourier transform, 1970). Bins from 20 Hz to 20 kHz are kept: what lies
 * outside is not heard.
 */

import { fft, nextPowerOfTwo } from './spectrum.js';

/** Length of a frame, seconds. */
export const FRAME_SECONDS = 0.2;
/** The sound pressure level of a signal whose RMS is 1, dB: 1 Pa. */
export const DEFAULT_SPL = 94;
/** The equivalent noise bandwidth of the periodic Blackman window, bins: dividing a sum of `|X|²` by it gives a power. */
export const NOISE_BANDWIDTH = 3046 / 1764;

const LOWEST_HZ = 20;
const HIGHEST_HZ = 20000;

/** Samples of a frame at `sr`, at least one. */
export function frameSamples(sr: number): number {
    return Math.max(Math.round(FRAME_SECONDS * sr), 1);
}

/**
 * Critical-band rate of `hz`, Bark (Zwicker & Terhardt, Analytical expressions
 * for critical-band rate and critical bandwidth as a function of frequency,
 * J. Acoust. Soc. Am. 68, 1980).
 */
export function bark(hz: number): number {
    const khz = hz / 1000;
    return 13 * Math.atan(0.76 * khz) + 3.5 * Math.atan((khz / 7.5) ** 2);
}

/** Abscissas, ascending, and their values. */
export type Table = readonly (readonly [number, number])[];

/** `table` at `x`, linear between its points, its end values beyond them. */
export function interpolate(table: Table, x: number): number {
    let after = 0;
    while (after < table.length && table[after][0] <= x) after++;
    if (after === 0) return table[0][1];
    const [x0, y0] = table[after - 1];
    if (after === table.length) return y0;
    const [x1, y1] = table[after];
    return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
}

/** The spectrum of one frame, scaled so that a sinusoid of `L` dB SPL on a bin has `10 log10(re² + im²) = L` there. */
export interface Spectrum {
    /** Distance between bins, Hz: 5 when a frame is a whole number of samples. */
    binHz: number;
    /** The bin of `re[0]` and `im[0]`. */
    first: number;
    re: Float64Array;
    im: Float64Array;
}

/** The inverse of `fft`, without its `1/n`: exchanging the real and imaginary parts conjugates the transform. */
export function inverseFft(re: Float64Array, im: Float64Array): void {
    fft(im, re);
}

/** The frames of a signal at one sample rate. */
export class Analysis {
    private readonly length: number;
    private readonly first: number;
    private readonly end: number;
    private readonly binHz: number;
    /** The Blackman window, times the scale of `Spectrum`. */
    private readonly window: Float64Array;
    /** `exp(-iπ n²/N)`. */
    private readonly chirpRe: Float64Array;
    private readonly chirpIm: Float64Array;
    /** The transform of the conjugate chirp, which the frames are convolved with. */
    private readonly kernelRe: Float64Array;
    private readonly kernelIm: Float64Array;

    /** Frames at `sr`, a signal of RMS 1 being `spl` dB SPL. */
    constructor(sr: number, spl: number) {
        const n = frameSamples(sr);
        this.length = n;
        this.binHz = sr / n;
        this.first = Math.ceil(LOWEST_HZ / this.binHz);
        const last = Math.min(Math.floor(HIGHEST_HZ / this.binHz), Math.ceil(n / 2) - 1);
        this.end = Math.max(last + 1, this.first);
        // a sinusoid of amplitude A on a bin gives A·N·0.42/2; its RMS is A/√2
        const scale = (Math.pow(10, spl / 20) * Math.SQRT2) / (n * 0.42);
        this.window = Float64Array.from({ length: n }, (_, i) => {
            const phase = (2 * Math.PI * i) / n;
            return scale * (0.42 - 0.5 * Math.cos(phase) + 0.08 * Math.cos(2 * phase));
        });
        // n² reduced modulo 2N before it becomes an angle
        const angle = (i: number) => (-Math.PI * ((i * i) % (2 * n))) / n;
        const chirps = Math.max(n, this.end);
        this.chirpRe = Float64Array.from({ length: chirps }, (_, i) => Math.cos(angle(i)));
        this.chirpIm = Float64Array.from({ length: chirps }, (_, i) => Math.sin(angle(i)));
        const size = nextPowerOfTwo(n + this.end);
        this.kernelRe = new Float64Array(size);
        this.kernelIm = new Float64Array(size);
        for (let i = 0; i < chirps; i++) {
            if (i < this.end) {
                this.kernelRe[i] = this.chirpRe[i];
                this.kernelIm[i] = -this.chirpIm[i];
            }
            if (i >= 1 && i < n) {
                this.kernelRe[size - i] = this.chirpRe[i];
                this.kernelIm[size - i] = -this.chirpIm[i];
            }
        }
        fft(this.kernelRe, this.kernelIm);
    }

    /** The spectra of the frames lying wholly within `signal`, the first one at its start. */
    *frames(signal: Float64Array): Generator<Spectrum> {
        const hop = Math.max(Math.floor(this.length / 2), 1);
        for (let start = 0; start + this.length <= signal.length; start += hop) {
            yield this.spectrum(signal.subarray(start, start + this.length));
        }
    }

    private spectrum(frame: Float64Array): Spectrum {
        const { chirpRe, chirpIm, kernelRe, kernelIm, first, end } = this;
        const size = kernelRe.length;
        const re = new Float64Array(size);
        const im = new Float64Array(size);
        for (let i = 0; i < frame.length; i++) {
            const x = frame[i] * this.window[i];
            re[i] = x * chirpRe[i];
            im[i] = x * chirpIm[i];
        }
        fft(re, im);
        for (let i = 0; i < size; i++) {
            const a = re[i];
            const b = im[i];
            re[i] = a * kernelRe[i] - b * kernelIm[i];
            im[i] = a * kernelIm[i] + b * kernelRe[i];
        }
        inverseFft(re, im);
        const bins = end - first;
        const out = { binHz: this.binHz, first, re: new Float64Array(bins), im: new Float64Array(bins) };
        for (let i = 0; i < bins; i++) {
            const k = first + i;
            out.re[i] = (re[k] * chirpRe[k] - im[k] * chirpIm[k]) / size;
            out.im[i] = (re[k] * chirpIm[k] + im[k] * chirpRe[k]) / size;
        }
        return out;
    }
}
