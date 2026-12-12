/**
 * The frequency response of a linear program from its impulse response, and
 * the checks that it has one (`--freqresp`).
 */

import type { Samples } from './compare.js';
import { displayF64 } from './number.js';
import { parseRustF64 } from './render.js';

export interface Grid {
    points: number;
    fmin: number;
    fmax: number;
}

export const DEFAULT_FMIN = 20;

/** Parses `N` or `N:FMIN:FMAX`. */
export function parseGrid(spec: string, sampleRate: number): Grid {
    const nyquist = sampleRate / 2;
    const fields = spec.split(':');
    const points = /^\+?\d+$/.test(fields[0]) ? parseInt(fields[0], 10) : 0;
    if (!(points > 0)) throw new Error(`--freqresp \`${spec}\`: \`${fields[0]}\` is not a number of frequencies`);
    let fmin: number;
    let fmax: number;
    if (fields.length === 1) {
        fmin = Math.min(DEFAULT_FMIN, nyquist);
        fmax = nyquist;
    } else if (fields.length === 3) {
        const bound = (text: string) => {
            const v = parseRustF64(text);
            if (v === null) throw new Error(`--freqresp \`${spec}\`: \`${text}\` is not a frequency`);
            return v;
        };
        fmin = bound(fields[1]);
        fmax = bound(fields[2]);
    } else {
        throw new Error(`--freqresp \`${spec}\`: expected N or N:FMIN:FMAX`);
    }
    if (!(fmin > 0 && fmin <= fmax && fmax <= nyquist)) {
        throw new Error(
            `--freqresp \`${spec}\`: the range must satisfy 0 < FMIN <= FMAX <= ${displayF64(
                nyquist
            )} Hz (half the sample rate); a log axis has no 0 Hz`
        );
    }
    return { points, fmin, fmax };
}

/** Log-spaced frequencies, the inner ones rounded to 12 significant digits. */
export function frequencies(grid: Grid): number[] {
    const last = grid.points - 1;
    const out: number[] = [];
    for (let i = 0; i < grid.points; i++) {
        if (i === 0) out.push(grid.fmin);
        else if (i === last) out.push(grid.fmax);
        else {
            const f = grid.fmin * Math.pow(grid.fmax / grid.fmin, i / last);
            const scale = Math.pow(10, 11 - Math.floor(Math.log10(f)));
            out.push(Math.round(f * scale) / scale);
        }
    }
    return out;
}

/** The transform of a response at `omega` (radians per sample), by Horner's rule from the last sample. */
export function transform(response: ArrayLike<number>, omega: number): [number, number] {
    const sin = Math.sin(omega);
    const cos = Math.cos(omega);
    let re = 0;
    let im = 0;
    for (let k = response.length - 1; k >= 0; k--) {
        const nre = re * cos + im * sin + response[k];
        im = im * cos - re * sin;
        re = nre;
    }
    return [re, im];
}

export interface ResponsePoint {
    magnitudeDb: number;
    phase: number;
}

/** Magnitude (dB) and phase (radians) of an impulse response at each frequency. */
export function response(samples: ArrayLike<number>, sampleRate: number, hz: number[]): ResponsePoint[] {
    return hz.map((f) => {
        const [re, im] = transform(samples, (2 * Math.PI * f) / sampleRate);
        return { magnitudeDb: 20 * Math.log10(Math.hypot(re, im)), phase: Math.atan2(im, re) };
    });
}

/** Share of the energy in the last tenth of the response; null when it is zero. */
export function tailEnergyFraction(samples: ArrayLike<number>): number | null {
    let total = 0;
    for (let i = 0; i < samples.length; i++) total += samples[i] * samples[i];
    if (total === 0) return null;
    const tail = Math.min(Math.max(Math.floor(samples.length / 10), 1), samples.length);
    let e = 0;
    for (let i = samples.length - tail; i < samples.length; i++) e += samples[i] * samples[i];
    return e / total;
}

/** Above this share the response was cut while still ringing. */
export const RINGING = 1e-6;

export function defaultTolerance(double: boolean): number {
    return double ? 1e-9 : 1e-4;
}

/** Delay of the time-invariance check. */
export function shiftFor(frames: number): number {
    return Math.max(Math.min(37, Math.floor(frames / 4)), 1);
}

/**
 * Delays of the second time-invariance check: non-round fractions of the window, so that a slow
 * modulation which the short shift does not see move (an LFO near its peak or its trough) is at
 * another phase, and so that common LFO rates do not come back to the same phase. Only those
 * longer than the short shift; none when the window is too short for them.
 */
export function longShiftsFor(frames: number): number[] {
    const short = shiftFor(frames);
    const out: number[] = [];
    for (const f of [0.2371, 0.4129]) {
        const s = Math.floor(frames * f);
        if (s > short && !out.includes(s)) out.push(s);
    }
    return out;
}

export type Property = 'homogeneity' | 'time_invariance' | 'superposition';

export const PROPERTIES: Property[] = ['homogeneity', 'time_invariance', 'superposition'];

/** The excitation of a check, `[frame, amplitude]`. */
export function taps(p: Property, shift: number): [number, number][] {
    switch (p) {
        case 'homogeneity':
            return [[0, -0.5]];
        case 'time_invariance':
            return [[shift, 1]];
        case 'superposition':
            return [
                [0, 1],
                [1, 0.5],
            ];
    }
}

/** What a linear time-invariant program answers to a check, from its impulse response `h`. */
export function expected(p: Property, h: Samples, shift: number): Samples {
    const delayed = (c: Float64Array, by: number, k: number) => (k >= by ? c[k - by] : 0);
    return {
        start: h.start,
        channels: h.channels.map((c) => {
            const out = new Float64Array(c.length);
            for (let k = 0; k < c.length; k++) {
                out[k] =
                    p === 'homogeneity' ? -0.5 * c[k] : p === 'time_invariance' ? delayed(c, shift, k) : c[k] + 0.5 * delayed(c, 1, k);
            }
            return out;
        }),
    };
}

export function violation(p: Property, at: number, shift: number): string {
    switch (p) {
        case 'homogeneity':
            return 'homogeneity: the response to an impulse of -0.5 is not -0.5 times the response to an impulse of 1';
        case 'time_invariance':
            return `time invariance: the response to an impulse at frame ${at + shift} is not the response to an impulse at frame ${at}, ${shift} frames later`;
        case 'superposition':
            return `superposition: the response to impulses of 1 at frame ${at} and 0.5 at frame ${at + 1} is not the sum of their responses`;
    }
}

export function usualCause(p: Property): string {
    switch (p) {
        case 'homogeneity':
            return 'a saturation, a rectifier, a threshold, or an output that does not come from the input';
        case 'time_invariance':
            return 'a modulation (an LFO on a coefficient, a tremolo), an envelope, a noise source';
        case 'superposition':
            return 'a rank-order operation (median, min, max) over neighbouring samples';
    }
}
