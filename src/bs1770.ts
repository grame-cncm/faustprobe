/**
 * ITU-R BS.1770-4 / EBU R 128 loudness: K-weighting, gated integrated
 * loudness, momentary and short-term maxima, loudness range (EBU Tech 3342),
 * sample peak and true peak. A port of faust-rs's `probe/bs1770.rs`.
 */

export const ABSOLUTE_GATE = -70;
export const RELATIVE_GATE = -10;
export const LRA_RELATIVE_GATE = -20;
/** A 400 ms block is four 100 ms steps. */
export const BLOCK_STEPS = 4;
/** A 3 s short-term block is thirty steps. */
export const SHORT_TERM_STEPS = 30;
/** Centre of the K-weighting shelf, Hz. */
export const SHELF_HZ = 1681.974450955533;

interface Biquad {
    b: [number, number, number];
    a: [number, number, number];
}

function runBiquad(f: Biquad, x: Float64Array): void {
    const [b0, b1, b2] = f.b;
    const [, a1, a2] = f.a;
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < x.length; i++) {
        const input = x[i];
        const output = b0 * input + s1;
        s1 = b1 * input - a1 * output + s2;
        s2 = b2 * input - a2 * output;
        x[i] = output;
    }
}

/** The two K-weighting biquads at a sample rate (the BS.1770 filters, re-derived for any rate). */
export function kWeighting(sr: number): { shelf: Biquad; highpass: Biquad } {
    const g = 3.999843853973347;
    let q = 0.7071752369554196;
    let k = Math.tan((Math.PI * SHELF_HZ) / sr);
    const vh = Math.pow(10, g / 20);
    const vb = Math.pow(vh, 0.4996667741545416);
    let a0 = 1 + k / q + k * k;
    const shelf: Biquad = {
        b: [(vh + (vb * k) / q + k * k) / a0, (2 * (k * k - vh)) / a0, (vh - (vb * k) / q + k * k) / a0],
        a: [1, (2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0],
    };
    const f0 = 38.13547087602444;
    q = 0.5003270373238773;
    k = Math.tan((Math.PI * f0) / sr);
    a0 = 1 + k / q + k * k;
    const highpass: Biquad = { b: [1, -2, 1], a: [1, (2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0] };
    return { shelf, highpass };
}

/** Samples of a 100 ms step. */
export function stepSamples(sr: number): number {
    return Math.max(Math.round(sr / 10), 1);
}

/** LUFS of a mean weighted power. */
export function lufsOf(power: number): number {
    return -0.691 + 10 * Math.log10(power);
}

/** Per-sample weighted sum of the K-weighted squares of the channels. */
export function weightedPower(channels: ArrayLike<number>[], sr: number, weights: number[]): Float64Array {
    const len = channels.length > 0 ? channels[0].length : 0;
    const k = kWeighting(sr);
    const power = new Float64Array(len);
    channels.forEach((x, ch) => {
        const g = weights[ch];
        if (g === 0) return;
        const y = Float64Array.from(x as ArrayLike<number>);
        runBiquad(k.shelf, y);
        runBiquad(k.highpass, y);
        for (let i = 0; i < len; i++) power[i] += g * y[i] * y[i];
    });
    return power;
}

/** Mean power of every block of `steps` steps, hopping by one step. */
function steppedMeans(power: Float64Array, step: number, steps: number): number[] {
    const sums: number[] = [];
    for (let start = 0; start + step <= power.length; start += step) {
        let s = 0;
        for (let i = start; i < start + step; i++) s += power[i];
        sums.push(s);
    }
    const len = step * steps;
    const out: number[] = [];
    for (let i = 0; i + steps <= sums.length; i++) {
        let s = 0;
        for (let j = i; j < i + steps; j++) s += sums[j];
        out.push(s / len);
    }
    return out;
}

/** Gated integrated loudness, LUFS; `-inf` when every block is below the absolute gate. */
export function integrated(power: Float64Array, sr: number): number {
    const blocks = steppedMeans(power, stepSamples(sr), BLOCK_STEPS);
    const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
    const absolute = blocks.filter((z) => lufsOf(z) > ABSOLUTE_GATE);
    if (absolute.length === 0) return -Infinity;
    const relative = lufsOf(mean(absolute)) + RELATIVE_GATE;
    const gated = absolute.filter((z) => lufsOf(z) > relative);
    return lufsOf(mean(gated));
}

/** Largest loudness of a sliding window of `len` samples, at any sample. */
export function maxSliding(power: Float64Array, len: number): number {
    if (len === 0 || power.length < len) return -Infinity;
    let best = 0;
    let sum = 0;
    for (let start = 0; start <= power.length - len; start++) {
        if (start % len === 0) {
            sum = 0;
            for (let i = start; i < start + len; i++) sum += power[i];
        } else {
            sum += power[start + len - 1] - power[start - 1];
        }
        best = Math.max(best, sum);
    }
    return lufsOf(best / len);
}

/** Loudness range, LU (EBU Tech 3342): 10th to 95th percentile of the gated short-term levels. */
export function loudnessRange(power: Float64Array, sr: number): number {
    const levels = steppedMeans(power, stepSamples(sr), SHORT_TERM_STEPS)
        .map(lufsOf)
        .filter((l) => l >= ABSOLUTE_GATE);
    if (levels.length === 0) return NaN;
    const meanPower = levels.map((l) => Math.pow(10, l / 10)).reduce((a, b) => a + b, 0) / levels.length;
    const relative = 10 * Math.log10(meanPower) + LRA_RELATIVE_GATE;
    const gated = levels.filter((l) => l >= relative).sort((a, b) => a - b);
    const rank = (percent: number) => Math.floor(((gated.length - 1) * percent + 50) / 100);
    return gated[rank(95)] - gated[rank(10)];
}

/** Largest sample magnitude of all channels, dBFS, over the samples `[from, to)`. */
export function samplePeak(channels: ArrayLike<number>[], from = 0, to = Infinity): number {
    let peak = 0;
    for (const x of channels) for (let i = from; i < Math.min(x.length, to); i++) peak = Math.max(peak, Math.abs(x[i]));
    return 20 * Math.log10(peak);
}

/** Oversampling factor of the true-peak meter. */
export function oversampling(sr: number): number {
    return sr < 96000 ? 4 : sr < 192000 ? 2 : 1;
}

const INTERPOLATOR_TAPS = 49;

function interpolator(f: number): Float64Array {
    const centre = Math.floor(INTERPOLATOR_TAPS / 2);
    const h = new Float64Array(INTERPOLATOR_TAPS);
    for (let k = 0; k < INTERPOLATOR_TAPS; k++) {
        const t = (Math.PI * (k - centre)) / f;
        const sinc = t === 0 ? 1 : Math.sin(t) / t;
        const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / (INTERPOLATOR_TAPS - 1));
        h[k] = sinc * window;
    }
    return h;
}

/** True peak, dBTP: 4x (2x from 96 kHz) oversampled by a 49-tap windowed sinc. */
export function truePeak(channels: ArrayLike<number>[], sr: number): number {
    const f = oversampling(sr);
    if (f === 1) return samplePeak(channels);
    const h = interpolator(f);
    let peak = 0;
    for (const x of channels) {
        if (x.length === 0) continue;
        const last = x.length - 1;
        for (let q = INTERPOLATOR_TAPS - 1; q <= last * f; q++) {
            let acc = 0;
            for (let k = q % f; k < INTERPOLATOR_TAPS; k += f) acc += h[k] * x[(q - k) / f];
            peak = Math.max(peak, Math.abs(acc));
        }
    }
    return 20 * Math.log10(Math.max(peak, Math.pow(10, samplePeak(channels) / 20)));
}
