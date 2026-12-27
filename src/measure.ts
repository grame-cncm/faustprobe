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
    midCancels,
    missing,
    needsPitch,
    parseDescriptors,
    readsTheMid,
    stretches,
    whyNoValue,
    type AskedPitch,
    type DescribeSettings,
    type Descriptor,
    type Followed,
} from './describe.js';
import { differenceOf, floorOf, isLevel, largestOf, limitAround, Tolerances, unitOf, withUnit, type Limit } from './likeness.js';
import { displayF64, f64, type Json, type NumberFormat } from './number.js';
import type { Control, ControlMap } from './params.js';
import { parseRustF64, type RenderStats } from './render.js';
import type { Point, Schedule } from './schedule.js';
import { dominantFrequency, parseReduction, sfdrDb, thdDb, type Reduction } from './spectrum.js';

/** `--describe-outputs`: what the descriptors of the mid read, it or each output by itself. */
export type DescribeOutputs = 'mid' | 'each';

/** A descriptor, and the output it is read on alone: null for one that reads the mid, or every output. */
export interface Reading {
    descriptor: Descriptor;
    output: number | null;
}

/** Its column in a sweep's rows: `band:1000_out0`. */
function columnOf({ descriptor, output }: Reading): string {
    return output === null ? descriptorName(descriptor) : `${descriptorName(descriptor)}_out${output}`;
}

/** What a note or an extreme is about: `band:1000 of out0`. */
function readingName({ descriptor, output }: Reading): string {
    return output === null ? descriptorName(descriptor) : `${descriptorName(descriptor)} of out${output}`;
}

/** What comes before the values read on an output in a line. */
function ofOutput(output: number | null): string {
    return output === null ? '' : `out${output}: `;
}

/** What is read of a render, in the order of a sweep's columns: by descriptor, then by output. */
export function readingsOf(descriptors: Descriptor[], outputs: DescribeOutputs, count: number): Reading[] {
    return descriptors.flatMap((descriptor): Reading[] =>
        outputs === 'each' && readsTheMid(descriptor)
            ? Array.from({ length: count }, (_, output) => ({ descriptor, output }))
            : [{ descriptor, output: null }]
    );
}

/** What is read together, in the order it is printed: each output, then the mid or every output. */
function groupsOf(outputs: DescribeOutputs, count: number): (number | null)[] {
    return [...(outputs === 'each' ? Array.from({ length: count }, (_, ch) => ch) : []), null];
}

/** The values of the readings, and of those that `--describe-every` follows. */
export function readAll(
    readings: Reading[],
    channels: ArrayLike<number>[],
    sr: number,
    settings: DescribeSettings,
    asked: ArrayLike<number>,
    every: number | null
): { described: number[]; followed: FollowedReading[] } {
    const described: number[] = new Array(readings.length).fill(NaN);
    const followed: (FollowedReading | undefined)[] = new Array(readings.length);
    for (const output of new Set(readings.map((r) => r.output))) {
        const places = readings.flatMap((r, k) => (r.output === output ? [k] : []));
        const descriptors = places.map((k) => readings[k].descriptor);
        const heard = output === null ? channels : [channels[output]];
        describe(heard, sr, descriptors, settings, asked).forEach((value, i) => (described[places[i]] = value));
        if (every === null) continue;
        const kept = places.filter((k) => isFollowed(readings[k].descriptor));
        follow(heard, sr, descriptors, settings, asked, every).forEach((f, i) => (followed[kept[i]] = { ...f, output }));
    }
    return { described, followed: followed.filter((f) => f !== undefined) };
}

/** What is said of a mid in which the outputs cancel, and why it matters. */
const CANCELS = '# note: the mid of the outputs is more than 60 dB below them';
const CANCELS_WHY = ': they cancel (see --describe-outputs each)';

export interface MeasureOptions {
    reduce?: string | null;
    describe?: string | null;
    describeHop?: number;
    describeFft?: number;
    describeSpl?: number | null;
    /** `--describe-pitch`; `Measures.ask` reads it. */
    describePitch?: string | null;
    describeEvery?: number | null;
    describeOutputs?: DescribeOutputs;
    /** `--describe-tolerance` and `--describe-floor`, for `Measures.against`. */
    describeTolerance?: string | null;
    describeFloor?: number | null;
    /** Whether a second render is compared with, which the two need. */
    comparing?: boolean;
    lufsWeights?: number[] | null;
    f0?: number | null;
}

/** A reading that `--describe-every` follows. */
export interface FollowedReading extends Followed {
    output: number | null;
}

/** One render, measured. */
export interface Measured {
    reduced: number[] | null;
    /** The values of the readings. */
    described: number[];
    /** The readings that `--describe-every` follows. */
    followed: FollowedReading[];
    /** Whether the outputs cancel in the mid that a descriptor reads. */
    cancels: boolean;
}

/** A reading on a render and on its reference. */
interface DescribedPair {
    reading: Reading;
    value: number;
    reference: number;
    /** Null when the two are the same. */
    diff: number | null;
    limit: Limit | null;
}

/** The descriptors of a render against those of its reference. */
export interface Likeness {
    pairs: DescribedPair[];
    /**
     * The followed readings: the RMS of the differences over the stretches, the
     * largest and the start of its stretch, seconds; null when every stretch has the
     * same value.
     */
    followed: { reading: Reading; apart: { rms: number; max: number; at: number } | null }[];
    /** The level under which levels are not told apart, dB. */
    floor: number | null;
}

/** How far under the reference a level is read, dB, without `--describe-floor`. */
const FLOOR = 60;

/** Whether a pair is within its tolerance; null without one. */
function pairAgrees({ diff, limit, reference }: DescribedPair): boolean | null {
    if (limit === null) return null;
    return diff === null || Math.abs(diff) <= limitAround(limit, reference);
}

/** Whether a reading is on one of the outputs compared (null for all), or on more than one output. */
function isCompared(reading: Reading, outputs: number[] | null): boolean {
    return reading.output === null || outputs === null || outputs.includes(reading.output);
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
    /** What is read of a render: the descriptors, each on every output under `--describe-outputs each`. */
    private readonly readings: Reading[];
    private readonly describeOutputs: DescribeOutputs;
    private readonly f0: number | null;
    /** `--describe-every`, seconds. */
    private readonly every: number | null;
    /** `--describe-tolerance` and `--describe-floor`. */
    private readonly tolerances: Tolerances | null;
    private readonly below: number;
    /** `--describe-pitch`, once `ask` knows what it means. */
    private asked: Asked | null = null;

    /** Parses `--reduce` and `--describe` and checks them against the program and the window. */
    constructor(
        options: MeasureOptions,
        private readonly outputs: number,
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
        this.describeOutputs = options.describeOutputs ?? 'mid';
        this.readings = readingsOf(this.descriptors, this.describeOutputs, outputs);
        this.every = options.describeEvery ?? null;
        if (options.describe) {
            checkDescriptors(this.descriptors, this.settings, outputs, window, sr);
            checkAsked(this.descriptors, options.describePitch != null);
            if (this.every !== null) checkEvery(this.descriptors, this.every, window, sr);
        }
        this.f0 = options.f0 ?? null;
        for (const [flag, given] of [
            ['--describe-tolerance', options.describeTolerance != null],
            ['--describe-floor', options.describeFloor != null],
        ] as [string, boolean][]) {
            if (given && !options.comparing) {
                throw new Error(`${flag} is for the descriptors of two renders: it needs --compare or --ref`);
            }
        }
        this.below = options.describeFloor ?? FLOOR;
        if (!(Number.isFinite(this.below) && this.below >= 0)) throw new Error('--describe-floor must be a non-negative number of dB');
        this.tolerances = options.describeTolerance != null ? new Tolerances(options.describeTolerance, this.descriptors) : null;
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
        header.push(...this.readings.map(columnOf));
        if (this.every !== null) {
            for (const name of this.readings.filter((r) => isFollowed(r.descriptor)).map(columnOf)) {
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
        if (this.descriptors.length === 0) return { reduced, described: [], followed: [], cancels: false };
        return {
            reduced,
            ...this.read(collected, point),
            cancels: this.describeOutputs === 'mid' && this.descriptors.some(readsTheMid) && midCancels(collected),
        };
    }

    /** The readings of a window, and those followed, in the render `point` of a sweep. */
    private read(collected: ArrayLike<number>[], point: number): { described: number[]; followed: FollowedReading[] } {
        const asked = this.asked ? askedTrack(this.asked, point, this.skip, this.window) : [];
        return readAll(this.readings, collected, this.sr, this.settings, asked, this.every);
    }

    /**
     * What was measured on a render against the same on the window `reference`;
     * null without `--describe`. What is read of an output that `outputs`
     * leaves out is not compared (null for all).
     */
    against(m: Measured, reference: ArrayLike<number>[], point: number, outputs: number[] | null): Likeness | null {
        if (this.descriptors.length === 0) return null;
        const floor = floorOf(reference, this.below);
        const other = this.read(reference, point);
        const pairs = this.readings
            .map((reading, i) => ({
                reading,
                value: m.described[i],
                reference: other.described[i],
                diff: differenceOf(reading.descriptor, m.described[i], other.described[i], floor),
                limit: this.tolerances?.of(reading.descriptor) ?? null,
            }))
            .filter(({ reading }) => isCompared(reading, outputs));
        const followed = m.followed
            .map(({ descriptor, output, values }, f) => {
                const places: number[] = [];
                const found: (number | null)[] = [];
                values.forEach((value, k) => {
                    const there = other.followed[f].values[k];
                    if (value === null || there === null) return;
                    places.push(k);
                    found.push(differenceOf(descriptor, value, there, floor));
                });
                const reading = { descriptor, output };
                if (found.every((d) => d === null)) return { reading, apart: null };
                const diffs = found.map((d) => d ?? 0);
                const [at, max] = largestOf(diffs)!;
                const rms = Math.sqrt(diffs.reduce((sum, d) => sum + d * d, 0) / diffs.length);
                return { reading, apart: { rms, max, at: startOf(places[at], this.every!) } };
            })
            .filter(({ reading }) => isCompared(reading, outputs));
        return { pairs, followed, floor };
    }

    /** Whether `--describe-tolerance` judges the descriptors. */
    judges(): boolean {
        return this.tolerances !== null;
    }

    /**
     * The line that says within what the descriptors are compared: with the floor
     * of a render, or null before the rows of a sweep, whose references have each
     * their own.
     */
    likenessHeading(likeness: Likeness | null, fmt: NumberFormat): string[] {
        if (this.descriptors.length === 0) return [];
        let heading = `# compare describe: ${this.tolerances ? `tolerance ${this.tolerances.text()}` : 'no tolerance given'}`;
        if (this.descriptors.some(isLevel)) {
            if (likeness === null) heading += `, levels read down to ${displayF64(this.below)} dB below the reference`;
            else if (likeness.floor !== null) heading += `, levels read down to ${fmt.computed(likeness.floor)} dB`;
        }
        return [heading];
    }

    /** The columns a comparison adds to a sweep's rows, and their fields for one point. */
    likenessHeader(outputs: number[] | null): string[] {
        return this.readings.filter((r) => isCompared(r, outputs)).map((r) => `${columnOf(r)}_diff`);
    }

    likenessRow(likeness: Likeness | null, fmt: NumberFormat): string[] {
        return (likeness?.pairs ?? []).map(({ diff }) => fmt.computed(diff ?? 0));
    }

    /** The `# compare` lines of one render's descriptors. */
    likenessLines(likeness: Likeness, fmt: NumberFormat): string[] {
        const lines = this.likenessHeading(likeness, fmt);
        for (const output of groupsOf(this.describeOutputs, this.outputs)) {
            for (const pair of likeness.pairs) {
                if (pair.reading.output !== output) continue;
                const { descriptor } = pair.reading;
                let line = `# compare describe${output === null ? '' : ` out${output}`}: ${descriptorName(descriptor)}=${fmt.computed(pair.value)}`;
                if (pair.diff === null) line += ', identical';
                else {
                    line += ` vs ${fmt.computed(pair.reference)}, diff=${withUnit(fmt.computed(pair.diff), unitOf(descriptor))}`;
                    if (this.tolerances) {
                        const agrees = pairAgrees(pair);
                        line += agrees === null ? ', no tolerance given' : agrees ? ', within tolerance' : ', beyond tolerance';
                    }
                }
                lines.push(line);
            }
        }
        for (const { reading, apart } of likeness.followed) {
            const number = (v: number) => withUnit(fmt.computed(v), unitOf(reading.descriptor));
            const said = apart ? `rms=${number(apart.rms)}, max=${number(apart.max)} at ${displayF64(apart.at)}` : 'identical';
            lines.push(`# compare every ${readingName(reading)}: ${said}`);
        }
        return lines;
    }

    /** After a sweep's rows: the largest difference of each reading, and the row that has it. */
    likenessSummary(all: Likeness[], fmt: NumberFormat): string[] {
        if (all.length === 0) return [];
        if (all.every((l) => l.pairs.every((p) => p.diff === null))) return ['# compare describe: identical at every point'];
        return all[0].pairs.map(({ reading }, place) => {
            const [row, most] = largestOf(all.map((l) => l.pairs[place].diff ?? 0))!;
            const number = withUnit(fmt.computed(most), unitOf(reading.descriptor));
            return `# compare describe: largest diff of ${columnOf(reading)}=${number} at row ${row + 1}`;
        });
    }

    /** The first reading beyond its tolerance, with both values. */
    firstBeyond(likeness: Likeness, fmt: NumberFormat): string | null {
        const pair = likeness.pairs.find((p) => pairAgrees(p) === false);
        if (!pair) return null;
        const { descriptor, output } = pair.reading;
        const place = output === null ? '' : `, out${output}`;
        return `${descriptorName(descriptor)}${place}: ${fmt.computed(pair.value)} vs ${fmt.computed(pair.reference)}`;
    }

    /** What the descriptors add to the `compare` object of a render's JSON entry. */
    likenessJson({ pairs, followed, floor }: Likeness): { [k: string]: Json } {
        const named = ({ descriptor, output }: Reading) => ({ name: descriptorName(descriptor), output, unit: unitOf(descriptor) });
        const json: { [k: string]: Json } = {
            describe: pairs.map((pair) => ({
                ...named(pair.reading),
                value: f64(pair.value),
                reference: f64(pair.reference),
                diff: f64(pair.diff ?? 0),
                tolerance: pair.limit ? f64(limitAround(pair.limit, pair.reference)) : null,
                agrees: pairAgrees(pair),
            })),
            describe_floor: floor === null ? null : f64(floor),
        };
        if (followed.length) {
            json.describe_every = followed.map(({ reading, apart }) => ({
                ...named(reading),
                rms: f64(apart?.rms ?? 0),
                max: f64(apart?.max ?? 0),
                max_at: f64(apart?.at ?? 0),
            }));
        }
        return json;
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
        const describedOn = (output: number | null): Json =>
            Object.fromEntries(
                this.readings.flatMap((r, i) => (r.output === output ? [[descriptorName(r.descriptor), f64(m.described[i])]] : []))
            );
        // each output by itself, in arrays of their own
        const each = this.describeOutputs === 'each' ? Array.from({ length: this.outputs }, (_, ch) => ch) : null;
        const json: { [k: string]: Json } = { describe: describedOn(null) };
        if (each) json.describe_outputs = each.map(describedOn);
        if (this.every === null) return json;
        const every = this.every;
        const at = Array.from({ length: stretches(this.window, every, this.sr) }, (_, k) => f64(startOf(k, every)));
        const followedOn = (output: number | null): Json => {
            const descriptors = m.followed.filter((followed) => followed.output === output);
            return Object.fromEntries(
                descriptors.map((followed): [string, Json] => {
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
                })
            );
        };
        const inTime: { [k: string]: Json } = { seconds: f64(every), at, descriptors: followedOn(null) };
        if (each) inTime.outputs = each.map(followedOn);
        json.describe_every = inTime;
        return json;
    }

    /** The `# describe` lines, those of each output first, and the notes on missing values and on a mid that cancels. */
    lines(m: Measured, fmt: NumberFormat): string[] {
        if (this.descriptors.length === 0) return [];
        const lines: string[] = [];
        for (const output of groupsOf(this.describeOutputs, this.outputs)) {
            const pairs = this.readings.flatMap((r, i) =>
                r.output === output ? [`${descriptorName(r.descriptor)}=${fmt.computed(m.described[i])}`] : []
            );
            if (pairs.length) lines.push(`# describe ${ofOutput(output)}${pairs.join(' ')}`);
        }
        this.readings.forEach((r, i) => {
            const why = whyNoValue(r.descriptor, m.described[i]);
            if (why) lines.push(`# note: ${readingName(r)} is ${why[0]}: ${why[1]}`);
        });
        if (m.cancels) lines.push(CANCELS + CANCELS_WHY);
        if (this.every !== null) lines.push(...this.everyLines(this.every, m.followed, fmt));
        return lines;
    }

    /**
     * The `# every` lines: the values of each stretch, then the extremes of
     * each descriptor and where they are, and on how many stretches it has no
     * value.
     */
    private everyLines(every: number, all: FollowedReading[], fmt: NumberFormat): string[] {
        const lines: string[] = [];
        for (let k = 0; k < stretches(this.window, every, this.sr); k++) {
            const stretch = `# every ${k} ${displayF64(startOf(k, every))}..${displayF64(startOf(k + 1, every))}`;
            for (const output of groupsOf(this.describeOutputs, this.outputs)) {
                const pairs = all.flatMap((followed) => {
                    const value = followed.values[k];
                    if (followed.output !== output || value === null) return [];
                    return [`${descriptorName(followed.descriptor)}=${fmt.computed(value)}`];
                });
                if (pairs.length) lines.push(`${stretch} ${ofOutput(output)}${pairs.join(' ')}`);
            }
        }
        for (const followed of all) {
            const name = readingName(followed);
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

    /** After a sweep: for each reading missing somewhere, at how many points and why; at how many the outputs cancel. */
    sweepNotes(all: Measured[]): string[] {
        const notes: string[] = [];
        this.readings.forEach((r, index) => {
            const missing = all.map((m) => whyNoValue(r.descriptor, m.described[index])).filter((w) => w !== null) as [string, string][];
            if (missing.length) {
                notes.push(`# note: ${readingName(r)} is ${missing[0][0]} at ${missing.length} of ${all.length} point(s): ${missing[0][1]}`);
            }
        });
        const cancelled = all.filter((m) => m.cancels).length;
        if (cancelled) notes.push(`${CANCELS} at ${cancelled} of ${all.length} point(s)${CANCELS_WHY}`);
        return notes;
    }
}
