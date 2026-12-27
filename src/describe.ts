/**
 * `--describe`: what a render sounds like, as numbers. A port of faust-rs's
 * `probe/describe.rs`: an energy envelope of the mid, its loudest frame,
 * attack, decay, sustain, the spectral centroid, the stereo width, the
 * roughness of Daniel & Weber (1997), the sharpness of DIN 45692, the pitch
 * played against the pitch asked and its clarity, the level and the decay of
 * third-octave bands (`bands.ts`), clicks (`clicks.ts`), the noise beside the
 * partials (`noise.ts`), vibrato and tremolo (`modulation.ts`), and the BS.1770
 * loudness descriptors.
 *
 * `follow` (`--describe-every`) gives the descriptors of a sound that changes,
 * on consecutive stretches of the window: each value is the descriptor's own
 * definition on the samples of that stretch alone. A descriptor that needs
 * more (200 ms for `roughness`, one transform for `centroid`, 400 ms for
 * `lufs-momentary`) is read over its shortest, centred on the stretch and moved
 * within the window, or within its own `A..B`, at the ends. (A click alone is
 * compared with what is around it, in the stretch or not.) Those that describe a
 * whole note or programme (`attack`, `decay`, `t60`, `sustain`, `lufs`, `lra`)
 * are not followed, nor is `true-peak`, whose interpolation reads across
 * stretches.
 */

import * as bands from './bands.js';
import * as bs1770 from './bs1770.js';
import * as clicks from './clicks.js';
import * as modulation from './modulation.js';
import * as noise from './noise.js';
import { displayF64, fixedF64 } from './number.js';
import * as pitch from './pitch.js';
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

/** The descriptors whose only parameter is an optional stretch. */
const STRETCHED = [
    'centroid',
    'width',
    'roughness',
    'sharpness',
    'pitch',
    'clarity',
    'click',
    'click-at',
    'noise',
    'vibrato',
    'vibrato-rate',
    'tremolo',
    'tremolo-rate',
] as const;

export type Descriptor =
    | { kind: 'loudness' }
    | { kind: 'attack' }
    | { kind: 'decay'; db: number }
    | { kind: 'sustain'; range: Range }
    | { kind: (typeof STRETCHED)[number]; range: Range | null }
    /** `hz` is the nominal frequency of a third-octave band, or the two edges of another. */
    | { kind: 'band' | 'noise-band'; hz: bands.Band; range: Range | null }
    /** Of the whole mid when `hz` is null. */
    | { kind: 't60'; hz: bands.Band | null; range: Range | null }
    | { kind: 'lufs' }
    | { kind: 'lufs-momentary' }
    | { kind: 'lufs-short' }
    | { kind: 'lra' }
    | { kind: 'sample-peak' }
    | { kind: 'true-peak' };

const rangeText = (r: Range) => `${displayF64(r.from)}..${displayF64(r.to)}`;

/** A descriptor's canonical name: `decay:30`, `sustain:0.8..1`, `band:1000:0..1`. */
export function descriptorName(d: Descriptor): string {
    let name: string = d.kind;
    if (d.kind === 'decay') name += `:${displayF64(d.db)}`;
    const hz = bandOf(d);
    if (hz !== null) name += `:${bands.bandName(hz)}`;
    const range = rangeOf(d);
    if (range !== null) name += `:${rangeText(range)}`;
    return name;
}

export function isBs1770Loudness(d: Descriptor): boolean {
    return d.kind === 'lufs' || d.kind === 'lufs-momentary' || d.kind === 'lufs-short' || d.kind === 'lra';
}

/** Whether it depends on the level the render is heard at, which `--describe-spl` sets. */
function isPsychoacoustic(d: Descriptor): boolean {
    return d.kind === 'roughness' || d.kind === 'sharpness';
}

/**
 * Whether it reads the mean of the outputs, so that `--describe-outputs` can
 * have it read each output instead; the others read every output.
 */
export function readsTheMid(d: Descriptor): boolean {
    return !isBs1770Loudness(d) && !['width', 'click', 'click-at', 'sample-peak', 'true-peak'].includes(d.kind);
}

/** Whether it compares the render with the pitch asked, which `--describe-pitch` gives. */
export function needsPitch(d: Descriptor): boolean {
    return shortestPitched(d, [440], 48000) !== null;
}

/**
 * The fewest samples it needs to compare the render with every pitch of
 * `asked`; null when it reads no pitch, or none of these is followed.
 */
function shortestPitched(d: Descriptor, asked: ArrayLike<number>, sr: number): number | null {
    switch (d.kind) {
        case 'pitch':
        case 'clarity':
            return pitch.shortest(asked, sr);
        case 'noise':
            return noise.shortest(asked, null, sr);
        case 'noise-band':
            return noise.shortest(asked, d.hz, sr);
        case 'vibrato':
        case 'vibrato-rate':
            return modulation.shortestVibrato(asked, sr);
        default:
            return null;
    }
}

/** The band it reads, if it reads one. */
function bandOf(d: Descriptor): bands.Band | null {
    return 'hz' in d ? d.hz : null;
}

/** The stretch it is given, if it takes one and has it. */
function rangeOf(d: Descriptor): Range | null {
    return 'range' in d ? d.range : null;
}

/** Whether `follow` gives it in time. */
export function isFollowed(d: Descriptor): boolean {
    return shortestOf(d, DEFAULT_DESCRIBE_SETTINGS, [], 1) !== null;
}

/** The fewest samples it is read over; null for one that `follow` does not follow. */
function shortestOf(d: Descriptor, settings: DescribeSettings, asked: ArrayLike<number>, sr: number): number | null {
    switch (d.kind) {
        case 'loudness':
            return hopSamples(settings, sr);
        case 'centroid':
            return settings.fft;
        case 'width':
        case 'sample-peak':
        case 'click':
        case 'click-at':
            return 1;
        case 'roughness':
        case 'sharpness':
            return frameSamples(sr);
        case 'band':
            return bands.transform(d.hz, sr);
        case 'tremolo':
        case 'tremolo-rate':
            return modulation.shortest(sr);
        case 'pitch':
        case 'clarity':
        case 'noise':
        case 'noise-band':
        case 'vibrato':
        case 'vibrato-rate':
            return shortestPitched(d, asked, sr) ?? 1;
        case 'lufs-momentary':
            return bs1770.BLOCK_STEPS * bs1770.stepSamples(sr);
        case 'lufs-short':
            return bs1770.SHORT_TERM_STEPS * bs1770.stepSamples(sr);
        case 'attack':
        case 'decay':
        case 't60':
        case 'sustain':
        case 'lufs':
        case 'lra':
        case 'true-peak':
            return null;
    }
}

const ACCEPTED =
    'loudness, attack, decay[:DB], sustain:A..B, centroid[:A..B], width[:A..B], roughness[:A..B], sharpness[:A..B], pitch[:A..B], clarity[:A..B], band:BAND[:A..B], bands[:A..B], t60[:BAND][:A..B], t60-bands[:A..B], click[:A..B], click-at[:A..B], noise[:A..B], noise-band:BAND[:A..B], noise-bands[:A..B], vibrato[:A..B], vibrato-rate[:A..B], tremolo[:A..B], tremolo-rate[:A..B], lufs, lufs-momentary, lufs-short, lra, sample-peak, true-peak, where BAND is HZ or LO-HI';

const PLAIN = ['loudness', 'attack', 'lufs', 'lufs-momentary', 'lufs-short', 'lra', 'sample-peak', 'true-peak'];

/** The names that stand for one descriptor per band from 100 Hz to 10 kHz. */
const BANDED = new Map<string, 'band' | 't60' | 'noise-band'>([
    ['bands', 'band'],
    ['t60-bands', 't60'],
    ['noise-bands', 'noise-band'],
]);

/** Parses the comma-separated list of `--describe`. */
export function parseDescriptors(text: string): Descriptor[] {
    const list: Descriptor[] = [];
    for (const raw of text.split(',')) {
        const item = raw.trim();
        if (item === '') throw new Error(`empty descriptor in \`${text}\`; expected ${ACCEPTED}`);
        const [name, parameter] = splitName(item);
        const banded = BANDED.get(name);
        let descriptors: Descriptor[];
        if (banded) {
            const range = parameter === null ? null : parseRange(item, parameter);
            descriptors = bands.USUAL.map((hz) => ({ kind: banded, hz, range }));
        } else descriptors = [parseDescriptor(item)];
        for (const d of descriptors) {
            if (list.some((other) => descriptorName(other) === descriptorName(d))) {
                throw new Error(`\`${descriptorName(d)}\` is given twice in \`${text}\``);
            }
            list.push(d);
        }
    }
    return list;
}

/** The name of a descriptor and what follows its first colon. */
function splitName(item: string): [string, string | null] {
    const colon = item.indexOf(':');
    return colon < 0 ? [item, null] : [item.slice(0, colon), item.slice(colon + 1)];
}

/** `BAND`, `A..B` or `BAND:A..B`, each optional; `BAND` is `HZ` or `LO-HI`. */
function parseBand(item: string, parameter: string | null): { hz: bands.Band | null; range: Range | null } {
    if (parameter === null) return { hz: null, range: null };
    let [hz, stretch]: [string | null, string | null] = splitName(parameter);
    if (stretch === null && parameter.includes('..')) [hz, stretch] = [null, parameter];
    const range = stretch === null ? null : parseRange(item, stretch);
    if (hz === null) return { hz: null, range };
    const dash = hz.indexOf('-');
    if (dash >= 0) {
        const [low, high] = [hz.slice(0, dash), hz.slice(dash + 1)].map((edge) => parseRustF64(edge.trim()));
        if (low === null || high === null || !(0 < low && low < high && Number.isFinite(high))) {
            throw new Error(`\`${hz}\` is not a band LO-HI in \`${item}\`: it takes 0 < LO < HI, in Hz`);
        }
        return { hz: [low, high], range };
    }
    const band = parseRustF64(hz.trim());
    if (band === null || !bands.NOMINAL.includes(band)) {
        const names = bands.NOMINAL.map(displayF64).join(', ');
        throw new Error(`\`${hz}\` is not a third-octave band in \`${item}\`; they are ${names} (Hz), and LO-HI is any other band`);
    }
    return { hz: band, range };
}

function parseDescriptor(item: string): Descriptor {
    const [name, parameter] = splitName(item);
    if (PLAIN.includes(name)) {
        if (parameter !== null) throw new Error(`\`${name}\` takes no parameter, got \`${item}\``);
        return { kind: name } as Descriptor;
    }
    const stretched = STRETCHED.find((kind) => kind === name);
    if (stretched) return { kind: stretched, range: parameter === null ? null : parseRange(item, parameter) };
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
        case 't60':
            return { kind: name, ...parseBand(item, parameter) };
        case 'band':
        case 'noise-band': {
            const { hz, range } = parseBand(item, parameter);
            if (hz === null) {
                throw new Error(
                    `\`${name}\` needs the band it reads, in Hz: a third octave (\`${name}:1000\`), any other (\`${name}:2000-5000\`), or \`${name}s\` for the third octaves from 100 Hz to 10 kHz`
                );
            }
            return { kind: name, hz, range };
        }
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

/** The fewest envelope frames a decay is read over. */
const T60_FRAMES = 10;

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
 * computed. What those that follow a pitch need depends on the pitch asked:
 * `checkPitch`.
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
        const hz = bandOf(d);
        if (hz !== null && bands.edges(hz)[1] > 0.5 * sr) {
            throw new Error(
                `\`${descriptorName(d)}\`: the band ends at ${fixedF64(bands.edges(hz)[1], 0)} Hz, above half the sample rate (${displayF64(sr)} Hz)`
            );
        }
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
            case 'pitch':
            case 'clarity':
            case 'noise':
            case 'noise-band':
            case 'vibrato':
            case 'vibrato-rate':
                if (d.range) within(d, d.range);
                break;
            case 'band':
            case 't60':
            case 'tremolo':
            case 'tremolo-rate': {
                const [from, to] = d.range ? within(d, d.range) : [0, window];
                const needed = d.kind === 't60' ? T60_FRAMES * hop : (shortestOf(d, settings, [], sr) ?? 1);
                if (to - from < needed) {
                    throw new Error(
                        `\`${descriptorName(d)}\` covers ${to - from} samples; it needs ${needed} at ${displayF64(sr)} Hz`
                    );
                }
                break;
            }
            case 'click':
            case 'click-at': {
                if (d.range) within(d, d.range);
                const needed = clicks.shortest(sr);
                if (window < needed) {
                    throw new Error(
                        `\`${descriptorName(d)}\` compares a jump with 50 ms on each side: it needs a window of ${needed} samples at ${displayF64(sr)} Hz; it has ${window}`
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

/** A pitch asked, Hz, for the frames `[from, to)` of the window. */
export interface AskedPitch {
    from: number;
    to: number;
    hz: number;
}

/**
 * Checks the pitches `asked` over a run against the descriptors that follow
 * them, before it renders: throws when none within a descriptor's stretch is
 * from 20 Hz to 5 kHz, or the stretch is too short to compare one of them.
 * Call `checkDescriptors` first.
 */
export function checkPitch(descriptors: Descriptor[], asked: AskedPitch[], window: number, sr: number): void {
    for (const d of descriptors.filter(needsPitch)) {
        const range = rangeOf(d);
        const [from, to] = range ? rangeSamples(range, sr) : [0, window];
        // a pitch asked outside its stretch is none of its own
        const within = asked.filter((a) => Math.max(a.from, from) < Math.min(a.to, to));
        const shortest = shortestPitched(
            d,
            within.map((a) => a.hz),
            sr
        );
        if (shortest === null) throw new Error(`\`${descriptorName(d)}\` follows a pitch asked from 20 Hz to 5 kHz; none is`);
        if (to - from < shortest) {
            throw new Error(`\`${descriptorName(d)}\` covers ${to - from} samples; the lowest pitch asked needs ${shortest}`);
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

function energyOf(signal: ArrayLike<number>): number {
    let sum = 0;
    for (let i = 0; i < signal.length; i++) sum += signal[i] * signal[i];
    return sum;
}

/**
 * Whether the outputs cancel in their mean: the energy of the mid is more than
 * 60 dB below that of the strongest output, and says nothing of the sound.
 */
export function midCancels(channels: ArrayLike<number>[]): boolean {
    if (channels.length < 2) return false;
    return energyOf(midOf(channels)) < 1e-6 * Math.max(...channels.map(energyOf));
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

/** The first largest frame of an envelope, and its energy. */
function loudest(envelope: number[]): [number, number] {
    let frame = 0;
    let peak = 0;
    envelope.forEach((e, k) => {
        if (e > peak) {
            frame = k;
            peak = e;
        }
    });
    return [frame, peak];
}

/** The window of a render, and what several descriptors read of it. */
class Window {
    readonly mid: Float64Array;
    /** The K-weighted power of every output, when a loudness is asked. */
    private readonly power: Float64Array;
    /** How each sample jumps against those around it, when a click is asked. */
    private readonly jumps: Float64Array;
    /** The pitch asked at each frame, Hz, when one is. */
    readonly asked: Float64Array;

    constructor(
        private readonly channels: ArrayLike<number>[],
        private readonly sr: number,
        descriptors: Descriptor[],
        private readonly settings: DescribeSettings,
        asked: ArrayLike<number>
    ) {
        this.mid = midOf(channels);
        this.power = descriptors.some(isBs1770Loudness)
            ? bs1770.weightedPower(channels, sr, settings.weights ?? channels.map(() => 1))
            : new Float64Array(0);
        this.jumps = descriptors.some((d) => d.kind === 'click' || d.kind === 'click-at')
            ? clicks.track(channels, sr)
            : new Float64Array(0);
        this.asked = asked instanceof Float64Array ? asked : Float64Array.from(asked);
        const compared = descriptors.find(needsPitch);
        if (compared && this.asked.length !== this.mid.length) {
            throw new Error(
                `\`${descriptorName(compared)}\` needs the pitch asked at each of the ${this.mid.length} frames of the window, got ${this.asked.length}`
            );
        }
    }

    /**
     * The descriptor on the samples `[from, to)` alone; null for one that
     * describes the whole window (`whole`).
     */
    over(d: Descriptor, from: number, to: number): number | null {
        const { sr, settings } = this;
        const mid = this.mid.subarray(from, to);
        const spl = settings.spl ?? DEFAULT_SPL;
        const step = bs1770.stepSamples(sr);
        const asked = this.asked.subarray(from, to);
        const track = () => pitch.track(mid, asked, sr);
        switch (d.kind) {
            case 'loudness':
                return db(loudest(envelopeOf(mid, hopSamples(settings, sr)))[1]);
            case 'centroid':
                return centroid(mid, sr, settings.fft);
            case 'roughness':
                return roughness(mid, sr, spl);
            case 'sharpness':
                return sharpness(mid, sr, spl);
            case 'pitch':
                return pitch.pitch(track());
            case 'clarity':
                return pitch.clarity(track());
            case 'band':
                return db(bands.power(mid, sr, d.hz));
            case 't60':
                return bands.t60(d.hz === null ? mid : bands.filter(mid, sr, d.hz), sr, hopSamples(settings, sr));
            case 'click':
                return clicks.largest(this.jumps.subarray(from, to));
            case 'click-at': {
                const place = clicks.place(this.jumps.subarray(from, to));
                return place === null ? NaN : (from + place) / sr;
            }
            case 'noise': {
                const n = noise.split(mid, asked, sr, null);
                return n !== null && n.whole >= noise.SILENT ? db(n.noise / n.whole) : NaN;
            }
            case 'noise-band': {
                const n = noise.split(mid, asked, sr, d.hz);
                return n === null ? NaN : db(n.noise);
            }
            case 'vibrato':
                return modulation.vibrato(mid, asked, sr).depth;
            case 'vibrato-rate':
                return modulation.vibrato(mid, asked, sr).rate;
            case 'tremolo':
                return modulation.tremolo(mid, sr).depth;
            case 'tremolo-rate':
                return modulation.tremolo(mid, sr).rate;
            case 'width':
                return width(this.channels[0], this.channels[1], from, to);
            case 'lufs-momentary':
                return bs1770.maxSliding(this.power.subarray(from, to), bs1770.BLOCK_STEPS * step);
            case 'lufs-short':
                return bs1770.maxSliding(this.power.subarray(from, to), bs1770.SHORT_TERM_STEPS * step);
            case 'sample-peak':
                return bs1770.samplePeak(this.channels, from, to);
            default:
                return null;
        }
    }

    /** The descriptors of a whole note or programme. */
    whole(d: Descriptor): number {
        const { sr } = this;
        if (d.kind === 'lufs') return bs1770.integrated(this.power, sr);
        if (d.kind === 'lra') return bs1770.loudnessRange(this.power, sr);
        if (d.kind === 'true-peak') return bs1770.truePeak(this.channels, sr);
        const hop = hopSamples(this.settings, sr);
        const envelope = envelopeOf(this.mid, hop);
        // the envelope's times and levels are against its loudest frame
        const [peakFrame, peak] = loudest(envelope);
        if (!(peak > 0)) return NaN;
        const seconds = (frames: number) => (frames < 0 ? NaN : (frames * hop) / sr);
        switch (d.kind) {
            case 'attack':
                return seconds(envelope.findIndex((e) => e >= 0.81 * peak));
            case 'decay': {
                const floor = peak * Math.pow(10, -d.db / 10);
                return seconds(envelope.slice(peakFrame).findIndex((e) => e <= floor));
            }
            case 'sustain': {
                const [from, to] = rangeSamples(d.range, sr);
                const [a, b] = framesWithin(from, to, hop);
                let sum = 0;
                for (let k = a; k < b; k++) sum += envelope[k];
                return db(sum / (b - a)) - db(peak);
            }
            default: // every other one is read by `over`
                return NaN;
        }
    }
}

/**
 * The values of the descriptors, in their order, for the window's samples (one
 * array per output). `asked` is the pitch asked at each frame of the window,
 * Hz, for those that follow it (`pitch`, `clarity`, `noise`, `noise-band`,
 * `vibrato`, `vibrato-rate`). Call `checkDescriptors` and
 * `checkPitch` first: this assumes what they verified.
 */
export function describe(
    channels: ArrayLike<number>[],
    sr: number,
    descriptors: Descriptor[],
    settings: DescribeSettings = DEFAULT_DESCRIBE_SETTINGS,
    asked: ArrayLike<number> = []
): number[] {
    const window = new Window(channels, sr, descriptors, settings, asked);
    return descriptors.map((d) => {
        const range = rangeOf(d);
        const [from, to] = range ? rangeSamples(range, sr) : [0, window.mid.length];
        return window.over(d, from, to) ?? window.whole(d);
    });
}

/** A descriptor on the consecutive stretches of `--describe-every`. */
export interface Followed {
    descriptor: Descriptor;
    /** Its value on each stretch (`NaN` when it has none there); null outside the `A..B` it is given. */
    values: (number | null)[];
}

/**
 * The smallest and the largest value of a followed descriptor, each as
 * `[stretch, value]` with the first stretch that has it, within 1e-6: what a
 * constant sound differs by is rounding, and says nothing of when. Null when
 * no value is a number.
 */
export function extremes(followed: Followed): [[number, number], [number, number]] | null {
    const numbers = followed.values.flatMap((v, k) => (v === null || Number.isNaN(v) ? [] : [[k, v] as [number, number]]));
    if (numbers.length === 0) return null;
    const first = (extreme: number): [number, number] => [
        numbers.find(([, v]) => v === extreme || Math.abs(v - extreme) <= 1e-6)![0],
        extreme,
    ];
    const least = numbers.reduce((m, [, v]) => Math.min(m, v), Infinity);
    const most = numbers.reduce((m, [, v]) => Math.max(m, v), -Infinity);
    return [first(least), first(most)];
}

/** On how many of its stretches a followed descriptor has no value. */
export function missing(followed: Followed): number {
    return followed.values.filter((v) => v !== null && Number.isNaN(v)).length;
}

/** The samples of the stretch `k` of `every` seconds. */
function stretch(k: number, every: number, sr: number): [number, number] {
    return [secondsToSamples(k * every, sr), secondsToSamples((k + 1) * every, sr)];
}

/** How many whole stretches of `every` seconds `window` samples hold. */
export function stretches(window: number, every: number, sr: number): number {
    let count = Math.trunc(window / (every * sr)) + 1;
    while (count > 0 && stretch(count - 1, every, sr)[1] > window) count--;
    return count;
}

/** Whether the samples `inner` lie within `outer`. */
const holds = (outer: [number, number], inner: [number, number]) => outer[0] <= inner[0] && inner[1] <= outer[1];

/**
 * Checks that the descriptors can be followed every `every` seconds over a
 * window of `window` samples, before it renders: throws on a duration that is
 * not positive, is shorter than a sample or longer than the window, on no
 * descriptor that can be followed, or on one whose own `A..B` holds no whole
 * stretch. Call `checkDescriptors` first.
 */
export function checkEvery(descriptors: Descriptor[], every: number, window: number, sr: number): void {
    if (!(Number.isFinite(every) && every > 0)) throw new Error('--describe-every must be a positive number of seconds');
    if (every * sr < 1) {
        throw new Error(`--describe-every ${displayF64(every)} is shorter than one sample at ${displayF64(sr)} Hz`);
    }
    const count = stretches(window, every, sr);
    if (count === 0) {
        throw new Error(
            `--describe-every ${displayF64(every)} is longer than the window of ${displayF64(window / sr)} s (${window} frames)`
        );
    }
    const followed = descriptors.filter(isFollowed);
    if (followed.length === 0) {
        throw new Error(
            '--describe-every follows every descriptor but attack, decay, t60, sustain, lufs, lra and true-peak; no other is asked'
        );
    }
    for (const d of followed) {
        const range = rangeOf(d);
        if (!range) continue;
        const bounds = rangeSamples(range, sr);
        let held = false;
        for (let k = 0; k < count && !held; k++) held = holds(bounds, stretch(k, every, sr));
        if (!held) throw new Error(`\`${descriptorName(d)}\` holds no whole stretch of --describe-every ${displayF64(every)}`);
    }
}

/**
 * Those of the descriptors that can be followed, on each stretch of `every`
 * seconds of the window; the other arguments are those of `describe`. Call
 * `checkEvery` first.
 */
export function follow(
    channels: ArrayLike<number>[],
    sr: number,
    descriptors: Descriptor[],
    settings: DescribeSettings,
    asked: ArrayLike<number>,
    every: number
): Followed[] {
    const window = new Window(channels, sr, descriptors, settings, asked);
    const count = stretches(window.mid.length, every, sr);
    return descriptors.flatMap((descriptor) => {
        const range = rangeOf(descriptor);
        const bounds: [number, number] = range ? rangeSamples(range, sr) : [0, window.mid.length];
        const shortest = shortestOf(descriptor, settings, window.asked.subarray(...bounds), sr);
        if (shortest === null) return [];
        const values = Array.from({ length: count }, (_, k) => {
            const [from, to] = stretch(k, every, sr);
            if (!holds(bounds, [from, to])) return null;
            const length = Math.max(shortest, to - from);
            const before = Math.floor((length - (to - from)) / 2);
            const start = Math.max(Math.min(Math.max(from - before, 0), Math.max(bounds[1] - length, 0)), bounds[0]);
            return window.over(descriptor, start, Math.min(start + length, bounds[1]));
        });
        return [{ descriptor, values }];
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
        case 'pitch':
            return ['NaN', 'no clear pitch within 120 cents of the one asked'];
        case 'clarity':
        case 'noise':
        case 'noise-band':
            return ['NaN', 'its stretch is silent, or asks no steady pitch'];
        case 't60':
            return ['NaN', 'it does not fall by 50 dB, or still rings when its stretch ends (or is silent)'];
        case 'click-at':
            return ['NaN', 'no jump is 6 dB above those around it: there is no click'];
        case 'vibrato':
            return [
                'NaN',
                'fewer than half of its windows have a clear pitch within 120 cents of the one asked, or nothing moves from 0.5 to 20 Hz',
            ];
        case 'vibrato-rate':
            return ['NaN', 'there is no vibrato of 1 cent or more to time'];
        case 'tremolo':
            return ['NaN', 'its stretch is silent, or nothing moves from 0.5 to 20 Hz'];
        case 'tremolo-rate':
            return ['NaN', 'there is no tremolo of 0.1 dB or more to time'];
        case 'lra':
            return ['NaN', 'no 3 s block is above its gates (-70 LUFS, then -20 LU)'];
        default:
            return ['NaN', 'the window is silent'];
    }
}
