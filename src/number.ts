/**
 * How the probe writes a number.
 *
 * The text of a number is part of the measurement: the default is the
 * shortest text that parses back to the same float **at the width the program
 * was compiled in**, written the way faust-rs's faustprobe writes it (Rust's
 * `{:?}` of an `f64` or an `f32`), so that a script written against the Rust
 * tool reads this one unchanged.
 */

/** Shortest decimal digits and exponent of a finite non-zero number. */
interface Decimal {
    negative: boolean;
    /** Significant digits, no dot, no leading or trailing zero. */
    digits: string;
    /** Exponent of the first digit: value = 0.d1d2... * 10^(exp + 1). */
    exp: number;
}

function decompose(text: string): Decimal {
    // text is the output of toExponential(): "-1.2345e-7"
    const negative = text.startsWith('-');
    const body = negative ? text.slice(1) : text;
    const [mantissa, exponent] = body.split('e');
    let digits = mantissa.replace('.', '');
    digits = digits.replace(/0+$/, '');
    if (digits === '') digits = '0';
    return { negative, digits, exp: parseInt(exponent, 10) };
}

/** Shortest digits of a double (JavaScript's own round-trip algorithm). */
function decimalF64(value: number): Decimal {
    return decompose(value.toExponential());
}

/** Shortest digits that read back to the same `f32`. */
function decimalF32(value: number): Decimal {
    const target = Math.fround(value);
    for (let precision = 1; precision <= 9; precision++) {
        const text = target.toExponential(precision - 1);
        if (Math.fround(Number(text)) === target) return decompose(text);
    }
    return decompose(target.toExponential(8));
}

/** Plain decimal notation of digits and exponent, without exponent. */
function plain(d: Decimal): string {
    const point = d.exp + 1; // digits before the decimal point
    let text: string;
    if (point <= 0) {
        text = '0.' + '0'.repeat(-point) + d.digits;
    } else if (point >= d.digits.length) {
        text = d.digits + '0'.repeat(point - d.digits.length);
    } else {
        text = d.digits.slice(0, point) + '.' + d.digits.slice(point);
    }
    return (d.negative ? '-' : '') + text;
}

function scientific(d: Decimal): string {
    const mantissa = d.digits.length > 1 ? d.digits[0] + '.' + d.digits.slice(1) : d.digits;
    return (d.negative ? '-' : '') + mantissa + 'e' + d.exp;
}

function nonFinite(value: number): string | null {
    if (Number.isNaN(value)) return 'NaN';
    if (value === Infinity) return 'inf';
    if (value === -Infinity) return '-inf';
    return null;
}

function zero(value: number, withPoint: boolean): string {
    const sign = Object.is(value, -0) ? '-' : '';
    return sign + (withPoint ? '0.0' : '0');
}

/**
 * Rust's `{:?}` (Debug) of a float: shortest round trip, `.0` on an integral
 * value, scientific below 1e-4 and from 1e16 on (`3.3333333333333334e-8`).
 */
function debugOf(value: number, d: () => Decimal): string {
    const special = nonFinite(value);
    if (special !== null) return special;
    if (value === 0) return zero(value, true);
    const magnitude = Math.abs(value);
    const dec = d();
    if (magnitude < 1e-4 || magnitude >= 1e16) return scientific(dec);
    const text = plain(dec);
    return text.includes('.') ? text : text + '.0';
}

/** Rust's `{:?}` of an `f64`. */
export function debugF64(value: number): string {
    return debugOf(value, () => decimalF64(value));
}

/** Rust's `{:?}` of an `f32` (the value is rounded to single precision first). */
export function debugF32(value: number): string {
    const v = Math.fround(value);
    return debugOf(v, () => decimalF32(v));
}

/** Rust's `{}` (Display) of an `f64`: shortest round trip, never scientific, no `.0`. */
export function displayF64(value: number): string {
    const special = nonFinite(value);
    if (special !== null) return special;
    if (value === 0) return zero(value, false);
    return plain(decimalF64(value));
}

/** Rust's `{}` of an `f32`. */
export function displayF32(value: number): string {
    const v = Math.fround(value);
    const special = nonFinite(v);
    if (special !== null) return special;
    if (v === 0) return zero(v, false);
    return plain(decimalF32(v));
}

/** Rust's `{:e}` (LowerExp) of an `f64`: `1e-9`, `2.5e3`, `0e0`. */
export function lowerExpF64(value: number): string {
    const special = nonFinite(value);
    if (special !== null) return special;
    if (value === 0) return Object.is(value, -0) ? '-0e0' : '0e0';
    return scientific(decimalF64(value));
}

/** Rust's `{:.N}` of an `f64`. */
export function fixedF64(value: number, decimals: number): string {
    const special = nonFinite(value);
    if (special !== null) return special;
    if (Math.abs(value) >= 1e21) {
        // toFixed falls back to exponent notation there; Rust does not
        const whole = BigInt(Math.trunc(value)).toString();
        return decimals > 0 ? whole + '.' + '0'.repeat(decimals) : whole;
    }
    return value.toFixed(Math.min(decimals, 100));
}

/** The text form of the numbers the probe prints (`--precision`). */
export type Precision = { kind: 'roundtrip' } | { kind: 'fixed'; decimals: number };

/** Parses `--precision`: `full` or a number of decimals. */
export function parsePrecision(text: string): Precision {
    if (text === 'full') return { kind: 'roundtrip' };
    if (/^\d+$/.test(text)) return { kind: 'fixed', decimals: parseInt(text, 10) };
    throw new Error(`\`--precision ${text}\`: expected \`full\` or a number of decimals`);
}

/** A precision bound to the width of the program's samples. */
export class NumberFormat {
    constructor(
        readonly precision: Precision = { kind: 'roundtrip' },
        readonly double = true
    ) {}

    /** A value that lives at the program's width: a sample, a peak, a bargraph, a bound. */
    sample(value: number): string {
        if (this.precision.kind === 'fixed') return fixedF64(value, this.precision.decimals);
        return this.double ? debugF64(value) : debugF32(value);
    }

    /** A value computed in double whatever the program's width: a mean, an RMS, a descriptor. */
    computed(value: number): string {
        if (this.precision.kind === 'fixed') return fixedF64(value, this.precision.decimals);
        return debugF64(value);
    }
}

/**
 * A double in a JSON document. A bare JavaScript number is written as an
 * integer (a frame, a count); an `F64` as serde_json writes an `f64`
 * (`1.0`, `0.5`, `1e-7`), and `null` when it is not finite.
 */
export class F64 {
    constructor(readonly value: number) {}
}

/** An `f64` for a JSON document. */
export function f64(value: number): F64 {
    return new F64(value);
}

/**
 * serde_json's text of an `f64` (the `ryu` crate): plain while the decimal
 * point is within 16 digits of the first one and no more than 5 zeros follow
 * it, scientific otherwise.
 */
export function jsonF64(value: number): string {
    if (!Number.isFinite(value)) return 'null';
    if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
    const d = decimalF64(value);
    const point = d.exp + 1;
    if (point >= d.digits.length && point <= 16) return plain(d) + '.0';
    if (point > 0 && point <= 16) return plain(d);
    if (point > -5 && point <= 0) return plain(d);
    return scientific(d);
}

/** JSON value tree the probe prints. */
export type Json = null | boolean | number | string | F64 | Json[] | { [key: string]: Json | undefined };

/**
 * `serde_json::to_string_pretty` of a document whose maps are `BTreeMap`s:
 * two-space indentation, keys sorted, `F64` values as `f64`.
 */
export function prettyJson(value: Json, indent = ''): string {
    if (value === null) return 'null';
    if (value instanceof F64) return jsonF64(value.value);
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'string') return JSON.stringify(value);
    const inner = indent + '  ';
    if (Array.isArray(value)) {
        if (value.length === 0) return '[]';
        return '[\n' + value.map((v) => inner + prettyJson(v, inner)).join(',\n') + '\n' + indent + ']';
    }
    const keys = Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (keys.length === 0) return '{}';
    return (
        '{\n' +
        keys.map((k) => inner + JSON.stringify(k) + ': ' + prettyJson(value[k] as Json, inner)).join(',\n') +
        '\n' +
        indent +
        '}'
    );
}

/** Three significant digits of a ratio: `27.6`, `1523`, `0.84`. */
export function threeDigits(value: number): string {
    const magnitude = Math.abs(value);
    if (!Number.isFinite(value) || magnitude >= 100) return fixedF64(value, 0);
    if (magnitude >= 10) return fixedF64(value, 1);
    return fixedF64(value, 2);
}

/** Rust's `f64::max`: the other one when one is `NaN`. */
export function maxF64(a: number, b: number): number {
    if (Number.isNaN(a)) return b;
    return b > a ? b : a;
}
