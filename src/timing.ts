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
