/**
 * What a render is measured by beyond its statistics: `--reduce` (one number
 * per output) and `--describe` (what it sounds like, over the window and, with
 * `--describe-every`, in time). Shared by the scalar and the polyphonic renders.
 */

import {
    checkDescriptors,
    checkEvery,
    checkPitch,
    describe,
    descriptorName,
    extremes,
    follow,
    isFollowed,
    missing,
    needsPitch,
    parseDescriptors,
    stretches,
    whyNoValue,
    type AskedPitch,
    type DescribeSettings,
    type Descriptor,
    type Followed,
} from './describe.js';
import { displayF64, f64, type Json, type NumberFormat } from './number.js';
import type { Control, ControlMap } from './params.js';
import { parseRustF64, type RenderStats } from './render.js';
import type { Point, Schedule } from './schedule.js';
import { dominantFrequency, parseReduction, sfdrDb, thdDb, type Reduction } from './spectrum.js';

export interface MeasureOptions {
    reduce?: string | null;
    describe?: string | null;
    describeHop?: number;
    describeFft?: number;
    describeSpl?: number | null;
    /** `--describe-pitch`; `Measures.ask` reads it. */
    describePitch?: string | null;
    describeEvery?: number | null;
    lufsWeights?: number[] | null;
    f0?: number | null;
}

/** One render, measured. */
export interface Measured {
    reduced: number[] | null;
    described: number[];
    /** The descriptors that `--describe-every` follows. */
    followed: Followed[];
}

/** What a control of a scalar program goes through in a run. */
export interface Writes {
    controls: ControlMap;
    fixed: [string, number][];
    points: Point[];
    schedule: Schedule;
}

/** The pitch a run asks, Hz. */
interface Asked {
    /** Before the first frame, at each point of a sweep (one of a render). */
    initial: number[];
    /** The writes of `--at`, by frame. */
    writes: [number, number][];
}

/** The pitch asked at each frame of a window, in the render `point`. */
function askedTrack(asked: Asked, point: number, skip: number, window: number): Float64Array {
    let next = 0;
    let hz = asked.initial[point];
    return Float64Array.from({ length: window }, (_, i) => {
        while (next < asked.writes.length && asked.writes[next][0] <= skip + i) hz = asked.writes[next++][1];
        return hz;
    });
}

/** Every pitch asked in a window, over all the points. */
function askedSpans({ initial, writes }: Asked, skip: number, window: number): AskedPitch[] {
    const within = (frame: number) => Math.min(Math.max(frame - skip, 0), window);
    return initial.flatMap((first) => {
        const changes: [number, number][] = [[0, first], ...writes];
        return changes.map(([at, hz], i) => ({ from: within(at), to: within(changes[i + 1]?.[0] ?? Infinity), hz }));
    });
}

/** `--describe-pitch` with the descriptors that read it, and not without. */
export function checkAsked(descriptors: Descriptor[], asked: boolean): void {
    const compared = descriptors.find(needsPitch);
    if (compared && !asked) {
        throw new Error(
            `\`${descriptorName(compared)}\` compares the render with the pitch asked: give it with --describe-pitch, in Hz or as the control that asks for it`
        );
    }
    if (!compared && asked) {
        throw new Error('--describe-pitch is the pitch `pitch`, `clarity`, `noise`, `noise-band`, `vibrato` and `vibrato-rate` compare the render with; none is asked');
    }
}

/**
 * The pitch asked by the control `pitch` names, with its unit before it or
 * told by its name: `key`, `note` and `midi` are MIDI keys.
 */
function askedByControl(pitch: string, { controls, fixed, points, schedule }: Writes): Asked {
    const unit = /^(midi|hz):/.exec(pitch);
    const query = unit ? pitch.slice(unit[0].length) : pitch;
    let control: Control;
    try {
        control = controls.writable(query);
    } catch (e) {
        throw new Error(`--describe-pitch: ${(e as Error).message}`);
    }
    const label = control.path.slice(control.path.lastIndexOf('/') + 1);
    const midi = unit ? unit[1] === 'midi' : /^(key|note|midi)$/i.test(label);
    const hz = (value: number) => (midi ? 440 * Math.pow(2, (value - 69) / 12) : value);
    // the values the control takes, clamped as the render clamps them
    const written = (q: string, value: number): number | null => {
        const resolved = controls.resolve(q);
        if (resolved.kind !== 'unique' || resolved.control.path !== control.path) return null;
        return hz(controls.checkWrite(q, value).applied);
    };
    const last = (assignments: [string, number][]): number | null =>
        assignments.reduce<number | null>((before, [q, v]) => written(q, v) ?? before, null);
    const before = last(fixed) ?? hz(control.init);
    return {
        initial: points.map((point) => last(point.assignments) ?? before),
        writes: schedule.paramWrites().flatMap(([frame, q, v]) => {
            const value = written(q, v);
            return value === null ? [] : [[frame, value] as [number, number]];
        }),
    };
}

/**
 * Where the stretch `k` of `every` seconds starts, in seconds, without the
 * last digits of a product (0.15, not 0.15000000000000002).
 */
export function startOf(k: number, every: number): number {
    return Math.round(k * every * 1e9) / 1e9;
}

/** What is said of a followed descriptor; the four figures are `NaN` when no stretch has a value. */
export interface FollowedValues {
    /** Its value on each stretch (`NaN` when it has none there); null outside the `A..B` it is given. */
    values: (number | null)[];
    min: number;
    /** Where the first stretch with that value starts, seconds from the window's start. */
    minAt: number;
    max: number;
    maxAt: number;
    /** On how many of its stretches it has no value. */
    missing: number;
}

/** The values of a followed descriptor, its extremes and where they are. */
export function followedValues(followed: Followed, every: number): FollowedValues {
    const [least, most] = extremes(followed) ?? [
        [NaN, NaN],
        [NaN, NaN],
    ];
    return {
        values: followed.values,
        min: least[1],
        minAt: startOf(least[0], every),
        max: most[1],
        maxAt: startOf(most[0], every),
        missing: missing(followed),
    };
}

export class Measures {
    readonly reduction: Reduction | null;
    readonly descriptors: Descriptor[];
    readonly settings: DescribeSettings;
    private readonly f0: number | null;
    /** `--describe-every`, seconds. */
    private readonly every: number | null;
    /** `--describe-pitch`, once `ask` knows what it means. */
    private asked: Asked | null = null;

    /** Parses `--reduce` and `--describe` and checks them against the program and the window. */
    constructor(
        options: MeasureOptions,
        outputs: number,
        /** The frames of the window. */
        private readonly window: number,
        private readonly sr: number,
        /** The first of them. */
        private readonly skip = 0
    ) {
        this.reduction = options.reduce ? parseReduction(options.reduce) : null;
        this.settings = {
            hopSeconds: options.describeHop ?? 0.01,
            fft: options.describeFft ?? 2048,
            weights: options.lufsWeights && options.lufsWeights.length ? options.lufsWeights : null,
            spl: options.describeSpl ?? null,
        };
        this.descriptors = options.describe ? parseDescriptors(options.describe) : [];
        this.every = options.describeEvery ?? null;
        if (options.describe) {
            checkDescriptors(this.descriptors, this.settings, outputs, window, sr);
            checkAsked(this.descriptors, options.describePitch != null);
            if (this.every !== null) checkEvery(this.descriptors, this.every, window, sr);
        }
        this.f0 = options.f0 ?? null;
    }

    /**
     * Reads `--describe-pitch`: a frequency, or a control of a scalar program,
     * which `writes` gives (a polyphonic one has a value per voice). Called
     * once the writes are known to be valid, before any render.
     */
    ask(pitch: string | null, writes: Writes | null): void {
        if (pitch === null) return;
        const hz = parseRustF64(pitch);
        let asked: Asked;
        if (hz !== null) asked = { initial: Array.from({ length: writes?.points.length ?? 1 }, () => hz), writes: [] };
        else if (writes) asked = askedByControl(pitch, writes);
        else throw new Error(`--describe-pitch \`${pitch}\` is not a frequency in Hz: with --nvoices, every voice has its own controls`);
        checkPitch(this.descriptors, askedSpans(asked, this.skip, this.window), this.window, this.sr);
        this.asked = asked;
    }

    /** Whether a render must keep its window's samples. */
    needsSamples(): boolean {
        return this.descriptors.length > 0 || this.reduction === 'f0' || this.reduction === 'sfdr' || this.reduction === 'thd';
    }

    /** The columns of a sweep row after the swept controls. */
    header(outputs: number): string[] {
        const header: string[] = [];
        for (let ch = 0; ch < outputs; ch++) {
            if (this.reduction) header.push(`${this.reduction}_out${ch}`);
            else if (this.descriptors.length === 0) header.push(`peak_out${ch}`, `rms_out${ch}`, `dc_out${ch}`);
        }
        header.push(...this.descriptors.map(descriptorName));
        if (this.every !== null) {
            for (const name of this.descriptors.filter(isFollowed).map(descriptorName)) {
                header.push(...['min', 'min_at', 'max', 'max_at', 'missing'].map((of) => `${name}_${of}`));
            }
        }
        return header;
    }

    /** Measures one render, that of the point `point` of a sweep. */
    measure(stats: RenderStats, collected: ArrayLike<number>[], point = 0): Measured {
        const reduced = this.reduction
            ? stats.channels.map((c, ch) => {
                  switch (this.reduction!) {
                      case 'rms':
                          return c.rms;
                      case 'peak':
                          return c.peak;
                      case 'energy':
                          return c.rms * c.rms * stats.windowLen;
                      case 'dc':
                          return c.dc;
                      case 'f0':
                          return dominantFrequency(collected[ch], this.sr);
                      case 'sfdr':
                          return sfdrDb(collected[ch], this.sr, this.f0 ?? 0);
                      case 'thd':
                          return thdDb(collected[ch], this.sr, this.f0 ?? 0);
                  }
              })
            : null;
        if (this.descriptors.length === 0) return { reduced, described: [], followed: [] };
        const { sr, descriptors, settings, every } = this;
        const asked = this.asked ? askedTrack(this.asked, point, this.skip, this.window) : [];
        return {
            reduced,
            described: describe(collected, sr, descriptors, settings, asked),
            followed: every === null ? [] : follow(collected, sr, descriptors, settings, asked, every),
        };
    }

    /** A sweep row's measured columns. */
    row(m: Measured, stats: RenderStats, fmt: NumberFormat): string[] {
        const row: string[] = [];
        if (m.reduced && this.reduction) {
            row.push(...m.reduced.map((v) => (this.reduction === 'peak' ? fmt.sample(v) : fmt.computed(v))));
        } else if (this.descriptors.length === 0) {
            for (const c of stats.channels) row.push(fmt.sample(c.peak), fmt.computed(c.rms), fmt.computed(c.dc));
        }
        row.push(...m.described.map((v) => fmt.computed(v)));
        for (const followed of m.followed) {
            const f = followedValues(followed, this.every!);
            row.push(...[f.min, f.minAt, f.max, f.maxAt].map((v) => fmt.computed(v)), String(f.missing));
        }
        return row;
    }

    reducedJson(m: Measured): [string, Json] | null {
        if (!this.reduction || !m.reduced) return null;
        return [this.reduction, m.reduced.map(f64)];
    }

    /** What `--describe` and `--describe-every` add to a render's JSON entry; nothing without them. */
    describeJson(m: Measured): { [k: string]: Json } {
        if (this.descriptors.length === 0) return {};
        const described = Object.fromEntries(this.descriptors.map((d, i) => [descriptorName(d), f64(m.described[i])]));
        if (this.every === null) return { describe: described };
        const every = this.every;
        const at = Array.from({ length: stretches(this.window, every, this.sr) }, (_, k) => f64(startOf(k, every)));
        const descriptors = m.followed.map((followed): [string, Json] => {
            const f = followedValues(followed, every);
            return [
                descriptorName(followed.descriptor),
                {
                    values: f.values.map((v) => (v === null ? null : f64(v))),
                    min: f64(f.min),
                    min_at: f64(f.minAt),
                    max: f64(f.max),
                    max_at: f64(f.maxAt),
                    missing: f.missing,
                },
            ];
        });
        return { describe: described, describe_every: { seconds: f64(every), at, descriptors: Object.fromEntries(descriptors) } };
    }

    /** `# describe NAME=VALUE ...` and the notes on missing values. */
    lines(m: Measured, fmt: NumberFormat): string[] {
        if (this.descriptors.length === 0) return [];
        const pairs = this.descriptors.map((d, i) => `${descriptorName(d)}=${fmt.computed(m.described[i])}`);
        const lines = [`# describe ${pairs.join(' ')}`];
        this.descriptors.forEach((d, i) => {
            const why = whyNoValue(d, m.described[i]);
            if (why) lines.push(`# note: ${descriptorName(d)} is ${why[0]}: ${why[1]}`);
        });
        if (this.every !== null) lines.push(...this.everyLines(this.every, m.followed, fmt));
        return lines;
    }

    /**
     * The `# every` lines: the values of each stretch, then the extremes of
     * each descriptor and where they are, and on how many stretches it has no
     * value.
     */
    private everyLines(every: number, all: Followed[], fmt: NumberFormat): string[] {
        const lines: string[] = [];
        for (let k = 0; k < stretches(this.window, every, this.sr); k++) {
            const pairs = all.flatMap(({ descriptor, values }) => {
                const value = values[k];
                return value === null ? [] : [`${descriptorName(descriptor)}=${fmt.computed(value)}`];
            });
            if (pairs.length === 0) continue;
            lines.push(`# every ${k} ${displayF64(startOf(k, every))}..${displayF64(startOf(k + 1, every))} ${pairs.join(' ')}`);
        }
        for (const followed of all) {
            const name = descriptorName(followed.descriptor);
            const f = followedValues(followed, every);
            if (!Number.isNaN(f.min)) {
                lines.push(
                    `# every ${name}: min=${fmt.computed(f.min)} at ${displayF64(f.minAt)}, max=${fmt.computed(f.max)} at ${displayF64(f.maxAt)}`
                );
            }
            const why = f.missing > 0 ? whyNoValue(followed.descriptor, NaN) : null;
            if (why) {
                const of = f.values.filter((v) => v !== null).length;
                lines.push(`# note: ${name} is ${why[0]} on ${f.missing} of ${of} stretch(es): ${why[1]}`);
            }
        }
        return lines;
    }

    /** After a sweep: for each descriptor missing somewhere, at how many points and why. */
    sweepNotes(all: Measured[]): string[] {
        const notes: string[] = [];
        this.descriptors.forEach((d, index) => {
            const missing = all.map((m) => whyNoValue(d, m.described[index])).filter((w) => w !== null) as [string, string][];
            if (missing.length) {
                notes.push(`# note: ${descriptorName(d)} is ${missing[0][0]} at ${missing.length} of ${all.length} point(s): ${missing[0][1]}`);
            }
        });
        return notes;
    }
}
