/**
 * What a render is measured by beyond its statistics: `--reduce` (one number
 * per output) and `--describe` (what it sounds like). Shared by the scalar
 * and the polyphonic renders.
 */

import {
    checkDescriptors,
    describe,
    descriptorName,
    parseDescriptors,
    whyNoValue,
    type DescribeSettings,
    type Descriptor,
} from './describe.js';
import { f64, type Json, type NumberFormat } from './number.js';
import type { RenderStats } from './render.js';
import { dominantFrequency, parseReduction, sfdrDb, thdDb, type Reduction } from './spectrum.js';

export interface MeasureOptions {
    reduce?: string | null;
    describe?: string | null;
    describeHop?: number;
    describeFft?: number;
    describeSpl?: number | null;
    lufsWeights?: number[] | null;
    f0?: number | null;
}

/** One render, measured. */
export interface Measured {
    reduced: number[] | null;
    described: number[];
}

export class Measures {
    readonly reduction: Reduction | null;
    readonly descriptors: Descriptor[];
    readonly settings: DescribeSettings;
    private readonly f0: number | null;

    /** Parses `--reduce` and `--describe` and checks them against the program and the window. */
    constructor(options: MeasureOptions, outputs: number, window: number, private readonly sr: number) {
        this.reduction = options.reduce ? parseReduction(options.reduce) : null;
        this.settings = {
            hopSeconds: options.describeHop ?? 0.01,
            fft: options.describeFft ?? 2048,
            weights: options.lufsWeights && options.lufsWeights.length ? options.lufsWeights : null,
            spl: options.describeSpl ?? null,
        };
        this.descriptors = options.describe ? parseDescriptors(options.describe) : [];
        if (options.describe) checkDescriptors(this.descriptors, this.settings, outputs, window, sr);
        this.f0 = options.f0 ?? null;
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
        return header;
    }

    measure(stats: RenderStats, collected: ArrayLike<number>[]): Measured {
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
        const described = this.descriptors.length ? describe(collected, this.sr, this.descriptors, this.settings) : [];
        return { reduced, described };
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
        return row;
    }

    reducedJson(m: Measured): [string, Json] | null {
        if (!this.reduction || !m.reduced) return null;
        return [this.reduction, m.reduced.map(f64)];
    }

    describedJson(m: Measured): Json | null {
        if (this.descriptors.length === 0) return null;
        const object: { [k: string]: Json } = {};
        this.descriptors.forEach((d, i) => (object[descriptorName(d)] = f64(m.described[i])));
        return object;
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
