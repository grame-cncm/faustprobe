/**
 * The pitch a render plays against the one it is asked: `--describe pitch`,
 * `--describe clarity`. A port of faust-rs's `probe/pitch.rs`.
 *
 * Every 5 ms from the start of a stretch, a window of `max(18 ms, 2.2 periods)`
 * is compared with the sound `k` periods later, `k` periods lasting at least
 * 2.5 ms (one below 400 Hz, five at most). The comparison is the normalised
 * square difference of McLeod & Wyvill (*A smarter way to find pitch*, ICMC
 * 2005), the means removed:
 *
 *   d(lag) = 1 - 2 cov(x, x_lag) / (var(x) + var(x_lag))
 *
 * 0 when the sound repeats exactly, 1 when the two have nothing in common. A
 * noise `N` dB under a periodic sound reads `1 / (1 + 10^(N/10))`: 0.09 at
 * 10 dB, 0.24 at 5 dB. (A period of few samples reads a little high, up to 0.05
 * at 4 kHz and 44.1 kHz: the bottom of its dip falls between two of them.)
 *
 * - The pitch is the lag of the deepest dip of `d` within 120 cents of the
 *   period asked, interpolated by a parabola, in cents from the pitch asked at
 *   the middle of what is compared. A sound an octave above repeats at that
 *   period too: when `1/2`, `1/3` or `1/5` of the period does as well, within
 *   0.02, the sound plays that harmonic and its cents say so (+1200, ...).
 * - Its clarity is `1 - d` there, 0 when no dip is found: a noise, a silence
 *   between two sounds, or a pitch more than 120 cents away.
 *
 * What cannot be compared is left out, and counts for nothing: a window below
 * -120 dBFS, one asked no pitch from 20 Hz to 5 kHz, and one within which the
 * pitch asked moves by more than 50 cents (two notes would be mixed).
 *
 * Over a stretch, `pitch` is the median of the cents of the windows whose
 * clarity is at least 0.8, `clarity` the mean over all of them.
 */

/** Seconds between two windows. */
const HOP_SECONDS = 0.005;
/** The pitches that are followed, Hz. */
const LOWEST = 20;
const HIGHEST = 5000;
/** How far from the pitch asked the one played is searched, cents. */
const SPAN = 120;
/** The shortest window, seconds. */
const WINDOW_SECONDS = 0.018;
/** And in periods. */
const WINDOW_PERIODS = 2.2;
/** The shortest lag, seconds, which gives a high note its resolution. */
const LAG_SECONDS = 0.0025;
/** The harmonics a sound that repeats sooner may play. */
const HARMONICS = [2, 3, 5];
/** The most the pitch asked may move within a window, cents. */
const STEADY = 50;
/** The variance under which a window is silent (-120 dBFS). */
const SILENT = 1e-12;
/** The clarity from which a pitch is one. */
export const CLEAR = 0.8;
/** The smallest normal double, Rust's `f64::MIN_POSITIVE`. */
const MIN_POSITIVE = 2.2250738585072014e-308;

/** One window's pitch. */
export interface PitchFrame {
    /** Its first sample. */
    start: number;
    /** Cents from the pitch asked; `NaN` when no dip is found. */
    cents: number;
    /** 1 for a periodic sound, 0 for one that does not repeat. */
    clarity: number;
}

/** Whether a frame has a clear pitch around the one asked, no harmonic of it. */
export const isNear = (frame: PitchFrame) => frame.clarity >= CLEAR && Math.abs(frame.cents) <= SPAN;

/** Whether a pitch asked is followed. */
export const isFollowed = (hz: number) => hz >= LOWEST && hz <= HIGHEST;

/** `cents` as a ratio of frequencies. */
export const ratio = (cents: number) => Math.pow(2, cents / 1200);

/** The samples between two windows. */
export const hopSamples = (sr: number) => Math.max(Math.round(HOP_SECONDS * sr), 1);

/** Whether the first `count` pitches `asked` stay within 50 cents of the first. */
export function isSteady(asked: Float64Array, count = asked.length): boolean {
    const steady = ratio(STEADY);
    const first = asked[0];
    for (let i = 0; i < count; i++) {
        if (!(asked[i] / first <= steady && first / asked[i] <= steady)) return false;
    }
    return true;
}

/** What a window at the pitch `asked` compares; `reach` is the samples it reads, the longest lag included. */
function shapeOf(asked: number, sr: number): { periods: number; width: number; reach: number } {
    const periods = Math.min(Math.max(Math.ceil(LAG_SECONDS * asked), 1), 5);
    const width = Math.round(Math.max(WINDOW_SECONDS, WINDOW_PERIODS / asked) * sr);
    const longest = Math.trunc((((periods + 0.5) * sr) / asked) * ratio(SPAN)) + 3;
    return { periods, width, reach: width + longest };
}

/**
 * The fewest samples a stretch needs for one window of every pitch of `asked`;
 * null when none of them is followed.
 */
export function shortest(asked: ArrayLike<number>, sr: number): number | null {
    let most: number | null = null;
    let last = NaN;
    for (let i = 0; i < asked.length; i++) {
        if (asked[i] === last) continue;
        last = asked[i];
        if (isFollowed(last)) most = Math.max(most ?? 0, shapeOf(last, sr).reach);
    }
    return most;
}

/**
 * The seconds a window at the pitch `asked` lasts, and those between the two
 * sounds it compares.
 */
export function spans(asked: number, sr: number): [number, number] {
    const { periods, width } = shapeOf(asked, sr);
    return [width / sr, periods / asked];
}

/**
 * The pitch played in the middle of `signal`, Hz: that of the window there, or
 * the one asked when it has no clear one around it.
 */
export function atTheMiddle(signal: Float64Array, asked: Float64Array, sr: number): number {
    const half = Math.floor(signal.length / 2);
    const { periods, width, reach } = shapeOf(asked[half], sr);
    const start = Math.floor(Math.max(signal.length - reach, 0) / 2);
    const frame = windowAt(signal.subarray(start), asked.subarray(start), sr, start);
    if (frame === null || !isNear(frame)) return asked[half];
    // what `windowAt` counts its cents from
    const want = start + Math.floor((width + Math.trunc((periods * sr) / asked[start])) / 2);
    return asked[want] * ratio(frame.cents);
}

/** The normalised difference of `x[..width]` and `x[lag..lag + width]`. */
function difference(x: Float64Array, width: number, lag: number): number {
    let sa = 0;
    let sb = 0;
    let saa = 0;
    let sbb = 0;
    let sab = 0;
    for (let i = 0; i < width; i++) {
        const p = x[i];
        const q = x[lag + i];
        sa += p;
        sb += q;
        saa += p * p;
        sbb += q * q;
        sab += p * q;
    }
    const spread = saa - (sa * sa) / width + (sbb - (sb * sb) / width);
    return spread > MIN_POSITIVE ? 1 - (2 * (sab - (sa * sb) / width)) / spread : 1;
}

/** The variance of the first `n` samples of `x`. */
function variance(x: Float64Array, n: number): number {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += x[i];
    const mean = sum / n;
    let squares = 0;
    for (let i = 0; i < n; i++) squares += (x[i] - mean) * (x[i] - mean);
    return squares / n;
}

/**
 * The pitch of `signal`, every 5 ms, against `asked`: the pitch asked at each
 * of its samples, Hz. The windows left out are not in the result.
 */
export function track(signal: Float64Array, asked: Float64Array, sr: number): PitchFrame[] {
    const hop = hopSamples(sr);
    const frames: PitchFrame[] = [];
    for (let start = 0; start < signal.length; start += hop) {
        const frame = windowAt(signal.subarray(start), asked.subarray(start), sr, start);
        if (frame) frames.push(frame);
    }
    return frames;
}

/** The window at the start of `x`; null when it is left out. */
function windowAt(x: Float64Array, asked: Float64Array, sr: number, start: number): PitchFrame | null {
    const first = asked[0];
    if (!isFollowed(first)) return null;
    const { periods, width, reach } = shapeOf(first, sr);
    if (x.length < reach) return null;
    const compared = width + Math.trunc((periods * sr) / first);
    if (!isSteady(asked, compared)) return null;
    if (variance(x, width) < SILENT) return null;
    const want = asked[Math.floor(compared / 2)];
    const around = (periods * sr) / want;
    const span = ratio(SPAN);
    const low = Math.max(Math.trunc(around / span) - 1, 1);
    const high = Math.min(Math.trunc(around * span) + 2, x.length - width);
    const d: number[] = [];
    for (let lag = low; lag <= high; lag++) d.push(difference(x, width, lag));
    let deepest = -1;
    for (let i = 1; i < d.length - 1; i++) {
        const lag = low + i;
        if (!(lag >= around / span && lag <= around * span && d[i] <= d[i - 1] && d[i] <= d[i + 1])) continue;
        if (deepest < 0 || d[i] < d[deepest]) deepest = i;
    }
    if (deepest < 0) return { start, cents: NaN, clarity: 0 };
    const [a, b, c] = [d[deepest - 1], d[deepest], d[deepest + 1]];
    const curve = a - 2 * b + c;
    const offset = curve > 1e-15 ? (0.5 * (a - c)) / curve : 0;
    const least = Math.max(b - 0.25 * (a - c) * offset, 0);
    const period = (low + deepest + offset) / periods;
    let cents = 1200 * Math.log2(sr / period / want);
    for (const k of HARMONICS) {
        const lag = (periods + 1 / k) * period;
        const near = Math.round(lag);
        if (near + 1 + width > x.length) continue;
        const before = difference(x, width, near - 1);
        const at = difference(x, width, near);
        const after = difference(x, width, near + 1);
        const t = lag - near;
        const value = at + 0.5 * t * (after - before) + 0.5 * t * t * (before - 2 * at + after);
        if (value < least + 0.02) {
            cents += 1200 * Math.log2(k);
            break;
        }
    }
    return { start, cents, clarity: Math.min(Math.max(1 - least, 0), 1) };
}

/** The median of the cents of the windows that have a clear pitch; `NaN` without one. */
export function pitch(frames: PitchFrame[]): number {
    return median(frames.filter((f) => f.clarity >= CLEAR && Number.isFinite(f.cents)).map((f) => f.cents));
}

/** The mean clarity; `NaN` when every window is left out. */
export function clarity(frames: PitchFrame[]): number {
    let sum = 0;
    for (const f of frames) sum += f.clarity;
    return sum / frames.length;
}

/** The median of `values`, the mean of the middle two of an even number; `NaN` for none. */
export function median(values: number[]): number {
    if (values.length === 0) return NaN;
    const sorted = Float64Array.from(values).sort();
    const middle = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 0 && sorted[middle - 1] !== sorted[middle]) return 0.5 * (sorted[middle - 1] + sorted[middle]);
    return sorted[middle];
}
