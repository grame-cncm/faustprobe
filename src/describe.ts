/**
 * `--describe`: what a render sounds like, as numbers. A port of faust-rs's
 * `probe/describe.rs`: an energy envelope of the mid, its loudest frame,
 * attack, decay, sustain, the spectral centroid, the stereo width, the
 * roughness of Daniel & Weber (1997), the sharpness of DIN 45692, and the
 * BS.1770 loudness descriptors.
 */

import * as bs1770 from './bs1770.js';
import { displayF64 } from './number.js';
import { DEFAULT_SPL, FRAME_SECONDS, frameSamples } from './psychoacoustics.js';
import { parseRustF64 } from './render.js';
import { roughness } from './roughness.js';
import { sharpness } from './sharpness.js';
import { fft } from './spectrum.js';

export interface DescribeSettings {
    /** Envelope frame, seconds (`--describe-hop`, default 0.01). */
    hopSeconds: number;
    /** Transform length of the centroid (`--describe-fft`, default 2048). */
    fft: number;
    /** `--lufs-weights`, one per output; default 1 each. */
    weights: number[] | null;
    /**
     * `--describe-spl`: the sound pressure level of an RMS of 1, dB, which
     * `roughness` and `sharpness` hear the render at; null or absent is 94.
     */
    spl?: number | null;
}

export const DEFAULT_DESCRIBE_SETTINGS: DescribeSettings = { hopSeconds: 0.01, fft: 2048, weights: null, spl: null };

/** A stretch of the window, seconds from its first frame. */
export interface Range {
    from: number;
    to: number;
}

export type Descriptor =
    | { kind: 'loudness' }
    | { kind: 'attack' }
    | { kind: 'decay'; db: number }
    | { kind: 'sustain'; range: Range }
    | { kind: 'centroid'; range: Range | null }
    | { kind: 'width'; range: Range | null }
    | { kind: 'roughness'; range: Range | null }
    | { kind: 'sharpness'; range: Range | null }
    | { kind: 'lufs' }
    | { kind: 'lufs-momentary' }
    | { kind: 'lufs-short' }
    | { kind: 'lra' }
    | { kind: 'sample-peak' }
    | { kind: 'true-peak' };

const rangeText = (r: Range) => `${displayF64(r.from)}..${displayF64(r.to)}`;

/** A descriptor's canonical name: `decay:30`, `sustain:0.8..1`. */
export function descriptorName(d: Descriptor): string {
    switch (d.kind) {
        case 'decay':
            return `decay:${displayF64(d.db)}`;
        case 'sustain':
            return `sustain:${rangeText(d.range)}`;
        case 'centroid':
        case 'width':
        case 'roughness':
        case 'sharpness':
            return d.range ? `${d.kind}:${rangeText(d.range)}` : d.kind;
        default:
            return d.kind;
    }
}

export function isBs1770Loudness(d: Descriptor): boolean {
    return d.kind === 'lufs' || d.kind === 'lufs-momentary' || d.kind === 'lufs-short' || d.kind === 'lra';
}

/** Whether it depends on the level the render is heard at, which `--describe-spl` sets. */
function isPsychoacoustic(d: Descriptor): boolean {
    return d.kind === 'roughness' || d.kind === 'sharpness';
}

const ACCEPTED =
    'loudness, attack, decay[:DB], sustain:A..B, centroid[:A..B], width[:A..B], roughness[:A..B], sharpness[:A..B], lufs, lufs-momentary, lufs-short, lra, sample-peak, true-peak';

const PLAIN = ['loudness', 'attack', 'lufs', 'lufs-momentary', 'lufs-short', 'lra', 'sample-peak', 'true-peak'];

/** Parses the comma-separated list of `--describe`. */
export function parseDescriptors(text: string): Descriptor[] {
    const list: Descriptor[] = [];
    for (const raw of text.split(',')) {
        const item = raw.trim();
        if (item === '') throw new Error(`empty descriptor in \`${text}\`; expected ${ACCEPTED}`);
        const d = parseDescriptor(item);
        if (list.some((other) => descriptorName(other) === descriptorName(d))) {
            throw new Error(`\`${descriptorName(d)}\` is given twice in \`${text}\``);
        }
        list.push(d);
    }
    return list;
}

function parseDescriptor(item: string): Descriptor {
    const colon = item.indexOf(':');
    const name = colon < 0 ? item : item.slice(0, colon);
    const parameter = colon < 0 ? null : item.slice(colon + 1);
    if (PLAIN.includes(name)) {
        if (parameter !== null) throw new Error(`\`${name}\` takes no parameter, got \`${item}\``);
        return { kind: name } as Descriptor;
    }
    switch (name) {
        case 'decay': {
            if (parameter === null) return { kind: 'decay', db: 30 };
            const db = parseRustF64(parameter);
            if (db === null) throw new Error(`\`${parameter}\` is not a number of dB in \`${item}\``);
            if (!(Number.isFinite(db) && db > 0)) throw new Error(`\`${item}\`: the fall must be a positive number of dB`);
            return { kind: 'decay', db };
        }
        case 'sustain':
            if (parameter === null) {
                throw new Error(
                    '`sustain` needs the stretch it measures, in seconds from the window\'s start: `sustain:A..B`'
                );
            }
            return { kind: 'sustain', range: parseRange(item, parameter) };
        case 'centroid':
        case 'width':
        case 'roughness':
        case 'sharpness':
            return { kind: name, range: parameter === null ? null : parseRange(item, parameter) };
    }
    throw new Error(`unknown descriptor \`${item}\`; expected ${ACCEPTED}`);
}

function parseRange(item: string, parameter: string): Range {
    const dots = parameter.indexOf('..');
    if (dots < 0) throw new Error(`expected A..B (seconds) in \`${item}\``);
    const number = (text: string) => {
        const v = parseRustF64(text.trim());
        if (v === null || !Number.isFinite(v)) throw new Error(`\`${text}\` is not a number of seconds in \`${item}\``);
        return v;
    };
    const range = { from: number(parameter.slice(0, dots)), to: number(parameter.slice(dots + 2)) };
    if (!(range.from >= 0 && range.from < range.to)) throw new Error(`\`${item}\`: the stretch must satisfy 0 <= A < B`);
    return range;
}

function secondsToSamples(seconds: number, sr: number): number {
    return Math.max(roundHalfAway(seconds * sr), 0);
}

/** Rust's `f64::round`: half away from zero. */
export function roundHalfAway(x: number): number {
    return x < 0 ? -Math.round(-x) : Math.round(x);
}

function rangeSamples(r: Range, sr: number): [number, number] {
    return [secondsToSamples(r.from, sr), secondsToSamples(r.to, sr)];
}

function hopSamples(settings: DescribeSettings, sr: number): number {
    return secondsToSamples(settings.hopSeconds, sr);
}

/** Envelope frames wholly within [from, to). */
function framesWithin(from: number, to: number, hop: number): [number, number] {
    return [Math.ceil(from / hop), Math.floor(to / hop)];
}

const isPowerOfTwo = (n: number) => n > 0 && (n & (n - 1)) === 0;

/**
 * Checks the descriptors against a program of `outputs` outputs and a window
 * of `window` frames, before any render: throws the reason one cannot be
 * computed.
 */
export function checkDescriptors(
    descriptors: Descriptor[],
    settings: DescribeSettings,
    outputs: number,
    window: number,
    sr: number
): void {
    if (!(Number.isFinite(settings.hopSeconds) && settings.hopSeconds > 0)) {
        throw new Error('--describe-hop must be a positive number of seconds');
    }
    const hop = hopSamples(settings, sr);
    checkLoudness(descriptors, settings, outputs, window, sr);
    if (hop === 0) {
        throw new Error(`--describe-hop ${displayF64(settings.hopSeconds)} is shorter than one sample at ${displayF64(sr)} Hz`);
    }
    if (!(isPowerOfTwo(settings.fft) && settings.fft >= 8)) {
        throw new Error(`--describe-fft ${settings.fft} must be a power of two of at least 8`);
    }
    if (outputs === 0) throw new Error('--describe needs a program with outputs');
    if (settings.spl != null) {
        if (!Number.isFinite(settings.spl)) throw new Error(`--describe-spl ${displayF64(settings.spl)} is not a number of dB`);
        if (!descriptors.some(isPsychoacoustic)) {
            throw new Error('--describe-spl is the level `roughness` and `sharpness` are heard at; neither is asked');
        }
    }
    const duration = window / sr;
    const within = (d: Descriptor, range: Range): [number, number] => {
        const [from, to] = rangeSamples(range, sr);
        if (to > window) {
            throw new Error(
                `\`${descriptorName(d)}\` ends at ${displayF64(range.to)} s, beyond the window of ${displayF64(
                    duration
                )} s (${window} frames)`
            );
        }
        return [from, to];
    };
    for (const d of descriptors) {
        switch (d.kind) {
            case 'loudness':
            case 'attack':
            case 'decay':
                if (window < hop) {
                    throw new Error(
                        `\`${descriptorName(d)}\` needs one envelope frame (${hop} samples); the window has ${window}`
                    );
                }
                break;
            case 'sustain': {
                const [from, to] = within(d, d.range);
                const [a, b] = framesWithin(from, to, hop);
                if (b <= a) throw new Error(`\`${descriptorName(d)}\` holds no whole envelope frame of ${hop} samples`);
                break;
            }
            case 'centroid': {
                const [from, to] = d.range ? within(d, d.range) : [0, window];
                if (to - from < settings.fft) {
                    throw new Error(
                        `\`${descriptorName(d)}\` covers ${to - from} samples, fewer than one transform of ${settings.fft} (--describe-fft)`
                    );
                }
                break;
            }
            case 'width':
                if (outputs !== 2) {
                    throw new Error(`\`${descriptorName(d)}\` compares two outputs; this program has ${outputs}`);
                }
                if (d.range) within(d, d.range);
                break;
            case 'roughness':
            case 'sharpness': {
                const [from, to] = d.range ? within(d, d.range) : [0, window];
                const frame = frameSamples(sr);
                if (to - from < frame) {
                    throw new Error(
                        `\`${descriptorName(d)}\` covers ${to - from} samples, fewer than one frame of ${FRAME_SECONDS} s (${frame})`
                    );
                }
                break;
            }
            default:
                break;
        }
    }
}

function checkLoudness(descriptors: Descriptor[], settings: DescribeSettings, outputs: number, window: number, sr: number) {
    const loudness = descriptors.filter(isBs1770Loudness);
    if (loudness.length === 0) {
        if (settings.weights !== null) {
            throw new Error(
                '--lufs-weights weights the BS.1770 loudness descriptors (lufs, lufs-momentary, lufs-short, lra); none is asked'
            );
        }
        return;
    }
    if (sr <= 2 * bs1770.SHELF_HZ) {
        throw new Error(
            `\`${descriptorName(loudness[0])}\` needs a sample rate above ${(2 * bs1770.SHELF_HZ).toFixed(
                0
            )} Hz, twice the K-weighting shelf; got ${displayF64(sr)}`
        );
    }
    const weights = settings.weights;
    if (weights === null) {
        if (outputs > 3) {
            throw new Error(
                `\`${descriptorName(loudness[0])}\` sums the outputs with the weights of BS.1770, which depend on what each output is; this program has ${outputs}: give one weight per output with --lufs-weights (5.1 as L,R,C,LFE,Ls,Rs is 1,1,1,0,1.41,1.41)`
            );
        }
    } else {
        if (weights.length !== outputs) {
            throw new Error(`--lufs-weights gives ${weights.length} weight(s); this program has ${outputs} output(s)`);
        }
        const bad = weights.find((g) => !(Number.isFinite(g) && g >= 0));
        if (bad !== undefined) throw new Error(`--lufs-weights: \`${displayF64(bad)}\` is not a finite non-negative weight`);
        if (!weights.some((g) => g > 0)) throw new Error('--lufs-weights: every weight is zero');
    }
    const step = bs1770.stepSamples(sr);
    for (const d of loudness) {
        const [steps, length] = d.kind === 'lufs' || d.kind === 'lufs-momentary' ? [bs1770.BLOCK_STEPS, '400 ms'] : [bs1770.SHORT_TERM_STEPS, '3 s'];
        if (window < steps * step) {
            throw new Error(
                `\`${descriptorName(d)}\` needs a window of at least ${length} (${steps * step} frames at ${displayF64(
                    sr
                )} Hz); the window has ${window}`
            );
        }
    }
}

const db = (energy: number) => 10 * Math.log10(energy);

function midOf(channels: ArrayLike<number>[]): Float64Array {
    const n = channels.length;
    const len = n > 0 ? channels[0].length : 0;
    const mid = new Float64Array(len);
    for (let i = 0; i < len; i++) {
        let s = 0;
        for (const c of channels) s += c[i];
        mid[i] = s / n;
    }
    return mid;
}

function envelopeOf(signal: Float64Array, hop: number): number[] {
    const out: number[] = [];
    for (let start = 0; start + hop <= signal.length; start += hop) {
        let s = 0;
        for (let i = start; i < start + hop; i++) s += signal[i] * signal[i];
        out.push(s / hop);
    }
    return out;
}

function centroid(signal: Float64Array, sr: number, n: number): number {
    const hann = new Float64Array(n);
    for (let i = 0; i < n; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    const power = new Float64Array(n / 2);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let start = 0; start + n <= signal.length; start += n / 2) {
        for (let i = 0; i < n; i++) {
            re[i] = hann[i] * signal[start + i];
            im[i] = 0;
        }
        fft(re, im);
        for (let k = 0; k < n / 2; k++) power[k] += re[k] * re[k] + im[k] * im[k];
    }
    const bin = sr / n;
    let total = 0;
    let weighted = 0;
    for (let k = 2; k < n / 2; k++) {
        total += power[k];
        weighted += power[k] * k * bin;
    }
    return total > 0 ? weighted / total : NaN;
}

function width(left: ArrayLike<number>, right: ArrayLike<number>, from: number, to: number): number {
    let side = 0;
    let mid = 0;
    for (let i = from; i < to; i++) {
        const l = left[i];
        const r = right[i];
        side += (l - r) * (l - r);
        mid += (l + r) * (l + r);
    }
    return db(side) - db(mid);
}

/** The values of the descriptors, in their order, for the window's samples (one array per output). */
export function describe(
    channels: ArrayLike<number>[],
    sr: number,
    descriptors: Descriptor[],
    settings: DescribeSettings = DEFAULT_DESCRIBE_SETTINGS
): number[] {
    const mid = midOf(channels);
    const power = descriptors.some(isBs1770Loudness)
        ? bs1770.weightedPower(channels, sr, settings.weights ?? channels.map(() => 1))
        : new Float64Array(0);
    const step = bs1770.stepSamples(sr);
    const hop = hopSamples(settings, sr);
    const envelope = envelopeOf(mid, hop);
    let peakFrame = 0;
    let peak = 0;
    envelope.forEach((e, k) => {
        if (e > peak) {
            peakFrame = k;
            peak = e;
        }
    });
    const seconds = (frames: number) => (frames * hop) / sr;
    return descriptors.map((d) => {
        switch (d.kind) {
            case 'loudness':
                return db(peak);
            case 'attack': {
                if (!(peak > 0)) return NaN;
                const frame = envelope.findIndex((e) => e >= 0.81 * peak);
                return frame < 0 ? NaN : seconds(frame);
            }
            case 'decay': {
                if (!(peak > 0)) return NaN;
                const floor = peak * Math.pow(10, -d.db / 10);
                const frame = envelope.slice(peakFrame).findIndex((e) => e <= floor);
                return frame < 0 ? NaN : seconds(frame);
            }
            case 'sustain': {
                const [from, to] = rangeSamples(d.range, sr);
                const [a, b] = framesWithin(from, to, hop);
                let sum = 0;
                for (let k = a; k < b; k++) sum += envelope[k];
                const mean = sum / (b - a);
                return peak > 0 ? db(mean) - db(peak) : NaN;
            }
            case 'centroid': {
                const [from, to] = d.range ? rangeSamples(d.range, sr) : [0, mid.length];
                return centroid(mid.subarray(from, to), sr, settings.fft);
            }
            case 'width': {
                const [from, to] = d.range ? rangeSamples(d.range, sr) : [0, mid.length];
                return width(channels[0], channels[1], from, to);
            }
            case 'roughness':
            case 'sharpness': {
                const [from, to] = d.range ? rangeSamples(d.range, sr) : [0, mid.length];
                const model = d.kind === 'roughness' ? roughness : sharpness;
                return model(mid.subarray(from, to), sr, settings.spl ?? DEFAULT_SPL);
            }
            case 'lufs':
                return bs1770.integrated(power, sr);
            case 'lufs-momentary':
                return bs1770.maxSliding(power, bs1770.BLOCK_STEPS * step);
            case 'lufs-short':
                return bs1770.maxSliding(power, bs1770.SHORT_TERM_STEPS * step);
            case 'lra':
                return bs1770.loudnessRange(power, sr);
            case 'sample-peak':
                return bs1770.samplePeak(channels);
            case 'true-peak':
                return bs1770.truePeak(channels, sr);
        }
    });
}

/** Why a descriptor has no value (`NaN`, or `-inf` for gated-out LUFS); null when it has one. */
export function whyNoValue(d: Descriptor, value: number): [string, string] | null {
    if (d.kind === 'lufs' && value === -Infinity) return ['-inf', 'every 400 ms block is below the absolute gate (-70 LUFS)'];
    if (!Number.isNaN(value)) return null;
    switch (d.kind) {
        case 'decay':
            return ['NaN', 'not reached before the window ends (or the window is silent)'];
        case 'centroid':
            return ['NaN', 'its stretch holds no energy above the second bin'];
        case 'width':
            return ['NaN', 'both outputs are silent over its stretch'];
        case 'roughness':
            return ['NaN', 'nothing in its stretch is above the threshold of hearing (see --describe-spl)'];
        case 'sharpness':
            return ['NaN', 'its stretch has no loudness (see --describe-spl)'];
        case 'lra':
            return ['NaN', 'no 3 s block is above its gates (-70 LUFS, then -20 LU)'];
        default:
            return ['NaN', 'the window is silent'];
    }
}
