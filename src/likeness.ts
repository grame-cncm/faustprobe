/**
 * How far the descriptors of two renders are apart (`--describe` with
 * `--compare` or `--ref`), and within what tolerance they agree. A port of
 * faust-rs's `probe/describe_diff.rs`.
 *
 * Two right programs may differ sample by sample and sound the same, two
 * oscillators that drifted apart for one: their descriptors are compared
 * instead, each in its own unit.
 *
 * A band that is nearly empty moves by decibels that nobody hears. Before the
 * subtraction, a level (`isLevel`) is raised to a floor, a number of dB under the
 * loudest output of the reference (`floorOf`). A ratio (`sustain`, `width`,
 * `noise`...) and every other unit are compared as they are.
 */

import { descriptorName, parseDescriptors, type Descriptor } from './describe.js';
import { displayF64 } from './number.js';
import { parseRustF64 } from './render.js';

/** What a descriptor is measured in, so is a difference of two; null without a unit. */
export type Unit = 'dB' | 'Hz' | 's' | 'cents' | 'asper' | 'acum' | null;

export function unitOf(d: Descriptor): Unit {
    switch (d.kind) {
        case 'loudness':
        case 'sustain':
        case 'width':
        case 'band':
        case 'click':
        case 'noise':
        case 'noise-band':
        case 'tremolo':
        case 'lufs':
        case 'lufs-momentary':
        case 'lufs-short':
        case 'lra':
        case 'sample-peak':
        case 'true-peak':
            return 'dB';
        case 'centroid':
        case 'vibrato-rate':
        case 'tremolo-rate':
            return 'Hz';
        case 'attack':
        case 'decay':
        case 't60':
        case 'click-at':
            return 's';
        case 'pitch':
        case 'vibrato':
            return 'cents';
        case 'roughness':
            return 'asper';
        case 'sharpness':
            return 'acum';
        case 'clarity':
            return null;
    }
}

/** A number and its unit: a space before it, nothing without one. */
export function withUnit(number: string, unit: Unit): string {
    return unit === null ? number : `${number} ${unit}`;
}

const LEVELS = ['loudness', 'band', 'noise-band', 'lufs', 'lufs-momentary', 'lufs-short', 'sample-peak', 'true-peak'];

/** Whether it is a level, which the floor raises, and not a ratio. */
export function isLevel(d: Descriptor): boolean {
    return LEVELS.includes(d.kind);
}

/** The floor of the levels, dB: `below` under the mean square of the loudest output of `reference`; null when it is silent. */
export function floorOf(reference: ArrayLike<number>[], below: number): number | null {
    let loudest = 0;
    for (const channel of reference) {
        let sum = 0;
        for (let i = 0; i < channel.length; i++) sum += channel[i] * channel[i];
        const mean = sum / channel.length;
        if (mean > loudest) loudest = mean;
    }
    return loudest > 0 ? 10 * Math.log10(loudest) - below : null;
}

/**
 * The value on a render less that on its reference, levels raised to `floor`:
 * null when the two are the same, infinite when one alone is no number or no
 * finite one.
 */
export function differenceOf(d: Descriptor, value: number, reference: number, floor: number | null): number | null {
    if (value === reference || (Number.isNaN(value) && Number.isNaN(reference))) return null;
    const raised = (level: number) => (floor !== null && isLevel(d) && level < floor ? floor : level);
    const diff = raised(value) - raised(reference);
    return Number.isFinite(diff) ? diff : Infinity;
}

/**
 * The largest magnitude, and the first place that has it within 1e-6: what a
 * constant difference varies by is rounding, and says nothing of where. Null
 * without a difference.
 */
export function largestOf(diffs: number[]): [number, number] | null {
    if (diffs.length === 0) return null;
    const most = diffs.reduce((m, d) => Math.max(m, Math.abs(d)), 0);
    return [diffs.findIndex((d) => Math.abs(d) === most || most - Math.abs(d) <= 1e-6), most];
}

/** How far a descriptor may be from the reference's and still agree: in its unit, or in percent of the reference's value. */
export interface Limit {
    value: number;
    percent: boolean;
}

/** The largest difference admitted from a `reference`, in its unit. */
export function limitAround(limit: Limit, reference: number): number {
    return limit.percent ? (limit.value / 100) * Math.abs(reference) : limit.value;
}

/** An item of `--describe-tolerance`; the higher `precision` wins: every descriptor in dB, those of a name, one. */
interface Item {
    precision: 0 | 1 | 2;
    /** `band`, or `band:1000`; empty for the dB. */
    name: string;
    unit: Unit;
    limit: Limit;
}

/** `--describe-tolerance`, against the descriptors asked. */
export class Tolerances {
    private readonly items: Item[] = [];

    /**
     * Parses a list of VALUE, NAME=VALUE and NAME=VALUE%, where a name is that of
     * some of the descriptors `asked` (`band`) or of one (`band:1000`), and
     * refuses what would judge nothing.
     */
    constructor(text: string, asked: Descriptor[]) {
        for (const part of text.split(',')) {
            const item = part.trim();
            const flag = `--describe-tolerance \`${item}\``;
            const equal = item.indexOf('=');
            let [precision, name, unit]: [0 | 1 | 2, string, Unit] = [0, '', 'dB'];
            let value = item;
            if (equal < 0) {
                if (!asked.some((d) => unitOf(d) === 'dB')) {
                    throw new Error(`${flag} is for the descriptors in dB; none is asked: NAME=VALUE gives that of another`);
                }
            } else {
                const given = item.slice(0, equal).trim();
                value = item.slice(equal + 1).trim();
                const one = given.includes(':');
                const found = one ? named(given, asked) : asked.find((d) => d.kind === given);
                if (!found) throw new Error(`${flag}: --describe asks no \`${given}\``);
                [precision, name, unit] = [one ? 2 : 1, one ? descriptorName(found) : given, unitOf(found)];
            }
            const percent = value.endsWith('%');
            const number = parseRustF64(percent ? value.slice(0, -1).trim() : value);
            if (number === null || !Number.isFinite(number) || number < 0) {
                throw new Error(`${flag}: expected VALUE (dB), NAME=VALUE or NAME=VALUE%, a value being a non-negative number`);
            }
            if (percent && (unit === 'dB' || unit === 'cents')) {
                throw new Error(`${flag}: a value in ${unit} is a ratio already: give its tolerance in ${unit}`);
            }
            if (this.items.some((other) => other.name === name)) {
                throw new Error(`--describe-tolerance \`${text}\`: \`${item}\` is given a tolerance twice`);
            }
            this.items.push({ precision, name, unit, limit: { value: number, percent } });
        }
    }

    /** The tolerance of a descriptor: its own, else that of its name, else that of the dB. */
    of(d: Descriptor): Limit | null {
        const names = [unitOf(d) === 'dB' ? '' : null, d.kind, descriptorName(d)];
        let best: Item | null = null;
        for (const item of this.items) {
            if (names[item.precision] === item.name && (best === null || item.precision > best.precision)) best = item;
        }
        return best && best.limit;
    }

    /** `0.2 dB, centroid=1%` */
    text(): string {
        return this.items
            .map(({ name, unit, limit }) => {
                const value = displayF64(limit.value);
                return `${name === '' ? '' : `${name}=`}${limit.percent ? `${value}%` : withUnit(value, unit)}`;
            })
            .join(', ');
    }
}

/** The descriptor of `asked` that `name`, with its parameters, names. */
function named(name: string, asked: Descriptor[]): Descriptor | undefined {
    let list: Descriptor[];
    try {
        list = parseDescriptors(name);
    } catch {
        return undefined;
    }
    return list.length === 1 ? asked.find((d) => descriptorName(d) === descriptorName(list[0])) : undefined;
}
