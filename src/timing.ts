/** What the `compute` calls of a render cost (`--time`). */

import { fixedF64, displayF64 } from './number.js';

export interface WorstBlock {
    frame: number;
    frames: number;
    seconds: number;
}

export interface Timing {
    sampleRate: number;
    frames: number;
    blocks: number;
    computeSeconds: number;
    worst: WorstBlock | null;
}

export function audioSeconds(t: Timing): number {
    return t.frames / t.sampleRate;
}
export function realtimeFactor(t: Timing): number {
    return audioSeconds(t) / t.computeSeconds;
}
export function budgetSeconds(t: Timing, frames: number): number {
    return frames / t.sampleRate;
}
export function worstBudgetFraction(t: Timing): number | null {
    return t.worst ? t.worst.seconds / budgetSeconds(t, t.worst.frames) : null;
}

/** Adds `other` to `total` (several renders of one program). */
export function absorb(total: Timing, other: Timing): void {
    const mine = worstBudgetFraction(total);
    const theirs = worstBudgetFraction(other);
    if (theirs !== null && (mine === null || theirs > mine)) total.worst = other.worst;
    total.frames += other.frames;
    total.blocks += other.blocks;
    total.computeSeconds += other.computeSeconds;
}

/**
 * The `compute` times of several passes of one render (`--time --repeat N`):
 * one run's time is noise on top of the cost, a scheduler's or a cache's,
 * which only adds, so the least of several is the estimate, and their spread
 * says how much to trust it.
 */
export interface Passes {
    count: number;
    /** The fastest pass's `compute` time, in seconds. */
    min: number;
    /** The median, the mean of the two middle times for an even count. */
    median: number;
    /** The slowest pass's. */
    max: number;
}

/** The passes of these timings and the index of the fastest, the first of two equal ones; null when there are none. */
export function fastestPass(timings: Timing[]): { passes: Passes; fastest: number } | null {
    if (!timings.length) return null;
    let fastest = 0;
    timings.forEach((t, i) => {
        if (t.computeSeconds < timings[fastest].computeSeconds) fastest = i;
    });
    const seconds = timings.map((t) => t.computeSeconds).sort((x, y) => x - y);
    const count = seconds.length;
    const median = count % 2 === 1 ? seconds[(count - 1) / 2] : (seconds[count / 2 - 1] + seconds[count / 2]) / 2;
    return { passes: { count, min: seconds[0], median, max: seconds[count - 1] }, fastest };
}

/** How far the slowest pass is above the fastest, as a fraction of the fastest. */
export function passesSpread(p: Passes): number {
    return (p.max - p.min) / p.min;
}

const now: () => number =
    typeof performance !== 'undefined' ? () => performance.now() / 1000 : () => Date.now() / 1000;

/** Times the `compute` calls of one render. */
export class BlockTimer {
    private timing: Timing;
    private worstFraction = -Infinity;
    private started = 0;

    constructor(sampleRate: number) {
        this.timing = { sampleRate, frames: 0, blocks: 0, computeSeconds: 0, worst: null };
    }

    start(): void {
        this.started = now();
    }

    record(frame: number, frames: number): void {
        const seconds = now() - this.started;
        this.timing.frames += frames;
        this.timing.blocks += 1;
        this.timing.computeSeconds += seconds;
        if (frames === 0) return;
        const fraction = seconds / budgetSeconds(this.timing, frames);
        if (fraction > this.worstFraction) {
            this.worstFraction = fraction;
            this.timing.worst = { frame, frames, seconds };
        }
    }

    finish(): Timing {
        return this.timing;
    }
}

/** `49.6 ms`, `393 us`. */
export function humanSeconds(seconds: number): string {
    if (!Number.isFinite(seconds)) return `${displayF64(seconds)} s`;
    let scaled: number;
    let unit: string;
    if (seconds >= 1) [scaled, unit] = [seconds, 's'];
    else if (seconds >= 1e-3) [scaled, unit] = [seconds * 1e3, 'ms'];
    else if (seconds >= 1e-6) [scaled, unit] = [seconds * 1e6, 'us'];
    else [scaled, unit] = [seconds * 1e9, 'ns'];
    const decimals = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return `${fixedF64(scaled, decimals)} ${unit}`;
}
