/**
 * Clicks: `--describe click` and `--describe click-at`. A port of faust-rs's
 * `probe/clicks.rs`.
 *
 * A click is a jump of a sound or of its slope that nothing around it explains.
 * The second difference `|x[n+1] - 2 x[n] + x[n-1]|` of an output is compared
 * with the largest one from 2 to 50 ms before and after, or with 1e-5
 * (-100 dBFS) where the sound is quieter:
 *
 * - a sound that repeats at 20 Hz or more, however sharp its edges, has the
 *   same jumps around and reads about 0 dB; a noise reads 1 to 4 dB;
 * - a cut, a step or a corner in a smooth sound reads tens of dB: more at a
 *   higher sample rate, where a smooth sound bends less from a sample to the
 *   next.
 *
 * `click` is the largest ratio of a stretch over every output, dB (`-inf` for a
 * silence), `click-at` when it is, in seconds from the window's start, `NaN`
 * under 6 dB: nothing there is a click.
 *
 * Jumps that repeat within 50 ms hide one another: a control read once per
 * block, a train of clicks at 20 Hz or more, are a buzz, not clicks. The onset
 * of a struck sound is a corner, and reads as one: measure after it. What
 * happens at the first and the last sample of the window has no neighbour and
 * is not seen.
 */

import { maxF64 } from './number.js';

/** The surroundings, seconds: from here */
const NEAR_SECONDS = 0.002;
/** to there. */
const FAR_SECONDS = 0.05;
/** The jump under which nothing is heard (-100 dBFS). */
const FLOOR = 1e-5;
/** The ratio from which there is a click (6 dB). */
const CLICK = 2;

/** The fewest samples of a window whose clicks have surroundings. */
export function shortest(sr: number): number {
    return Math.round(2 * FAR_SECONDS * sr);
}

/** The largest of `x[i..i + n]` for each `i`, what lies beyond the end being 0. */
export function slidingMax(x: Float64Array, n: number): Float64Array {
    const largest = new Float64Array(x.length);
    // the candidates, the largest first, from the end of `x`
    const queue = new Int32Array(x.length);
    let head = 0;
    let tail = 0;
    for (let i = x.length - 1; i >= 0; i--) {
        while (tail > head && x[queue[tail - 1]] <= x[i]) tail--;
        queue[tail++] = i;
        if (queue[head] >= i + n) head++;
        largest[i] = x[queue[head]];
    }
    return largest;
}

/**
 * At each sample, how many times its jump is the largest around it, the
 * outputs' largest.
 */
export function track(channels: ArrayLike<number>[], sr: number): Float64Array {
    const near = Math.max(Math.round(NEAR_SECONDS * sr), 2);
    const far = Math.max(Math.round(FAR_SECONDS * sr), near);
    const ratios = new Float64Array(channels.length > 0 ? channels[0].length : 0);
    for (const x of channels) {
        // as many zeros before the start as the surroundings reach
        const jumps = new Float64Array(far + x.length);
        for (let n = 1; n < x.length - 1; n++) jumps[far + n] = Math.abs(x[n + 1] - 2 * x[n] + x[n - 1]);
        const around = slidingMax(jumps, far - near + 1);
        for (let n = 0; n < ratios.length; n++) {
            const after = far + n + near < around.length ? around[far + n + near] : 0;
            const level = jumps[far + n] / maxF64(maxF64(around[n], after), FLOOR);
            ratios[n] = maxF64(level, ratios[n]);
        }
    }
    return ratios;
}

const largestRatio = (ratios: Float64Array) => ratios.reduce((most, r) => maxF64(most, r), 0);

/** The largest ratio of a stretch of `track`, dB. */
export function largest(ratios: Float64Array): number {
    return 20 * Math.log10(largestRatio(ratios));
}

/**
 * Where the click of a stretch of `track` is, in samples: the first of its
 * largest ratios, but for the last digits. Null when there is none.
 */
export function place(ratios: Float64Array): number | null {
    const most = largestRatio(ratios);
    if (most < CLICK) return null;
    const first = ratios.findIndex((r) => r >= most * (1 - 1e-6));
    return first < 0 ? null : first;
}
