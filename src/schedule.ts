/**
 * Scheduled events (`--at`, `--note`, `--chord`) and sweeps (`--sweep`,
 * `--points`).
 */

import { displayF32 } from './number.js';
import { parseRustF64, unitNoise } from './render.js';

export type Event =
    | { kind: 'set'; path: string; value: number }
    | { kind: 'note-on'; pitch: number; velocity: number }
    | { kind: 'note-off'; pitch: number };

/** Events by frame, in frame order and, within a frame, in the order given. */
export class Schedule {
    private readonly events = new Map<number, Event[]>();
    private frames: number[] = [];

    push(frame: number, event: Event): void {
        let list = this.events.get(frame);
        if (!list) {
            list = [];
            this.events.set(frame, list);
            this.frames.push(frame);
            this.frames.sort((a, b) => a - b);
        }
        list.push(event);
    }

    at(frame: number): readonly Event[] {
        return this.events.get(frame) ?? [];
    }

    /** The first frame with an event after `frame`. */
    nextAfter(frame: number): number | null {
        for (const f of this.frames) if (f > frame) return f;
        return null;
    }

    isEmpty(): boolean {
        return this.frames.length === 0;
    }

    needsPoly(): boolean {
        return this.all().some(([, e]) => e.kind !== 'set');
    }

    /** Every event with its frame, in order. */
    all(): [number, Event][] {
        const out: [number, Event][] = [];
        for (const f of this.frames) for (const e of this.events.get(f)!) out.push([f, e]);
        return out;
    }

    /** The control writes, `[frame, path, value]`. */
    paramWrites(): [number, string, number][] {
        return this.all().flatMap(([f, e]) => (e.kind === 'set' ? [[f, e.path, e.value] as [number, string, number]] : []));
    }

    paramPaths(): string[] {
        return this.paramWrites().map(([, p]) => p);
    }

    /** The notes held at `frame`, `[pitch, on]`. */
    notesHeldAt(frame: number): [number, number][] {
        let held: [number, number][] = [];
        for (const [at, e] of this.all()) {
            if (at > frame) break;
            if (e.kind === 'note-on') {
                held = held.filter(([p]) => p !== e.pitch);
                held.push([e.pitch, at]);
            } else if (e.kind === 'note-off') {
                held = held.filter(([p]) => p !== e.pitch);
            }
        }
        return held;
    }

    clone(): Schedule {
        const s = new Schedule();
        for (const [f, e] of this.all()) s.push(f, e);
        return s;
    }
}

/** Frames of the next compute call: a block, cut so the next event lands on a boundary. */
export function nextBlock(schedule: Schedule, block: number, frames: number, written: number): number {
    let n = Math.min(block, frames - written);
    const next = schedule.nextAfter(written);
    if (next !== null && next > written) n = Math.min(n, next - written);
    return n;
}

const isIndex = (t: string) => /^\+?\d+$/.test(t);

function parseNumber(text: string, error: () => string): number {
    const v = parseRustF64(text);
    if (v === null) throw new Error(error());
    return v;
}

/** `--at FRAME PATH=VALUE`. */
export function parseAt(frame: string, assignment: string): [number, Event] {
    if (!isIndex(frame)) throw new Error(`\`${frame}\` is not a frame index in \`--at ${frame} ${assignment}\``);
    const eq = assignment.indexOf('=');
    if (eq < 0) throw new Error(`expected PATH=VALUE, got \`${assignment}\``);
    const path = assignment.slice(0, eq);
    const text = assignment.slice(eq + 1);
    const value = parseNumber(text, () => `\`${text}\` is not a number in \`${assignment}\``);
    return [parseInt(frame, 10), { kind: 'set', path, value }];
}

/** `PATH=VALUE` of `--set`. */
export function parseAssignment(text: string): [string, number] {
    const eq = text.indexOf('=');
    if (eq < 0) throw new Error(`expected PATH=VALUE, got \`${text}\``);
    const value = text.slice(eq + 1);
    return [text.slice(0, eq), parseNumber(value, () => `\`${value}\` is not a number in \`${text}\``)];
}

function parseInt32(text: string): number | null {
    return /^[+-]?\d+$/.test(text) ? parseInt(text, 10) : null;
}

/** `--note PITCH[:VEL]@ON[..OFF]`. */
export function parseNote(text: string): [number, Event][] {
    const at = text.indexOf('@');
    if (at < 0) throw new Error(`expected PITCH[:VEL]@ON[..OFF], got \`${text}\``);
    const head = text.slice(0, at);
    const span = text.slice(at + 1);
    const colon = head.indexOf(':');
    const pitchText = colon < 0 ? head : head.slice(0, colon);
    const velText = colon < 0 ? null : head.slice(colon + 1);
    const pitch = parseInt32(pitchText.trim());
    if (pitch === null) throw new Error(`\`${pitchText}\` is not a MIDI pitch in \`${text}\``);
    let velocity = 100;
    if (velText !== null) {
        const v = parseInt32(velText.trim());
        if (v === null) throw new Error(`\`${velText}\` is not a velocity in \`${text}\``);
        velocity = v;
    }
    if (pitch < 0 || pitch > 127) throw new Error(`pitch ${pitch} out of MIDI range 0..=127 in \`${text}\``);
    if (velocity < 0 || velocity > 127) throw new Error(`velocity ${velocity} out of MIDI range 0..=127 in \`${text}\``);
    const dots = span.indexOf('..');
    const onText = dots < 0 ? span : span.slice(0, dots);
    const offText = dots < 0 ? null : span.slice(dots + 2).trim();
    if (!isIndex(onText.trim())) throw new Error(`\`${onText}\` is not a frame index in \`${text}\``);
    const on = parseInt(onText.trim(), 10);
    const out: [number, Event][] = [[on, { kind: 'note-on', pitch, velocity }]];
    if (offText !== null && offText !== '') {
        if (!isIndex(offText)) throw new Error(`\`${offText}\` is not a frame index in \`${text}\``);
        const off = parseInt(offText, 10);
        if (off < on) throw new Error(`note-off frame ${off} precedes note-on frame ${on} in \`${text}\``);
        out.push([off, { kind: 'note-off', pitch }]);
    }
    return out;
}

/** `--chord P1,P2,...[:VEL]@ON[..OFF]`. */
export function parseChord(text: string): [number, Event][] {
    const colon = text.indexOf(':');
    const at = text.indexOf('@');
    const cut = colon >= 0 ? colon : at;
    if (cut < 0) throw new Error(`expected P1,P2,...[:VEL]@ON[..OFF], got \`${text}\``);
    const pitches = text.slice(0, cut);
    const separator = text[cut];
    const rest = text.slice(cut + 1);
    const out: [number, Event][] = [];
    for (const raw of pitches.split(',')) {
        const pitch = raw.trim();
        if (pitch === '') throw new Error(`empty pitch in \`${text}\``);
        out.push(...parseNote(`${pitch}${separator}${rest}`));
    }
    return out;
}

/** One swept control and its values. */
export interface Axis {
    path: string;
    values: number[];
}

/** One point of a sweep: the controls it writes, in axis order. */
export interface Point {
    assignments: [string, number][];
}

/** The cartesian product of the axes, the last one varying fastest. */
export function cartesian(axes: Axis[]): Point[] {
    let points: Point[] = [{ assignments: [] }];
    for (const axis of axes) {
        const next: Point[] = [];
        for (const p of points) for (const v of axis.values) next.push({ assignments: [...p.assignments, [axis.path, v]] });
        points = next;
    }
    return points;
}

/** A control `--random` draws: what it is called in the points, and what it can hold. */
export interface Range {
    path: string;
    /** A button or a checkbox: 0 or 1. */
    toggle: boolean;
    min: number;
    max: number;
    step: number;
}

/** The value of a range at `u`, in [0, 1): every step of the range is as likely. */
function valueAt(range: Range, u: number): number {
    if (range.toggle) return u >= 0.5 ? 1 : 0;
    const [min, max, step] = [declared(range.min), declared(range.max), declared(range.step)];
    const steps = Math.floor((max - min) / step + 1e-6);
    if (!(step > 0 && steps >= 1)) return min + u * (max - min);
    const value = min + Math.floor(u * (steps + 1)) * step;
    // without the last digits of a product: 0.3, not 0.30000000000000004
    // (half away from zero, as the other faustprobes round)
    const readable = step >= 1e-6 ? (Math.sign(value) * Math.round(Math.abs(value) * 1e9)) / 1e9 : declared(value);
    return Math.min(readable, max);
}

/**
 * A bound as the program declares it: it may reach the host in single
 * precision, and 0.1 is then 0.10000000149011612. A setting drawn from it must
 * read, and be typed again, as a user would.
 */
function declared(bound: number): number {
    return Number(displayF32(Math.fround(bound)));
}

/** `N[:SEED]`, the points `--random` draws and their seed (default 0). */
export function parseRandom(text: string): { count: number; seed: bigint } {
    const colon = text.indexOf(':');
    const count = colon < 0 ? text : text.slice(0, colon);
    if (!/^\d+$/.test(count) || !(Number(count) > 0)) throw new Error(`\`${count}\` is not a number of points`);
    const seed = colon < 0 ? '0' : text.slice(colon + 1);
    if (!/^\d+$/.test(seed) || BigInt(seed) >= 1n << 64n) throw new Error(`\`${seed}\` is not a seed`);
    return { count: Number(count), seed: BigInt(seed) };
}

/**
 * `count` points drawn from `seed`, every control of `ranges` at a random step
 * of its range. The same seed gives the same points, and the first ones do not
 * depend on how many are drawn.
 */
export function randomPoints(ranges: Range[], count: number, seed: bigint): { axes: Axis[]; points: Point[] } {
    const axes = ranges.map((range, control) => ({
        path: range.path,
        values: Array.from({ length: count }, (_, point) => valueAt(range, unitNoise(seed, control, point))),
    }));
    const points = Array.from({ length: count }, (_, point) => ({
        assignments: axes.map((axis): [string, number] => [axis.path, axis.values[point]]),
    }));
    return { axes, points };
}

/** `--sweep PATH=V1,V2,...`. */
export function parseAxis(text: string): Axis {
    const eq = text.indexOf('=');
    if (eq < 0) throw new Error(`expected PATH=V1,V2,..., got \`${text}\``);
    const path = text.slice(0, eq);
    if (path === '') throw new Error(`empty control path in \`${text}\``);
    const values = text
        .slice(eq + 1)
        .split(',')
        .map((item) => {
            const t = item.trim();
            if (t === '') throw new Error(`empty value in \`${text}\``);
            return parseNumber(t, () => `\`${t}\` is not a number in \`${text}\``);
        });
    return { path, values };
}

/** The text of a `--points` file: a header naming the controls, one point per line. */
export function parsePoints(text: string): { axes: Axis[]; points: Point[] } {
    const lines = text
        .split(/\r?\n/)
        .map((line, i) => [i + 1, line.trim()] as [number, string])
        .filter(([, l]) => l !== '' && !l.startsWith('#'));
    if (lines.length === 0) throw new Error('no header line naming the controls');
    const [, header] = lines[0];
    const axes: Axis[] = [];
    for (const name of header.split(',').map((s) => s.trim())) {
        if (name === '') throw new Error(`empty control name in the header \`${header}\``);
        if (axes.some((a) => a.path === name)) throw new Error(`\`${name}\` is named twice in the header`);
        axes.push({ path: name, values: [] });
    }
    const points: Point[] = [];
    for (const [number, line] of lines.slice(1)) {
        const fields = line.split(',').map((s) => s.trim());
        if (fields.length !== axes.length) {
            throw new Error(`line ${number}: ${fields.length} field(s) for ${axes.length} control(s)`);
        }
        const assignments: [string, number][] = [];
        fields.forEach((field, i) => {
            const v = parseNumber(field, () => `line ${number}: \`${field}\` is not a number`);
            axes[i].values.push(v);
            assignments.push([axes[i].path, v]);
        });
        points.push({ assignments });
    }
    if (points.length === 0) throw new Error('no point after the header');
    return { axes, points };
}
