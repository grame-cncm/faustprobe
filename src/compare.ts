/** Sample-by-sample comparison of two renders (`--compare`, `--ref`, `--check`). */

/** The window of a render: its first frame and one array per output. */
export interface Samples {
    start: number;
    channels: Float64Array[];
}

export interface Tolerance {
    abs: number;
    rel: number;
}

export interface Disagreement {
    frame: number;
    value: number;
    reference: number;
}

export interface ChannelDiff {
    identical: boolean;
    maxAbs: number;
    maxAbsAt: number | null;
    maxRel: number;
    /** The RMS of `a - b` over the reference's, both over the finite pairs. */
    rmsRel: number;
    firstBeyond: Disagreement | null;
}

export interface Comparison {
    channels: [number, ChannelDiff][];
}

export function agrees(c: Comparison): boolean {
    return c.channels.every(([, d]) => d.firstBeyond === null);
}

/** Whether every compared output has the very same bits. */
export function identical(c: Comparison): boolean {
    return c.channels.every(([, d]) => d.identical);
}

export function firstBeyond(c: Comparison): [number, Disagreement] | null {
    let best: [number, Disagreement] | null = null;
    for (const [ch, d] of c.channels) {
        if (d.firstBeyond && (best === null || d.firstBeyond.frame < best[1].frame)) best = [ch, d.firstBeyond];
    }
    return best;
}

const sameBits = (() => {
    const buffer = new Float64Array(2);
    const bits = new BigUint64Array(buffer.buffer);
    return (a: number, b: number) => {
        buffer[0] = a;
        buffer[1] = b;
        return bits[0] === bits[1];
    };
})();

/**
 * Compares a render with a reference of the same shape: per output the
 * largest difference and where, the RMS of the difference, and the first frame
 * beyond `|a - b| <= abs + rel * peak(reference)`. A zero tolerance is bit
 * equality.
 */
export function compare(render: Samples, reference: Samples, tolerance: Tolerance, outputs: number[] | null = null): Comparison {
    if (render.channels.length !== reference.channels.length) {
        throw new Error(`the render has ${render.channels.length} output(s) and the reference ${reference.channels.length}`);
    }
    const frames = (s: Samples) => (s.channels.length ? s.channels[0].length : 0);
    if (frames(render) !== frames(reference)) {
        throw new Error(`the render's window holds ${frames(render)} frames and the reference ${frames(reference)}`);
    }
    if (render.start !== reference.start) {
        throw new Error(`the render's window starts at frame ${render.start} and the reference's at ${reference.start}`);
    }
    const which = outputs ?? render.channels.map((_, i) => i);
    const channels: [number, ChannelDiff][] = [];
    for (const ch of which) {
        const a = render.channels[ch];
        const b = reference.channels[ch];
        if (!a || !b) throw new Error(`output ${ch} does not exist: the renders have ${render.channels.length} output(s)`);
        channels.push([ch, compareChannel(a, b, render.start, tolerance)]);
    }
    return { channels };
}

function compareChannel(a: Float64Array, b: Float64Array, start: number, tolerance: Tolerance): ChannelDiff {
    let peak = 0;
    for (const v of b) if (Number.isFinite(v)) peak = Math.max(peak, Math.abs(v));
    const limit = tolerance.abs + tolerance.rel * peak;
    const exact = tolerance.abs === 0 && tolerance.rel === 0;
    const diff: ChannelDiff = { identical: true, maxAbs: 0, maxAbsAt: null, maxRel: 0, rmsRel: 0, firstBeyond: null };
    let error = 0;
    let energy = 0;
    for (let k = 0; k < a.length; k++) {
        const value = a[k];
        const reference = b[k];
        if (Number.isFinite(value) && Number.isFinite(reference)) {
            error += (value - reference) * (value - reference);
            energy += reference * reference;
        }
        if (sameBits(value, reference)) continue;
        diff.identical = false;
        const distance = Math.abs(value - reference);
        if (distance > diff.maxAbs) {
            diff.maxAbs = distance;
            diff.maxAbsAt = start + k;
        }
        const beyond = exact || !Number.isFinite(value) || !Number.isFinite(reference) || distance > limit;
        if (beyond && diff.firstBeyond === null) diff.firstBeyond = { frame: start + k, value, reference };
    }
    diff.maxRel = ratio(diff.maxAbs, peak);
    diff.rmsRel = ratio(Math.sqrt(error), Math.sqrt(energy));
    return diff;
}

/** A difference over what it is relative to: zero without a difference, infinite against silence. */
function ratio(difference: number, reference: number): number {
    return difference === 0 ? 0 : reference > 0 ? difference / reference : Infinity;
}
