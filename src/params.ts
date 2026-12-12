/**
 * The controls of a program, discovered from its JSON description, and how a
 * command-line path resolves to one of them.
 */

import { displayF32, displayF64 } from './number.js';

export type ControlKind = 'button' | 'checkbox' | 'slider' | 'nentry' | 'bargraph';

export interface Control {
    /** Full address, `/group/label`. */
    path: string;
    kind: ControlKind;
    /** Byte offset of the control's zone in the DSP structure (`index` in the JSON). */
    index: number;
    init: number;
    min: number;
    max: number;
    step: number;
}

/** Whether a control is written by the host (every kind but a bargraph). */
export function isWritable(kind: ControlKind): boolean {
    return kind !== 'bargraph';
}

/** Whether `value` is within the control's range, read in either width. */
export function holds(control: Control, value: number): boolean {
    const inside = (v: number) => v >= control.min && v <= control.max;
    return inside(value) || inside(Math.fround(value));
}

/** The value a write applies: itself when held, clamped otherwise. */
export function clampTo(control: Control, value: number): number {
    if (holds(control, value)) return value;
    return Math.min(Math.max(value, control.min), control.max);
}

/** A requested write and the value it applies. */
export interface Write {
    control: Control;
    requested: number;
    applied: number;
}

export function inRange(write: Write): boolean {
    return holds(write.control, write.requested);
}

/** `\`gain\`=7 is outside the range [0, 1] of /gain/gain`. */
export function rangeError(write: Write, query: string): string {
    return `\`${query}\`=${displayF64(write.requested)} is outside the range [${displayF32(write.control.min)}, ${displayF32(
        write.control.max
    )}] of ${write.control.path}`;
}

export type Resolution =
    | { kind: 'unique'; control: Control }
    | { kind: 'not-found' }
    | { kind: 'ambiguous'; candidates: string[] };

/** A UI item of faustwasm's JSON. */
export interface FaustUIItemLike {
    type: string;
    label?: string;
    address?: string;
    index?: number;
    init?: number;
    min?: number;
    max?: number;
    step?: number;
    items?: FaustUIItemLike[];
}

/** The controls of one program, ordered by path. */
export class ControlMap {
    private readonly controls: Control[];
    private readonly byPath: Map<string, Control>;

    constructor(controls: Control[]) {
        this.controls = [...controls].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        this.byPath = new Map(this.controls.map((c) => [c.path, c]));
    }

    /**
     * The controls of a faustwasm JSON `ui` tree. `double` says whether the
     * zones are doubles; in single precision the numbers are those of the
     * `float` zones.
     */
    static fromUI(ui: FaustUIItemLike[], double: boolean): ControlMap {
        const width = double ? (v: number) => v : (v: number) => Math.fround(v);
        const controls: Control[] = [];
        const visit = (item: FaustUIItemLike) => {
            if (item.items) item.items.forEach(visit);
            if (item.address === undefined || item.index === undefined) return;
            const kind = kindOf(item.type);
            if (kind === null) return;
            const toggle = kind === 'button' || kind === 'checkbox';
            controls.push({
                path: item.address,
                kind,
                index: item.index,
                init: toggle || kind === 'bargraph' ? 0 : width(item.init ?? 0),
                min: toggle ? 0 : width(item.min ?? 0),
                max: toggle ? 1 : width(item.max ?? 0),
                step: toggle ? 1 : kind === 'bargraph' ? 0 : width(item.step ?? 0),
            });
        };
        ui.forEach(visit);
        return new ControlMap(controls);
    }

    [Symbol.iterator](): Iterator<Control> {
        return this.controls[Symbol.iterator]();
    }

    list(): readonly Control[] {
        return this.controls;
    }

    get(path: string): Control | undefined {
        return this.byPath.get(path);
    }

    /** An exact path, or a unique trailing fragment of one. */
    resolve(query: string): Resolution {
        const exact = this.byPath.get(query);
        if (exact) return { kind: 'unique', control: exact };
        const suffix = query.startsWith('/') ? query : '/' + query;
        const matches = this.controls.filter((c) => c.path.endsWith(suffix));
        if (matches.length === 0) return { kind: 'not-found' };
        if (matches.length === 1) return { kind: 'unique', control: matches[0] };
        return { kind: 'ambiguous', candidates: matches.map((c) => c.path) };
    }

    /** The writable control a query names, or the error that says why there is none. */
    writable(query: string): Control {
        const r = this.resolve(query);
        switch (r.kind) {
            case 'unique':
                if (!isWritable(r.control.kind)) {
                    throw new Error(`\`${r.control.path}\` is a bargraph, an output of the program: it cannot be set`);
                }
                return r.control;
            case 'not-found':
                throw new Error(`no control matching \`${query}\``);
            case 'ambiguous':
                throw new Error(`\`${query}\` is ambiguous, matches: ${r.candidates.join(', ')}`);
        }
    }

    /** What writing `value` to `query` would do: NaN applies the initial value. */
    checkWrite(query: string, value: number): Write {
        const control = this.writable(query);
        return {
            control,
            requested: value,
            applied: Number.isNaN(value) ? control.init : clampTo(control, value),
        };
    }

    /** The paths of the bargraphs. */
    bargraphs(): Control[] {
        return this.controls.filter((c) => c.kind === 'bargraph');
    }
}

function kindOf(type: string): ControlKind | null {
    switch (type) {
        case 'button':
            return 'button';
        case 'checkbox':
            return 'checkbox';
        case 'hslider':
        case 'vslider':
            return 'slider';
        case 'nentry':
            return 'nentry';
        case 'hbargraph':
        case 'vbargraph':
            return 'bargraph';
        default:
            return null;
    }
}
