/**
 * Offline rendering policy: the excitations, and the statistics of a render.
 * Free of any engine: the engine calls `StatsAccumulator.push` per frame.
 */

/** What to feed the DSP inputs (`--in`). */
export type InputMode =
    | { kind: 'zero' }
    /** Unit impulse on frame 0 of every input. */
    | { kind: 'impulse' }
    /** Unit impulse on frame 0 of one input. */
    | { kind: 'impulse-channel'; channel: number }
    /** Weighted impulses `[frame, amplitude]`, on one input or on all: the linearity checks. */
    | { kind: 'impulses'; channel: number | null; taps: [number, number][] }
    /** Constant 1.0 on every input. */
    | { kind: 'dc' }
    /** Position-addressed uniform noise in [-1, 1). */
    | { kind: 'white'; seed: bigint }
    /** Full-scale sine on every input. */
    | { kind: 'sine'; hz: number }
    /** The channels of a decoded file: input i reads channel i (the last one when fewer). */
    | { kind: 'file'; channels: Float64Array[]; sampleRate: number | null; label: string };

const MASK = (1n << 64n) - 1n;

/**
 * Position-addressed uniform noise in [-1, 1): the SplitMix64 finalizer of
 * (seed, channel, frame), the very numbers of faust-rs's probe, so that a
 * render does not depend on how it was cut into blocks.
 */
export function white(seed: bigint, channel: number, frame: number): number {
    return unitNoise(seed, channel, frame) * 2 - 1;
}

/** The same noise in [0, 1): what `--random` draws its settings from, one channel per control and one frame per point. */
export function unitNoise(seed: bigint, channel: number, frame: number): number {
    let z = (seed + BigInt(channel) * 0x9e3779b97f4a7c15n + BigInt(frame) * 0xbf58476d1ce4e5b9n) & MASK;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
    z ^= z >> 31n;
    return Number(z >> 11n) / 2 ** 53;
}

/** Sample of the excitation for `channel` at absolute `frame`. */
export function inputSample(mode: InputMode, channel: number, frame: number, sampleRate: number): number {
    switch (mode.kind) {
        case 'zero':
            return 0;
        case 'impulse':
            return frame === 0 ? 1 : 0;
        case 'impulse-channel':
            return frame === 0 && channel === mode.channel ? 1 : 0;
        case 'impulses': {
            if (mode.channel !== null && mode.channel !== channel) return 0;
            let sum = 0;
            for (const [at, amplitude] of mode.taps) if (at === frame) sum += amplitude;
            return sum;
        }
        case 'dc':
            return 1;
        case 'white':
            return white(mode.seed, channel, frame);
        case 'sine':
            return Math.sin((2 * Math.PI * mode.hz * frame) / sampleRate);
        case 'file': {
            const ch = mode.channels[Math.min(channel, mode.channels.length - 1)];
            return frame < ch.length ? ch[frame] : 0;
        }
    }
}

/**
 * Parses `--in` (all but `file:`, which needs a file reader: see
 * `parseInputWith`).
 */
export function parseInput(spec: string): InputMode {
    return parseInputWith(spec, () => {
        throw new Error('`--in file:` needs a file reader');
    });
}

/** Parses `--in`, `readFile(path, channel)` decoding a `file:` excitation. */
export function parseInputWith(spec: string, readFile: (path: string, channel: number | null) => InputMode): InputMode {
    const colon = spec.indexOf(':');
    const head = colon < 0 ? spec : spec.slice(0, colon);
    const tail = colon < 0 ? null : spec.slice(colon + 1);
    const int = /^\d+$/;
    switch (head) {
        case 'zero':
            if (tail === null) return { kind: 'zero' };
            break;
        case 'impulse':
            if (tail === null) return { kind: 'impulse' };
            if (!int.test(tail)) throw new Error(`invalid channel in \`--in impulse:${tail}\``);
            return { kind: 'impulse-channel', channel: parseInt(tail, 10) };
        case 'dc':
            if (tail === null) return { kind: 'dc' };
            break;
        case 'white':
            if (tail === null) return { kind: 'white', seed: 0n };
            if (!int.test(tail) || BigInt(tail) > MASK) throw new Error(`invalid seed in \`--in white:${tail}\``);
            return { kind: 'white', seed: BigInt(tail) };
        case 'sine': {
            if (tail === null) throw new Error('`--in sine` needs a frequency, e.g. sine:440');
            const hz = parseRustF64(tail);
            if (hz === null) throw new Error(`invalid frequency in \`--in sine:${tail}\``);
            return { kind: 'sine', hz };
        }
        case 'file': {
            if (tail === null) throw new Error('`--in file` needs a path, e.g. file:target.wav');
            const last = tail.lastIndexOf(':');
            if (last >= 0 && int.test(tail.slice(last + 1))) {
                return readFile(tail.slice(0, last), parseInt(tail.slice(last + 1), 10));
            }
            return readFile(tail, null);
        }
    }
    throw new Error(`unknown input mode \`${spec}\``);
}

/** Checks that `--in impulse:CH` names an input the program has. */
export function checkImpulseChannel(input: InputMode, inputs: number): void {
    if (input.kind !== 'impulse-channel' || input.channel < inputs) return;
    const why =
        inputs === 0
            ? 'the program has no input'
            : inputs === 1
              ? 'the program has one input, channel 0'
              : `the program has ${inputs} inputs, channels 0 to ${inputs - 1}`;
    throw new Error(`--in impulse:${input.channel}: ${why}`);
}

/**
 * Rust's `str::parse::<f64>`: decimal or scientific, `inf`, `NaN`,
 * `infinity`, an optional sign; nothing else (no hex, no blanks, no empty).
 */
export function parseRustF64(text: string): number | null {
    if (/^[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?)$/.test(text)) return Number(text);
    const lower = text.toLowerCase().replace(/^\+(?!-)/, '');
    if (lower === 'inf' || lower === 'infinity') return Infinity;
    if (lower === '-inf' || lower === '-infinity') return -Infinity;
    if (lower === 'nan' || lower === '-nan') return NaN;
    return null;
}

/** A sample and where it is. */
export interface Located {
    frame: number;
    value: number;
}

/** Per-channel statistics over the measured window. */
export interface ChannelStats {
    peak: number;
    rms: number;
    dc: number;
    finite: boolean;
    /** Absolute frame of the first sample at the peak, null when the window is silent. */
    peakAt: number | null;
    firstNonFinite: Located | null;
    firstAbove: Located | null;
    /** Subnormal samples of the window, at the program's width. */
    subnormal: number;
    subnormalAt: number | null;
}

/** Statistics of a render, with the window they describe. */
export interface RenderStats {
    windowStart: number;
    windowLen: number;
    channels: ChannelStats[];
    /** Frames, in or out of the window, with a non-finite sample on any channel. */
    nonFiniteFrames: number;
    timing: import('./timing.js').Timing | null;
}

export function allFinite(stats: RenderStats): boolean {
    return stats.channels.every((c) => c.finite);
}

function earliest(per: (Located | null)[]): [number, Located] | null {
    let best: [number, Located] | null = null;
    per.forEach((l, ch) => {
        if (l && (best === null || l.frame < best[1].frame)) best = [ch, l];
    });
    return best;
}

/** The earliest non-finite sample of the render and its channel. */
export function firstNonFinite(stats: RenderStats): [number, Located] | null {
    return earliest(stats.channels.map((c) => c.firstNonFinite));
}

/** The earliest sample above `--fail-above` and its channel. */
export function firstAbove(stats: RenderStats): [number, Located] | null {
    return earliest(stats.channels.map((c) => c.firstAbove));
}

/** Whether every output is exactly zero over a non-empty window. */
export function isSilent(stats: RenderStats): boolean {
    return stats.windowLen > 0 && stats.channels.every((c) => c.finite && c.peak === 0);
}

const MIN_NORMAL_F64 = 2.2250738585072014e-308;
const MIN_NORMAL_F32 = 1.1754943508222875e-38;

/** Accumulates the statistics of the window, frame by frame. */
export class StatsAccumulator {
    private peak: number[];
    private sumSq: number[];
    private sum: number[];
    private finite: boolean[];
    private peakAt: (number | null)[];
    private firstNonFinite: (Located | null)[];
    private firstAbove: (Located | null)[];
    private subnormal: number[];
    private subnormalAt: (number | null)[];
    private nonFiniteFrames = 0;
    private counted = 0;

    constructor(
        channels: number,
        private readonly start: number,
        private readonly limit: number | null = null,
        private readonly double = true
    ) {
        this.peak = new Array(channels).fill(0);
        this.sumSq = new Array(channels).fill(0);
        this.sum = new Array(channels).fill(0);
        this.finite = new Array(channels).fill(true);
        this.peakAt = new Array(channels).fill(null);
        this.firstNonFinite = new Array(channels).fill(null);
        this.firstAbove = new Array(channels).fill(null);
        this.subnormal = new Array(channels).fill(0);
        this.subnormalAt = new Array(channels).fill(null);
    }

    /** Records one frame; frames before the window are checked for finiteness only. */
    push(frame: number, samples: ArrayLike<number>): void {
        const inside = frame >= this.start;
        let frameNonFinite = false;
        for (let ch = 0; ch < samples.length; ch++) {
            const value = samples[ch];
            if (!Number.isFinite(value)) {
                this.finite[ch] = false;
                frameNonFinite = true;
                if (this.firstNonFinite[ch] === null) this.firstNonFinite[ch] = { frame, value };
                continue;
            }
            if (!inside) continue;
            const magnitude = Math.abs(value);
            if (magnitude > this.peak[ch]) {
                this.peak[ch] = magnitude;
                this.peakAt[ch] = frame;
            }
            if (this.limit !== null && magnitude > this.limit && this.firstAbove[ch] === null) {
                this.firstAbove[ch] = { frame, value };
            }
            this.sumSq[ch] = fmaSquare(value, this.sumSq[ch]);
            this.sum[ch] += value;
            const subnormal =
                value !== 0 && (this.double ? magnitude < MIN_NORMAL_F64 : magnitude < MIN_NORMAL_F32);
            if (subnormal) {
                this.subnormal[ch]++;
                if (this.subnormalAt[ch] === null) this.subnormalAt[ch] = frame;
            }
        }
        if (frameNonFinite) this.nonFiniteFrames++;
        if (inside) this.counted++;
    }

    finish(): RenderStats {
        const n = Math.max(this.counted, 1);
        return {
            windowStart: this.start,
            windowLen: this.counted,
            channels: this.peak.map((peak, ch) => ({
                peak,
                rms: Math.sqrt(this.sumSq[ch] / n),
                dc: this.sum[ch] / n,
                finite: this.finite[ch],
                peakAt: this.peakAt[ch],
                firstNonFinite: this.firstNonFinite[ch],
                firstAbove: this.firstAbove[ch],
                subnormal: this.subnormal[ch],
                subnormalAt: this.subnormalAt[ch],
            })),
            nonFiniteFrames: this.nonFiniteFrames,
            timing: null,
        };
    }
}

/**
 * `--segment`: the statistics of the window cut in segments of `len` frames
 * from its first frame, the last one shorter; frames before the window are
 * not given to it.
 */
export class Segmenter {
    private current: [number, StatsAccumulator] | null = null;
    private readonly done: RenderStats[] = [];

    constructor(
        private readonly len: number,
        private readonly channels: number,
        private readonly double: boolean
    ) {}

    /** Records one frame of the window. */
    push(frame: number, samples: ArrayLike<number>): void {
        if (this.current && frame >= this.current[0] + this.len) this.close();
        if (!this.current) this.current = [frame, new StatsAccumulator(this.channels, frame, null, this.double)];
        this.current[1].push(frame, samples);
    }

    private close(): void {
        if (this.current) this.done.push(this.current[1].finish());
        this.current = null;
    }

    /** The statistics of each segment, in order. */
    finish(): RenderStats[] {
        this.close();
        return this.done;
    }
}

const SPLITTER = 134217729; // 2^27 + 1

/**
 * `x * x + acc` rounded once, as Rust's `mul_add` (a fused multiply-add)
 * computes it: the square's rounding error is recovered exactly (Dekker), the
 * addition's too (Knuth's two-sum), and both are added back. This is the
 * correctly rounded result except in rare double-rounding ties.
 */
export function fmaSquare(x: number, acc: number): number {
    const p = x * x;
    if (!Number.isFinite(p) || !Number.isFinite(acc)) return p + acc;
    // Veltkamp split of x
    const t = SPLITTER * x;
    if (!Number.isFinite(t)) return p + acc;
    const hi = t - (t - x);
    const lo = x - hi;
    const e = hi * hi - p + 2 * hi * lo + lo * lo;
    const s = p + acc;
    const bb = s - p;
    const err = p - (s - bb) + (acc - bb);
    return s + (err + e);
}
