/**
 * The `faustprobe` command, independent of Node: what it reads and writes
 * goes through a `CliIO`, so that it runs over a real file system (the
 * `node` entry point) or a virtual one (a browser, a test).
 *
 * Every mode says what faust-rs's probe says, in the same words and on the
 * same stream: when rows (a dump, a sweep) own stdout, the annotations go to
 * stderr; under `--quiet` they are the output.
 */

import { compilerArgs, HELP, parseArgs, refuse, UsageError, verificationRequested, type Args } from './args.js';
import type { ProgramCache } from './cache.js';
import { decodeAudio, encodeAudio, outputFormat, type AudioFormat } from './audio.js';
import { agrees, compare, firstBeyond, identical, type ChannelDiff, type Comparison, type Samples, type Tolerance } from './compare.js';
import {
    adaptedEffectSource,
    bareEffectSource,
    PolyProbe,
    Probe,
    ProbeCompiler,
    renderSpec,
    type Factory,
    type PolyRenderSpec,
    type RenderSpec,
} from './engine.js';
import { csvField, EvalProgram } from './eval.js';
import * as fr from './freqresp.js';
import { Measures, type Likeness, type Measured } from './measure.js';
import {
    displayF64,
    f64,
    fixedF64,
    lowerExpF64,
    NumberFormat,
    parsePrecision,
    prettyJson,
    threeDigits,
    type Json,
} from './number.js';
import { inRange, isWritable, rangeError, type Control, type ControlMap } from './params.js';
import {
    checkImpulseChannel,
    firstAbove,
    firstNonFinite,
    isSilent,
    parseInputWith,
    parseRustF64,
    Segmenter,
    type InputMode,
    type Located,
    type RenderStats,
} from './render.js';
import {
    cartesian,
    parseAssignment,
    parseAt,
    parseAxis,
    parseChord,
    parseNote,
    parsePoints,
    parseRandom,
    randomPoints,
    Schedule,
    type Axis,
    type Point,
} from './schedule.js';
import {
    absorb,
    audioSeconds,
    budgetSeconds,
    fastestPass,
    humanSeconds,
    passesSpread,
    realtimeFactor,
    worstBudgetFraction,
    type Passes,
    type Timing,
} from './timing.js';
import { COMMIT, MODIFIED } from './build-info.js';
import { VERSION } from './version.js';

/** What the command reads and writes. */
export interface CliIO {
    stdout(line: string): void;
    stderr(line: string): void;
    readText(path: string): string;
    readBytes(path: string): Uint8Array;
    writeBytes(path: string, data: Uint8Array): void;
    /** Creates a directory and its parents. */
    mkdirp(path: string): void;
    /**
     * Makes `hostDirs` readable by libfaust and returns their paths in its
     * virtual file system (the identity when they are already there).
     */
    importDirs(compiler: ProbeCompiler, hostDirs: string[]): string[];
    /**
     * `--timeout`: watches a compilation that starts, until the function it
     * returns is called. Past `seconds` the host stops the run, wherever
     * libfaust is, writes `report` on stderr and exits with status 1. libfaust
     * blocks the thread it runs on, so only a host that runs the command in
     * another one can: the others leave it out, and `--timeout` is refused.
     */
    watchCompilation?(seconds: number, report: string): () => void;
    /**
     * `--cache`: the compiled programs kept in `dir`; `warn` writes a line on
     * stderr. A host without files that outlive the run leaves it out, and
     * `--cache` is refused.
     */
    openCache?(dir: string, warn: (line: string) => void): ProgramCache;
}

/** Runs the command; returns its exit status (0, 1 on any error, 2 on a usage error). */
export async function runCli(argv: string[], compiler: ProbeCompiler, io: CliIO): Promise<number> {
    let args: Args;
    try {
        args = parseArgs(argv);
    } catch (e) {
        if (e instanceof UsageError) {
            io.stderr(`${e.message}\n\nUsage: faustprobe [OPTIONS] <FILE>\n\nFor more information, try '--help'.`);
            return 2;
        }
        io.stderr(`faustprobe: ${(e as Error).message}`);
        return 1;
    }
    if (args.help) {
        io.stdout(HELP.trimEnd());
        return 0;
    }
    if (args.version && args.format === 'json') {
        io.stdout(prettyJson({ provenance: provenance(compiler), schema_version: 1 }));
        return 0;
    }
    if (args.version) {
        io.stdout(`faustprobe ${VERSION} (TypeScript, on libfaust ${compiler.version()} through faustwasm)`);
        return 0;
    }
    if (args.timeout > 0 && !io.watchCompilation) {
        io.stderr(
            'faustprobe: --timeout needs a host that can stop a compilation: the faustprobe command does, `runCli` on the thread that calls it cannot'
        );
        return 1;
    }
    if (args.cache !== null && !io.openCache) {
        io.stderr('faustprobe: --cache needs a host with files to keep the programs in: the faustprobe command has them, `runCli` has those it is given');
        return 1;
    }
    try {
        await new Cli(args, compiler, io).run();
        return 0;
    } catch (e) {
        const error = e as Error;
        if (error instanceof CompileError) io.stderr(error.message.trimEnd());
        else io.stderr(`faustprobe: ${error.message}`);
        return 1;
    }
}

/**
 * Which tool made a JSON document: the implementation (`rust`, `c++` or
 * `typescript`, the three faustprobes), its version, the Git commit of its
 * repository it was built from and whether its sources differed from it
 * (`null` both when it was not built from a checkout), the engine that ran
 * the program and the libfaust it ran on.
 */
function provenance(compiler: ProbeCompiler): Json {
    return {
        commit: COMMIT,
        engine: 'wasm',
        implementation: 'typescript',
        libfaust: compiler.version(),
        modified: COMMIT === null ? null : MODIFIED,
        version: VERSION,
    };
}

/** What faust-rs prints when the compilation of `program` is over its limit. */
function timeoutReport(seconds: number, program: string): string {
    return [
        `error [FRS-COMP-0008] compilation timeout (${seconds}s limit exceeded)`,
        `  = note: program: \`${program}\``,
        '  = help: raise `--timeout`, or set it to 0 to disable it; a recursion whose argument never becomes a constant can also run until the limit',
    ].join('\n');
}

/** A compile failure: printed as libfaust wrote it, without the `faustprobe:` prefix. */
class CompileError extends Error {}

const DEFAULT_FRAMES_IMPULSE_TEST = 60000;

/** Where the lines that go with a result are written. */
type Sink = 'stdout' | 'stderr';
const beside = (rowsOwnStdout: boolean): Sink => (rowsOwnStdout ? 'stderr' : 'stdout');

interface Clamped {
    path: string;
    requested: number;
    applied: number;
}

const clampLine = (c: Clamped) => `# clamped ${c.path}: ${displayF64(c.requested)} -> ${displayF64(c.applied)}`;
const clampJson = (c: Clamped): Json => ({ path: c.path, requested: f64(c.requested), applied: f64(c.applied) });

function nonFiniteName(value: number): string {
    return Number.isNaN(value) ? 'NaN' : value > 0 ? '+inf' : '-inf';
}

function stem(path: string): string {
    const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(0, dot) : base;
}

function dirOf(path: string): string {
    const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    return slash < 0 ? '.' : slash === 0 ? '/' : path.slice(0, slash);
}

interface Compiled {
    factory: Factory;
    eval: EvalProgram | null;
    seconds: number;
}

class Cli {
    private readonly fmt: NumberFormat;
    /** `--cache`. */
    private cache: ProgramCache | null = null;

    constructor(
        private readonly args: Args,
        private readonly compiler: ProbeCompiler,
        private readonly io: CliIO
    ) {
        this.fmt = new NumberFormat(args.precision === null ? { kind: 'roundtrip' } : { kind: 'roundtrip' }, args.double);
    }

    private say(sink: Sink, line: string) {
        if (sink === 'stdout') this.io.stdout(line);
        else this.io.stderr(line);
    }

    private sayAll(sink: Sink, lines: Iterable<string>) {
        for (const line of lines) this.say(sink, line);
    }

    // ---------------------------------------------------------------- setup

    private format(): NumberFormat {
        return new NumberFormat(this.args.precision === null ? { kind: 'roundtrip' } : parsePrecision(this.args.precision), this.args.double);
    }

    /** Does `work`, a compilation of `program`, within the limit of `--timeout`. */
    private async limited<T>(program: string, work: () => T | Promise<T>): Promise<T> {
        const { timeout } = this.args;
        const compiled = timeout > 0 ? this.io.watchCompilation?.(timeout, timeoutReport(timeout, program)) : undefined;
        try {
            return await work();
        } finally {
            compiled?.();
        }
    }

    /**
     * Compiles `source`, the text of `file` or made from it, under the limit of
     * `--timeout`, `program` being what its report names; or takes the program
     * from the cache of `--cache`, unless it has to be compiled `anew`.
     */
    private async build(
        program: string,
        file: string,
        source: { name: string; source: string; double: boolean; args: string[]; poly: boolean },
        anew = false
    ): Promise<Factory> {
        const request = { ...source, hostDirs: [dirOf(file), ...this.args.importDirs] };
        const kept = anew ? null : this.cache?.read(request);
        if (kept) return kept;
        const importDirs = this.io.importDirs(this.compiler, request.hostDirs);
        // faustwasm's own cache does not look at the libraries: what is kept for
        // later runs must be made from those that are recorded with it
        if (anew || this.cache) clearFactoryCache(this.compiler);
        const { name, double, args, poly } = source;
        const factory = await this.limited(program, () => this.compiler.compile(name, source.source, { double, importDirs, args, poly }));
        if (!anew) this.cache?.write(request, factory, this.compiler, importDirs);
        return factory;
    }

    /** Compiles a file (or the `--eval` program over it) in a width. */
    async compileFile(
        path: string,
        double: boolean,
        evals: string[] = [],
        extra = compilerArgs(this.args),
        poly = false,
        anew = false
    ): Promise<Compiled> {
        let code: string;
        try {
            code = this.io.readText(path);
        } catch (e) {
            throw new CompileError(
                `error [FRS-SRC-0001] cannot read ${path}: ${(e as Error).message}\n  = note: path: ${path}\n  = help: check that the path exists and is a readable file`
            );
        }
        const name = stem(path);
        const evalProgram = evals.length ? new EvalProgram(code, evals) : null;
        const source = evalProgram ? evalProgram.source() : code;
        try {
            const factory = await this.build(path, path, { name, source, double, args: extra, poly }, anew);
            return { factory, eval: evalProgram, seconds: factory.compileSeconds };
        } catch (e) {
            let text = (e as Error).message.trim();
            if (evalProgram) text = evalProgram.explain(name, text);
            text = text.replace(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`, 'gm'), `${path}:`);
            throw new CompileError(text);
        }
    }

    /** The label of each output: `outN`, or the `--eval` expressions. */
    private async outputLabels(compiled: Compiled, outputs: number): Promise<string[]> {
        const ev = compiled.eval;
        if (!ev) return Array.from({ length: outputs }, (_, ch) => `out${ch}`);
        if (ev.exprs.length === 1) return ev.labels([outputs], outputs);
        const path = this.args.file!;
        let factory: Factory;
        try {
            const source = { name: stem(path), source: ev.aritySource(), double: true, args: compilerArgs(this.args), poly: false };
            factory = await this.build(path, path, source);
        } catch (e) {
            throw new CompileError(ev.explain(stem(path), (e as Error).message.trim()));
        }
        const probe = Probe.instantiate(factory, this.args.sr);
        let arities: number[] = [];
        probe.render(renderSpec({ frames: 1, input: { kind: 'zero' } }), (_, s) => (arities = Array.from(s, (c) => Math.round(c))));
        return ev.labels(arities, outputs);
    }

    private parseInput(spec: string): InputMode {
        return parseInputWith(spec, (path, channel) => {
            const decoded = decodeAudio(path, this.readBytes(path));
            let channels = decoded.channels;
            if (channels.length === 0 || channels[0].length === 0) throw new Error(`${path}: no samples`);
            if (channel !== null) {
                if (channel >= channels.length) throw new Error(`${path}: channel ${channel} requested, the file has ${channels.length}`);
                channels = [channels[channel]];
            }
            return { kind: 'file', channels, sampleRate: decoded.sampleRate, label: path };
        });
    }

    private readBytes(path: string): Uint8Array {
        try {
            return this.io.readBytes(path);
        } catch (e) {
            throw new Error(`cannot read ${path}: ${(e as Error).message}`);
        }
    }

    private inputAt(spec: string, inputs: number): InputMode {
        const input = this.parseInput(spec);
        checkImpulseChannel(input, inputs);
        if (input.kind === 'file' && input.sampleRate !== null && input.sampleRate !== this.args.sr) {
            this.io.stderr(`warning: \`--in ${spec}\` is recorded at ${input.sampleRate} Hz, the program runs at ${this.args.sr} Hz (--sr)`);
        }
        return input;
    }

    private schedule(): Schedule {
        const s = new Schedule();
        for (const [frame, assignment] of this.args.ats) {
            const [at, event] = parseAt(frame, assignment);
            s.push(at, event);
        }
        for (const note of this.args.notes) for (const [f, e] of parseNote(note)) s.push(f, e);
        for (const chord of this.args.chords) for (const [f, e] of parseChord(chord)) s.push(f, e);
        return s;
    }

    private sweepFlag(): string {
        return this.args.points !== null ? '--points' : this.args.random !== null ? '--random' : '--sweep';
    }

    /** The points of `--random N[:SEED]`: every control that nothing else on the command line writes. */
    private drawnPoints(controls: ControlMap): { axes: Axis[]; points: Point[] } {
        const a = this.args;
        let drawn: { count: number; seed: bigint };
        try {
            drawn = parseRandom(a.random!);
        } catch (e) {
            throw new Error(`--random ${a.random}: ${(e as Error).message}`);
        }
        const queries = [...[...a.sets, ...a.setA, ...a.setB].map((text) => parseAssignment(text)[0]), ...this.schedule().paramPaths()];
        const written = new Set<string>();
        for (const query of queries) {
            const r = controls.resolve(query);
            if (r.kind === 'unique') written.add(r.control.path);
        }
        // one value to draw from is none (and one compiler of two keeps such a control)
        const ranges = controls
            .list()
            .filter((c) => isWritable(c.kind) && c.max > c.min && !written.has(c.path))
            .map((c) => ({
                path: rootless(c, controls),
                toggle: c.kind === 'button' || c.kind === 'checkbox',
                min: c.min,
                max: c.max,
                step: c.step,
            }));
        if (ranges.length === 0) throw new Error('--random: the program has no control left to draw');
        return randomPoints(ranges, drawn.count, drawn.seed);
    }

    /** Refuses a `--change-at` that would change nothing, or what a render that changes cannot be measured by. */
    private checkChangeAt(points: number): void {
        const a = this.args;
        if (a.changeAt === null) return;
        if (points < 2) {
            throw new Error('--change-at goes from a point to the next: it needs two points or more, of --points, --sweep or --random');
        }
        if (a.changeAt === 0 || a.changeAt >= a.render) {
            throw new Error(`--change-at ${a.changeAt}: it takes a frame of the render after the first, 1 to ${Math.max(a.render - 1, 0)}`);
        }
        if (a.describePitch !== null && parseRustF64(a.describePitch) === null) {
            throw new Error('--change-at cannot be combined with a control as --describe-pitch: give a frequency');
        }
    }

    private sweepPoints(): { axes: Axis[]; points: Point[] } {
        if (this.args.points !== null) {
            const path = this.args.points;
            let text: string;
            try {
                text = this.io.readText(path);
            } catch (e) {
                throw new Error(`--points ${path}: ${(e as Error).message}`);
            }
            try {
                return parsePoints(text);
            } catch (e) {
                throw new Error(`--points ${path}: ${(e as Error).message}`);
            }
        }
        const axes = this.args.sweeps.map(parseAxis);
        return { axes, points: cartesian(axes) };
    }

    private measures(outputs: number): Measures {
        const a = this.args;
        return new Measures(
            {
                reduce: a.reduce,
                describe: a.describe,
                describeHop: a.describeHop ?? undefined,
                describeFft: a.describeFft ?? undefined,
                describeSpl: a.describeSpl,
                describePitch: a.describePitch,
                describeEvery: a.describeEvery,
                describeOutputs: a.describeOutputs,
                describeTolerance: a.describeTolerance,
                describeFloor: a.describeFloor,
                comparing: a.compare !== null || a.reference !== null,
                lufsWeights: a.lufsWeights,
                f0: a.f0,
            },
            outputs,
            Math.max(a.render - a.skip, 0),
            a.sr,
            a.skip
        );
    }

    /** Checks a write against its control's range; clamps it under `--clamp`. */
    private checkValue(controls: ControlMap, query: string, value: number, clamped: Clamped[]): number {
        const write = controls.checkWrite(query, value);
        if (!inRange(write)) {
            if (!this.args.clamp) throw new Error(`${rangeError(write, query)} (--clamp accepts it, clamped to the range)`);
            clamped.push({ path: write.control.path, requested: value, applied: write.applied });
        }
        return write.applied;
    }

    // ---------------------------------------------------------------- modes

    async run(): Promise<void> {
        const a = this.args;
        if (a.protocol === 'impulse-test') {
            if (a.format === 'csv') a.format = 'ir';
            rejectProtocolConflicts(a);
            if (!a.renderGiven) a.render = DEFAULT_FRAMES_IMPULSE_TEST;
        }
        rejectReportAndRepeatConflicts(a);
        if (a.effect !== null && a.nvoices === 0) throw new Error('--effect requires --nvoices > 0');
        if (a.processName !== 'process' && a.evals.length) {
            throw new Error('--process-name cannot be combined with --eval: the expressions are the program');
        }
        if (a.cache !== null) {
            refuse(
                [
                    ['--time', a.time],
                    ['--svg', a.svg !== null],
                ],
                (flag) => `--cache cannot be combined with ${flag}, which needs a compilation`
            );
            this.cache = this.io.openCache!(a.cache, (line) => this.io.stderr(line));
        }
        if (a.svg !== null) return this.runSvg();
        if (a.nvoices > 0) return this.runPoly();
        if (a.linearityTolerance !== null && a.freqresp === null) throw new Error("--linearity-tolerance is the tolerance of --freqresp's checks");
        if (a.settle !== 0 && a.freqresp === null) throw new Error('--settle delays the impulse of --freqresp; a plain render has --skip');
        if (a.freqresp !== null) return this.runFreqresp();
        return this.runRender(a.protocol === 'impulse-test');
    }

    // ---------------------------------------------------------------- --list-params

    private printControls(title: string, controls: ControlMap, fmt: NumberFormat) {
        // faust-rs pads the header's `kind` but prints a control's kind through
        // its `Display`, which ignores the width
        const row = (cells: string[], kind: string) =>
            `${cells[0].padEnd(44)} ${kind} ${cells[2].padStart(10)} ${cells[3].padStart(10)} ${cells[4].padStart(10)} ${cells[5].padStart(10)}`;
        this.io.stdout(row([title, 'kind', 'init', 'min', 'max', 'step'], 'kind'.padEnd(9)));
        for (const c of controls) {
            this.io.stdout(row([c.path, c.kind, fmt.sample(c.init), fmt.sample(c.min), fmt.sample(c.max), fmt.sample(c.step)], c.kind));
        }
    }

    /**
     * The controls of `printControls`, for the document of `--list-params
     * --format json`: the numbers written as the table writes them with
     * `--precision full`, at the program's width, whatever `--precision` says.
     */
    private controlsJson(controls: ControlMap): Json {
        const width = new NumberFormat({ kind: 'roundtrip' }, this.args.double);
        const number = (v: number) => {
            const read = Number(width.sample(v));
            return f64(Number.isNaN(read) ? v : read);
        };
        return [...controls].map((c) => ({
            init: number(c.init),
            kind: c.kind,
            max: number(c.max),
            min: number(c.min),
            path: c.path,
            step: number(c.step),
        }));
    }

    // ---------------------------------------------------------------- reporting

    private channelLines(stats: RenderStats): string[] {
        const fmt = this.fmt0();
        return stats.channels.map((c, ch) => {
            const subnormal = c.subnormalAt === null ? '' : ` subnormal=${c.subnormal} subnormal_at=${c.subnormalAt}`;
            return `# out${ch}: peak=${fmt.sample(c.peak)} rms=${fmt.computed(c.rms)} dc=${fmt.computed(c.dc)} finite=${
                c.finite ? 'yes' : 'no'
            } peak_at=${c.peakAt === null ? 'none' : c.peakAt}${subnormal}`;
        });
    }

    /** `--segment`: per segment and output, the line of `channelLines`, with the first non-finite sample. */
    private segmentLines(segments: RenderStats[]): string[] {
        return segments.flatMap((segment, k) => {
            const head = `# segment ${k} ${segment.windowStart}..${segment.windowStart + segment.windowLen} `;
            return this.channelLines(segment).map((line, ch) => {
                const first = segment.channels[ch].firstNonFinite;
                return head + line.slice(2) + (first ? ` non_finite_at=${first.frame}` : '');
            });
        });
    }

    private segmentsJson(segments: RenderStats[]): Json {
        return segments.map((segment) => ({
            start: segment.windowStart,
            frames: segment.windowLen,
            non_finite_frames: segment.nonFiniteFrames,
            channels: (this.channelsJson(segment) as { [k: string]: Json }[]).map((c, ch) => ({
                ...c,
                first_non_finite: segment.channels[ch].firstNonFinite?.frame ?? null,
            })),
        }));
    }

    private fmtCache: NumberFormat | null = null;
    private fmt0(): NumberFormat {
        if (!this.fmtCache) this.fmtCache = this.format();
        return this.fmtCache;
    }

    private channelsJson(stats: RenderStats): Json {
        return stats.channels.map((c) => ({
            peak: f64(c.peak),
            rms: f64(c.rms),
            dc: f64(c.dc),
            peak_at: c.peakAt,
            subnormal: c.subnormal,
            subnormal_at: c.subnormalAt,
        }));
    }

    private windowJson(stats: RenderStats): Json {
        return { start: stats.windowStart, frames: stats.windowLen };
    }

    private document(): { [k: string]: Json } {
        return { schema_version: 1, provenance: provenance(this.compiler), dsp: this.args.file, sr: this.args.sr };
    }

    private describeProgram(doc: { [k: string]: Json }, labels: string[] | null, compileSeconds: number) {
        if (labels) doc['eval'] = labels;
        if (this.args.time) doc['timing'] = { compile_s: f64(compileSeconds) };
    }

    private printJson(doc: Json) {
        this.io.stdout(prettyJson(doc));
    }

    private timeLines(compileSeconds: number, timing: Timing, worstName: (frame: number) => string): string[] {
        const lines = [`# time: compile ${humanSeconds(compileSeconds)}`];
        if (timing.blocks === 0) return lines;
        lines.push(
            `# time: compute ${humanSeconds(timing.computeSeconds)} for ${humanSeconds(audioSeconds(timing))} of audio (${timing.frames} frames in ${
                timing.blocks
            } block${timing.blocks === 1 ? '' : 's'}): ${threeDigits(realtimeFactor(timing))}x real time`
        );
        const fraction = worstBudgetFraction(timing);
        if (timing.worst && fraction !== null) {
            lines.push(
                `# time: worst block: ${worstName(timing.worst.frame)}, ${timing.worst.frames} frames in ${humanSeconds(
                    timing.worst.seconds
                )}, ${threeDigits(100 * fraction)}% of its ${humanSeconds(budgetSeconds(timing, timing.worst.frames))} budget`
            );
        }
        return lines;
    }

    private renderTimeLines(compileSeconds: number, timing: Timing): string[] {
        return this.timeLines(compileSeconds, timing, (frame) => `frame ${frame}`);
    }

    private totalTimeLines(total: Timing | null, compileSeconds: number, renders: number, passes: Passes | null = null): string[] {
        if (!total) return [];
        const lines = renders > 1 ? [`# time: ${renders} renders`] : [];
        return [...lines, ...this.renderTimeLines(compileSeconds, total), ...(passes ? [passesLine(passes)] : [])];
    }

    private timingJson(t: Timing): Json {
        const fraction = worstBudgetFraction(t);
        return {
            compute_s: f64(t.computeSeconds),
            audio_s: f64(audioSeconds(t)),
            frames: t.frames,
            blocks: t.blocks,
            realtime_factor: f64(realtimeFactor(t)),
            worst_block: t.worst
                ? {
                      frame: t.worst.frame,
                      frames: t.worst.frames,
                      seconds: f64(t.worst.seconds),
                      budget_s: f64(budgetSeconds(t, t.worst.frames)),
                      budget_fraction: f64(fraction ?? NaN),
                  }
                : null,
        };
    }

    private silenceNotes(probe: Probe, input: InputMode): string[] {
        const notes = ['every output is exactly zero over the window'];
        const released = probe
            .controlValues()
            .filter(([c, v]) => (c.kind === 'button' || c.kind === 'checkbox') && v === 0)
            .map(([c]) => c.path);
        if (released.length) notes.push(`buttons and checkboxes at 0: ${released.join(' ')}`);
        if (input.kind === 'zero' && probe.inputs > 0) notes.push(`input is \`zero\` and the program has ${probe.inputs} input(s)`);
        return notes;
    }

    private renderFailure(stats: RenderStats, nonFinite: [number, Located] | null, context: (frame: number) => string): string | null {
        const a = this.args;
        const above = firstAbove(stats);
        if (above && (nonFinite === null || above[1].frame <= nonFinite[1].frame)) {
            const later = nonFinite
                ? `\n  the render turns non-finite at frame ${nonFinite[1].frame}, out${nonFinite[0]} (${nonFiniteName(nonFinite[1].value)})`
                : '';
            return `a sample exceeds --fail-above ${displayF64(a.failAbove ?? 0)}\n  first: frame ${above[1].frame}, out${above[0]} = ${this.fmt0().sample(
                above[1].value
            )}${later}${context(above[1].frame)}`;
        }
        if (!nonFinite) return null;
        return `render produced non-finite samples\n  first: frame ${nonFinite[1].frame}, out${nonFinite[0]} (${nonFiniteName(nonFinite[1].value)}); ${
            stats.nonFiniteFrames
        } of ${a.render} frames affected${context(nonFinite[1].frame)}`;
    }

    // ---------------------------------------------------------------- the plain render and its sweep

    private async runRender(impulseTest: boolean): Promise<void> {
        const a = this.args;
        const fmt = this.fmt0();
        const compiled = await this.compileFile(a.file!, a.double, a.evals);
        const probe = Probe.instantiate(compiled.factory, a.sr, a.block);
        if (a.listParams) {
            if (a.format === 'json') {
                const doc = this.document();
                doc['inputs'] = probe.inputs;
                doc['outputs'] = probe.outputs;
                doc['controls'] = this.controlsJson(probe.controls);
                this.printJson(doc);
                return;
            }
            this.printControls('path', probe.controls, fmt);
            return;
        }
        const { axes, points } = a.random !== null ? this.drawnPoints(probe.controls) : this.sweepPoints();
        const measures = this.measures(probe.outputs);
        const schedule = this.schedule();
        if (schedule.needsPoly()) throw new Error('--note/--chord require --nvoices > 0');
        if (axes.length) {
            for (const path of schedule.paramPaths()) {
                const axis = axes.find((x) => x.path === path);
                if (axis) {
                    throw new Error(
                        `--at writes \`${axis.path}\`, which ${this.sweepFlag()} is also driving; the scheduled write would override the swept value`
                    );
                }
            }
        }
        const fixed = [...a.sets, ...a.setA].map(parseAssignment);
        const clampsFixed: Clamped[] = [];
        for (const [path, value] of fixed) this.checkValue(probe.controls, path, value, clampsFixed);
        for (const [, path, value] of schedule.paramWrites()) this.checkValue(probe.controls, path, value, clampsFixed);
        const axisClamps = this.checkAxes(probe.controls, axes);
        this.checkChangeAt(points.length);
        measures.ask(a.describePitch, { controls: probe.controls, fixed, points, schedule });
        if (a.bargraphs && a.format === 'ir') throw new Error('--bargraphs cannot be combined with --format ir');
        const bargraphPaths = probe.controls.bargraphs().map((c) => c.path);
        const labels = await this.outputLabels(compiled, probe.outputs);
        const legend = compiled.eval ? labels.map((l, ch) => `# eval out${ch} = ${l}`) : [];
        const sweeping = axes.length > 0;
        const verification = await this.prepareVerification(probe, schedule, axes, clampsFixed, axisClamps);
        const plain = renderSpec({
            frames: a.render,
            block: a.block,
            input: this.inputAt(a.input, probe.inputs),
            skip: a.skip,
            schedule,
            driveButtons: impulseTest,
            limit: a.failAbove,
            time: a.time,
        });
        let out: { format: AudioFormat; wide: boolean } | null = null;
        if (a.out !== null) {
            refuse(
                [
                    [this.sweepFlag(), sweeping],
                    ['--format ir', a.format === 'ir'],
                    ['--every', a.every !== 1],
                ],
                (flag) => `${flag} cannot be combined with --out, which writes every frame of one render`
            );
            out = outputFormat(a.out, probe.outputs, a.double);
        }
        if (sweeping && a.format === 'ir') throw new Error(`${this.sweepFlag()} cannot be combined with --format ir`);
        if (a.describe !== null && a.format === 'ir') throw new Error('--describe cannot be combined with --format ir');
        let segment: number | null = null;
        if (a.segment !== null) {
            if (!(a.segment > 0 && Number.isFinite(a.segment))) throw new Error('--segment takes a positive number of seconds');
            // Rust's f64::round: half away from zero
            const frames = Math.round(a.segment * a.sr);
            if (frames < 1) throw new Error(`--segment ${displayF64(a.segment)}: shorter than a frame at ${a.sr} Hz`);
            segment = frames;
        }

        // The point a render goes to at `--change-at`: the next one, the first after the last.
        const next = (index: number): Point => points[(index + 1) % points.length];
        // What the render of a point runs under: its schedule holds the writes of `--change-at`.
        const specOf = (index: number): RenderSpec => {
            if (a.changeAt === null) return plain;
            const changing = this.schedule();
            for (const [path, value] of next(index).assignments) changing.push(a.changeAt, { kind: 'set', path, value });
            return { ...plain, schedule: changing };
        };
        // A comparison takes the place of the three statistics in a sweep's
        // rows, not of a reduction or of descriptors.
        const measuresInRows = !verification.requested || a.reduce !== null || a.describe !== null;

        const sweepCsv = sweeping && a.format === 'csv';
        const rowsAlone = sweepCsv || a.format === 'ir';
        const report = a.nonFinite === 'report';
        if (sweepCsv && !a.quiet) {
            this.io.stdout(
                [
                    ...axes.map((x) => x.path),
                    ...(measuresInRows ? measures.header(probe.outputs) : []),
                    ...(a.bargraphs ? bargraphPaths : []),
                    ...(report ? ['non_finite_frame', 'non_finite_out'] : []),
                    ...verification.header(probe.outputs),
                    ...(verification.compares ? measures.likenessHeader(verification.outputs) : []),
                ].join(',')
            );
        }
        const annotate = beside(!a.quiet || rowsAlone);
        const allClamps = [...clampsFixed, ...axisClamps.map(([, c]) => c)];
        if (rowsAlone) this.sayAll(annotate, allClamps.map(clampLine));
        if (sweepCsv) {
            const heading = verification.compares ? measures.likenessHeading(null, fmt) : [];
            this.sayAll(annotate, [...legend, ...verification.sweepHeading(), ...heading]);
        }

        const runs: Json[] = [];
        let silentPoints = 0;
        const measured: Measured[] = [];
        let total: Timing | null = null;
        let totalPasses: Passes | null = null;
        // the first point that disagrees, and how many do
        let verificationFailure: { row: number; failure: Disagrees } | null = null;
        let disagreeing = 0;
        const comparisons: Comparison[] = [];
        const likenesses: Likeness[] = [];
        // the renders that turned non-finite, under `--non-finite report`
        let nonFiniteRenders = 0;
        const needSamples = verification.requested || measures.needsSamples() || out !== null;

        for (const [index, point] of points.entries()) {
            const spec = specOf(index);
            const context = (frame: number) =>
                this.failureContext(frame, this.written(probe.controls, fixed, point), spec.schedule, probe.controls);
            // `--repeat N`: N - 1 passes timed only, before the render that is
            // reported, each from the same state
            const timings: Timing[] = [];
            for (let pass = 1; pass < (a.repeat ?? 1); pass++) {
                this.prime(probe, fixed, point);
                const timed = probe.render(spec, () => {});
                if (timed.timing) timings.push(timed.timing);
            }
            this.prime(probe, fixed, point);
            const dumping = !a.quiet && out === null;
            const streaming = dumping && a.format !== 'json' && !sweepCsv;
            if (streaming) {
                if (a.format === 'csv') {
                    this.io.stdout(['frame', ...labels.map(csvField), ...(a.bargraphs ? bargraphPaths : [])].join(','));
                } else {
                    this.io.stdout(
                        `number_of_inputs  : ${String(probe.inputs).padStart(3)}\nnumber_of_outputs : ${String(probe.outputs).padStart(
                            3
                        )}\nnumber_of_frames  : ${String(a.render).padStart(6)}`
                    );
                }
            }
            const collected: number[][] = needSamples ? Array.from({ length: probe.outputs }, () => []) : [];
            const every = Math.max(a.every, 1);
            const segmenter = segment !== null ? new Segmenter(segment, probe.outputs, probe.double) : null;
            const stats = probe.render(spec, (frame, samples) => {
                segmenter?.push(frame, samples);
                if (needSamples) for (let ch = 0; ch < samples.length; ch++) collected[ch].push(samples[ch]);
                if (streaming && (frame - spec.skip) % every === 0) {
                    if (a.format === 'csv') {
                        let line = String(frame);
                        for (const v of samples) line += ',' + fmt.sample(v);
                        if (a.bargraphs) for (const [, v] of probe.bargraphs()) line += ',' + fmt.sample(v);
                        this.io.stdout(line);
                    } else {
                        this.io.stdout(irLine(frame, samples));
                    }
                }
            });
            const segments = segmenter ? segmenter.finish() : [];
            const window = collected.map((c) => Float64Array.from(c));
            if (out !== null) this.io.writeBytes(a.out!, encodeAudio(out.format, window, out.wide, a.sr));
            const nonFinite = a.format !== 'ir' ? firstNonFinite(stats) : null;
            // Under `--non-finite report` a non-finite render is a result,
            // unless a runaway that `--fail-above` sees comes first.
            const above = firstAbove(stats);
            const runawayFirst = above !== null && (nonFinite === null || above[1].frame <= nonFinite[1].frame);
            const reported: NonFiniteRender | null =
                nonFinite && report && !runawayFirst
                    ? {
                          channel: nonFinite[0],
                          first: nonFinite[1],
                          frames: stats.nonFiniteFrames,
                          of: a.render,
                          by: this.writtenBy(nonFinite[1].frame, this.written(probe.controls, fixed, point), spec.schedule, probe.controls),
                      }
                    : null;
            if (reported) nonFiniteRenders++;
            const failure = reported
                ? null
                : this.renderFailure(stats, nonFinite, context);
            if (failure) throw new Error(failure);
            // the cost reported is the fastest pass's
            let passes: Passes | null = null;
            if (timings.length) {
                if (stats.timing) timings.push(stats.timing);
                const fastest = fastestPass(timings);
                if (fastest) {
                    passes = fastest.passes;
                    stats.timing = timings[fastest.fastest];
                }
            }
            if (passes) totalPasses = passes;
            const notes = isSilent(stats) ? this.silenceNotes(probe, spec.input) : [];
            if (notes.length) silentPoints++;
            const m = measures.measure(stats, window, index);
            const bargraphs = probe.bargraphs();
            const verdict = await verification.judge(
                { start: spec.skip, channels: window },
                spec,
                fixed,
                point,
                compiled.factory,
                probe,
                context,
                { measures, measured: m, row: index }
            );
            if (verdict.failure !== null) {
                disagreeing++;
                verificationFailure ??= { row: index + 1, failure: verdict.failure };
            }
            if (verdict.comparison) comparisons.push(verdict.comparison);
            if (verdict.likeness) likenesses.push(verdict.likeness);
            if (stats.timing) {
                if (total) absorb(total, stats.timing);
                else total = { ...stats.timing };
            }
            const applied = this.applied(probe.controls, point);
            const pointClamps = [...clampsFixed, ...axisClamps.filter(([i, c]) => Object.is(point.assignments[i]?.[1], c.requested)).map(([, c]) => c)];
            if (a.format === 'json') {
                const values = (of: [string, number][]): Json => Object.fromEntries(of.map(([p, v]) => [p, f64(v)]));
                const entry: { [k: string]: Json } = { set: values(applied) };
                if (a.changeAt !== null) {
                    entry['change'] = { frame: a.changeAt, set: values(this.applied(probe.controls, next(index))) };
                }
                if (pointClamps.length) entry['clamped'] = pointClamps.map(clampJson);
                if (notes.length) entry['notes'] = notes;
                Object.assign(entry, verdict.json);
                if (report) entry['non_finite'] = reported ? nonFiniteJson(reported) : null;
                entry['window'] = this.windowJson(stats);
                const reduced = measures.reducedJson(m);
                if (reduced) entry[reduced[0]] = reduced[1];
                else entry['channels'] = this.channelsJson(stats);
                if (segmenter) entry['segments'] = this.segmentsJson(segments);
                Object.assign(entry, measures.describeJson(m));
                if (bargraphs.length) entry['bargraphs'] = Object.fromEntries(bargraphs.map(([p, v]) => [p, f64(v)]));
                if (stats.timing) {
                    const timing = this.timingJson(stats.timing) as { [k: string]: Json };
                    if (passes) timing['passes'] = passesJson(passes);
                    entry['timing'] = timing;
                }
                runs.push(entry);
            } else if (a.format === 'csv' && sweepCsv) {
                const row = [...applied.map(([, v]) => displayF64(v)), ...(measuresInRows ? measures.row(m, stats, fmt) : [])];
                if (a.bargraphs) row.push(...bargraphs.map(([, v]) => fmt.sample(v)));
                if (report) row.push(...(reported ? [String(reported.first.frame), String(reported.channel)] : ['', '']));
                row.push(...comparisonRow(verdict.comparison, fmt), ...measures.likenessRow(verdict.likeness, fmt));
                this.io.stdout(row.join(','));
                if (reported) this.sayAll(annotate, nonFiniteLines(reported, `row ${index + 1}: `));
            } else if (a.format === 'csv') {
                const sink = beside(dumping);
                this.say(
                    sink,
                    `# frames=${a.render} sr=${a.sr} window=${stats.windowStart}..${stats.windowStart + stats.windowLen} (${stats.windowLen} frames)`
                );
                this.sayAll(sink, legend);
                this.sayAll(sink, this.channelLines(stats));
                if (reported) this.sayAll(sink, nonFiniteLines(reported, ''));
                this.sayAll(sink, this.segmentLines(segments));
                this.sayAll(sink, measures.lines(m, fmt));
                for (const [p, v] of bargraphs) this.say(sink, `# bargraph ${p}=${fmt.sample(v)}`);
                this.sayAll(sink, pointClamps.map(clampLine));
                this.sayAll(
                    sink,
                    notes.map((n) => `# note: ${n}`)
                );
                this.sayAll(sink, verdict.lines);
                if (stats.timing) this.sayAll(sink, this.renderTimeLines(compiled.seconds, stats.timing));
                if (passes) this.say(sink, passesLine(passes));
            }
            measured.push(m);
        }
        if (rowsAlone) this.sayAll(annotate, this.totalTimeLines(total, compiled.seconds, points.length, totalPasses));
        if (sweepCsv && silentPoints === points.length) {
            for (const note of this.silenceNotes(probe, plain.input)) this.say(annotate, `# note: ${note} (at every sweep point)`);
        }
        if (sweepCsv) {
            const summary = [...comparisonSummary(comparisons, fmt), ...measures.likenessSummary(likenesses, fmt)];
            this.sayAll(annotate, [...measures.sweepNotes(measured), ...summary]);
        }
        if (a.format === 'json') {
            const doc = this.document();
            doc['frames'] = a.render;
            doc['reduce'] = measures.reduction;
            doc['runs'] = runs;
            this.describeProgram(doc, compiled.eval ? labels : null, compiled.seconds);
            this.printJson(doc);
        }
        // Every render has its row, those that turned non-finite included:
        // the exit status says there were some.
        if (report && nonFiniteRenders > 0) {
            throw new Error(
                points.length === 1
                    ? 'render produced non-finite samples'
                    : `${nonFiniteRenders} of ${points.length} renders produced non-finite samples`
            );
        }
        if (verificationFailure !== null) {
            const { row, failure } = verificationFailure;
            throw new Error(
                sweeping
                    ? `${disagreeing} of ${points.length} points: ${failure.what}\n  first: row ${row}, ${failure.first}`
                    : `${failure.what}\n  first: ${failure.first}`
            );
        }
    }

    private checkAxes(controls: ControlMap, axes: Axis[]): [number, Clamped][] {
        const out: [number, Clamped][] = [];
        axes.forEach((axis, index) => {
            const of: Clamped[] = [];
            for (const v of axis.values) this.checkValue(controls, axis.path, v, of);
            for (const c of of) out.push([index, c]);
        });
        return out;
    }

    private prime(probe: Probe, fixed: [string, number][], point: Point) {
        probe.reset();
        for (const [p, v] of fixed) probe.set(p, v);
        for (const [p, v] of point.assignments) probe.set(p, v);
    }

    /** The values a point's writes apply. */
    private applied(controls: ControlMap, point: Point): [string, number][] {
        return point.assignments.map(([q, v]) => {
            try {
                return [q, controls.checkWrite(q, v).applied];
            } catch {
                return [q, v];
            }
        });
    }

    /** Every control a render writes before it starts, with the value it applies. */
    private written(controls: ControlMap, fixed: [string, number][], point: Point): [string, number][] {
        const out: [string, number][] = [];
        for (const [q, v] of [...fixed, ...point.assignments]) {
            try {
                const w = controls.checkWrite(q, v);
                out.push([w.control.path, w.applied]);
            } catch {
                // not a control: refused before the render
            }
        }
        return out;
    }

    private failureContext(frame: number, written: [string, number][], schedule: Schedule, controls: ControlMap): string {
        const by = this.writtenBy(frame, written, schedule, controls);
        return writtenText(by.then, by.last);
    }

    /** The value of each written control at `frame`, and the last scheduled write before it. */
    private writtenBy(frame: number, written: [string, number][], schedule: Schedule, controls: ControlMap): WrittenBy {
        const then: [string, number][] = [];
        const record = (p: string, v: number) => {
            const entry = then.find(([q]) => q === p);
            if (entry) entry[1] = v;
            else then.push([p, v]);
        };
        let last: [number, string, number] | null = null;
        for (const [p, v] of written) record(p, v);
        for (const [at, q, v] of schedule.paramWrites()) {
            if (at > frame) break;
            try {
                const w = controls.checkWrite(q, v);
                record(w.control.path, w.applied);
                last = [at, w.control.path, w.applied];
            } catch {
                continue;
            }
        }
        return { then, last };
    }

    // ---------------------------------------------------------------- --compare, --ref, --check

    private async prepareVerification(
        probe: Probe,
        schedule: Schedule,
        axes: Axis[],
        clamped: Clamped[],
        axisClamps: [number, Clamped][]
    ): Promise<Verification> {
        const a = this.args;
        const requested = verificationRequested(a);
        const sweeping = axes.length > 0;
        if (sweeping) {
            refuse(
                [
                    ['--ref', a.reference !== null],
                    ['--check', a.checks.length > 0],
                ],
                (flag) => `${this.sweepFlag()} cannot be combined with ${flag}, which looks at one render`
            );
        }
        if (requested && a.format === 'ir') throw new Error('--format ir cannot be combined with --compare, --ref or --check');
        if (a.compare !== null && a.reference !== null) throw new Error('--compare and --ref both name the reference: give one');
        if (a.compare === null && (a.setA.length || a.setB.length)) throw new Error('--set-a and --set-b address the two programs of --compare');
        for (const [flag, v] of [
            ['--tolerance', a.tolerance],
            ['--rel-tolerance', a.relTolerance],
        ] as [string, number | null][]) {
            if (v !== null && !(v >= 0 && Number.isFinite(v))) throw new Error(`${flag} must be a non-negative number`);
        }
        if (a.toleranceDb !== null && !Number.isFinite(a.toleranceDb)) throw new Error('--tolerance-db must be a number of decibels');
        if (a.toleranceDb !== null && a.relTolerance !== null) {
            throw new Error('--rel-tolerance and --tolerance-db both give the relative tolerance: give one');
        }
        const beyond = a.compareOutputs.find((ch) => ch >= probe.outputs);
        if (beyond !== undefined) throw new Error(`--compare-outputs ${beyond}: the program has ${probe.outputs} output(s)`);
        const checks = parseChecks(a.checks, a.block);
        const otherSets = [...a.sets, ...a.setB].map(parseAssignment);
        let other: [string, Probe] | null = null;
        if (a.compare !== null) {
            const path = a.compare;
            let factory: Factory;
            try {
                factory = (await this.compileFile(path, a.double)).factory;
            } catch (e) {
                throw e instanceof CompileError ? new CompileError(`--compare: ${e.message}`) : new Error(`--compare: ${(e as Error).message}`);
            }
            const otherProbe = Probe.instantiate(factory, a.sr, a.block);
            if (otherProbe.outputs !== probe.outputs) {
                throw new Error(`--compare: \`${a.file}\` has ${probe.outputs} output(s) and \`${path}\` ${otherProbe.outputs}`);
            }
            for (const [q, v] of otherSets) {
                try {
                    this.checkValue(otherProbe.controls, q, v, clamped);
                } catch (e) {
                    throw new Error(`--compare \`${path}\`: ${(e as Error).message}`);
                }
            }
            for (const [, q, v] of schedule.paramWrites()) {
                try {
                    this.checkValue(otherProbe.controls, q, v, clamped);
                } catch (e) {
                    throw new Error(`--compare \`${path}\`: ${(e as Error).message}`);
                }
            }
            // the ranges of the second program may be others: a clamp is recorded once
            try {
                for (const [axis, c] of this.checkAxes(otherProbe.controls, axes)) {
                    const known = axisClamps.some(
                        ([i, m]) => i === axis && m.path === c.path && Object.is(m.requested, c.requested) && Object.is(m.applied, c.applied)
                    );
                    if (!known) axisClamps.push([axis, c]);
                }
            } catch (e) {
                throw new Error(`--compare \`${path}\`: ${(e as Error).message}`);
            }
            other = [path, otherProbe];
        }
        let reference: [string, Samples] | null = null;
        if (a.reference !== null) {
            const decoded = decodeAudio(a.reference, this.readBytes(a.reference));
            reference = [a.reference, { start: a.skip, channels: decoded.channels }];
        }
        return new Verification(this, requested, checks, other, otherSets, reference, sweeping);
    }

    /** Renders the subject again for a check, or the second program. */
    renderForComparison(probe: Probe, spec: RenderSpec, sets: [string, number][], what: string): Samples {
        probe.reset();
        return this.renderAsItIs(probe, spec, sets, what);
    }

    /** `renderForComparison` on the instance as it is, not reset first. */
    renderAsItIs(probe: Probe, spec: RenderSpec, sets: [string, number][], what: string): Samples {
        for (const [p, v] of sets) probe.set(p, v);
        const [stats, samples] = probe.collect(spec);
        const nf = firstNonFinite(stats);
        if (nf) {
            const [ch, { frame, value }] = nf;
            const written = this.written(probe.controls, sets, { assignments: [] });
            const context = this.failureContext(frame, written, spec.schedule, probe.controls);
            throw new Error(
                `${what} produced non-finite samples: first at frame ${frame}, out${ch} (${nonFiniteName(value)})${context}`
            );
        }
        return samples;
    }

    get argsView(): Args {
        return this.args;
    }

    get formatView(): NumberFormat {
        return this.fmt0();
    }

    /** A second compilation of the subject, both caches bypassed: the compiler's and that of `--cache`. */
    async recompile(): Promise<Factory> {
        return (await this.compileFile(this.args.file!, this.args.double, this.args.evals, undefined, false, true)).factory;
    }

    // ---------------------------------------------------------------- --freqresp

    private async runFreqresp(): Promise<void> {
        const a = this.args;
        const fmt = this.fmt0();
        refuse(
            [
                [['--reduce', 'the response is the reduction'], a.reduce !== null],
                [['--describe', 'the response is the reduction'], a.describe !== null],
                [['--points', 'a family of curves is a --sweep'], a.points !== null],
                [['--random', 'a family of curves is a --sweep'], a.random !== null],
                [['--change-at', 'a control that changes during the response makes the program time-varying'], a.changeAt !== null],
                [['--at', 'a control that changes during the response makes the program time-varying'], a.ats.length > 0],
                [['--note/--chord', 'they drive the polyphonic wrapper'], a.notes.length > 0 || a.chords.length > 0],
                [['--skip', 'the transform is that of the whole response, from frame 0'], a.skip !== 0],
                [['--every', 'the rows are frequencies, not frames'], a.every !== 1],
                [['--bargraphs', 'the rows are frequencies, not frames'], a.bargraphs],
                [['--out', 'a plain render writes the impulse response'], a.out !== null],
                [['--fail-above', 'it gates a plain render'], a.failAbove !== null],
                [['--compare/--ref/--check', 'they look at the samples of a plain render'], verificationRequested(a)],
                [['--format ir', '`.ir` holds frames'], a.format === 'ir'],
            ] as [[string, string], boolean][],
            ([flag, why]) => `${flag} cannot be combined with --freqresp: ${why}`
        );
        const grid = fr.parseGrid(a.freqresp!, a.sr);
        let tolerance: number;
        if (a.linearityTolerance !== null) {
            if (!(a.linearityTolerance >= 0 && Number.isFinite(a.linearityTolerance))) {
                throw new Error('--linearity-tolerance must be a non-negative number');
            }
            tolerance = a.linearityTolerance;
        } else tolerance = fr.defaultTolerance(a.double);
        if (a.render < 4) throw new Error('--freqresp needs a window of at least 4 frames (-n) for its linearity checks');
        const compiled = await this.compileFile(a.file!, a.double, a.evals);
        const probe = Probe.instantiate(compiled.factory, a.sr, a.block);
        if (probe.inputs === 0) throw new Error('--freqresp measures the response to an input, and the program has none');
        const input = this.parseInput(a.input);
        checkImpulseChannel(input, probe.inputs);
        let channel: number | null;
        if (input.kind === 'impulse') channel = null;
        else if (input.kind === 'impulse-channel') channel = input.channel;
        else throw new Error(`--freqresp measures an impulse response: \`--in ${a.input}\` is not \`impulse\` or \`impulse:CH\``);
        const clampsFixed: Clamped[] = [];
        const fixed = a.sets.map(parseAssignment);
        for (const [p, v] of fixed) this.checkValue(probe.controls, p, v, clampsFixed);
        const axes = a.sweeps.map(parseAxis);
        const axisClamps = this.checkAxes(probe.controls, axes);
        const labels = await this.outputLabels(compiled, probe.outputs);
        const hz = fr.frequencies(grid);
        const shift = fr.shiftFor(a.render);
        const longShifts = fr.longShiftsFor(a.render);
        const points = cartesian(axes);

        const renderTaps = (point: Point, taps: [number, number][], time: boolean): [RenderStats, Samples] => {
            this.prime(probe, fixed, point);
            return probe.collect(
                renderSpec({
                    frames: a.settle + a.render,
                    block: a.block,
                    input: { kind: 'impulses', channel, taps: taps.map(([f, amp]) => [a.settle + f, amp]) },
                    skip: a.settle,
                    time,
                })
            );
        };

        interface PointResponse {
            set: [string, number][];
            stats: RenderStats;
            deviations: [fr.Property, number][];
            longDeviation: number;
            responses: fr.ResponsePoint[][];
            tails: (number | null)[];
        }
        const label = (set: [string, number][]) => set.map(([q, v]) => `${q}=${displayF64(v)}`).join(' ');
        const measured: PointResponse[] = [];
        let total: Timing | null = null;
        for (const point of points) {
            const set = this.applied(probe.controls, point);
            const at = set.length ? `at \`${label(set)}\`, ` : '';
            const [stats, h] = renderTaps(point, [[0, 1]], a.time);
            const nf = firstNonFinite(stats);
            if (nf) {
                throw new Error(
                    `${at}the impulse response is not finite\n  first: frame ${nf[1].frame}, out${nf[0]} (${nonFiniteName(nf[1].value)}); ${
                        stats.nonFiniteFrames
                    } of ${a.render} frames affected`
                );
            }
            const deviations: [fr.Property, number][] = [];
            // the three checks, then time invariance again over long shifts (a slow modulation)
            const checks: [fr.Property, number][] = [...fr.PROPERTIES.map((p): [fr.Property, number] => [p, shift]), ...longShifts.map((l): [fr.Property, number] => ['time_invariance', l])];
            let longDeviation = 0;
            for (const [property, by] of checks) {
                const long = by !== shift;
                const [, answer] = renderTaps(point, fr.taps(property, by), false);
                const comparison = compare(answer, fr.expected(property, h, by), { abs: 0, rel: tolerance });
                const fb = firstBeyond(comparison);
                if (fb) {
                    let error = `--freqresp: ${at}the program is not linear and time-invariant: its impulse response has no transfer function to give\n  ${fr.violation(
                        property,
                        a.settle,
                        by
                    )}\n  first: frame ${fb[1].frame}, out${fb[0]}: ${fmt.sample(fb[1].value)} where ${fmt.sample(
                        fb[1].reference
                    )} was expected (tolerance ${lowerExpF64(tolerance)} of the peak)\n  usual cause: ${fr.usualCause(property)}`;
                    if (long) {
                        error += `\n  a shift of ${shift} frames did not see it change: a slow modulation, or one near its peak or its trough at frame ${a.settle}`;
                    }
                    const [silence] = renderTaps(point, [], false);
                    let loudest = 0;
                    let peak = 0;
                    silence.channels.forEach((c, ch) => {
                        if (c.peak > peak) [loudest, peak] = [ch, c.peak];
                    });
                    if (peak > tolerance * stats.channels[loudest].peak) {
                        error += `\n  with no input at all the program outputs a signal (out${loudest} peaks at ${fmt.sample(
                            peak
                        )}): it is not a function of its input alone`;
                    }
                    if (property === 'time_invariance') {
                        error +=
                            '\n  a smoothed control (si.smoo) is such an envelope until it has settled: --settle N renders N frames of silence before the impulse';
                    }
                    error +=
                        '\n  a program that is not linear is measured at one level and one frequency at a time: --in sine:HZ --skip N --reduce rms';
                    throw new Error(error);
                }
                const deviation = Math.max(0, ...comparison.channels.map(([, d]) => d.maxRel));
                if (long) longDeviation = Math.max(longDeviation, deviation);
                else deviations.push([property, deviation]);
            }
            if (stats.timing) {
                if (total) absorb(total, stats.timing);
                else total = { ...stats.timing };
            }
            measured.push({
                set,
                stats,
                deviations,
                longDeviation,
                responses: h.channels.map((c) => fr.response(c, a.sr, hz)),
                tails: h.channels.map((c) => fr.tailEnergyFraction(c)),
            });
        }
        const notesOf = (r: PointResponse) =>
            r.tails.flatMap((tail, output) =>
                tail !== null && tail > fr.RINGING
                    ? [
                          `${r.set.length ? `[${label(r.set)}] ` : ''}out${output} is still ringing ${
                              a.render
                          } frames after the impulse: what -n cut off is of the order of the last tenth's share, and near a resonance the magnitude is off by about its square root (${threeDigits(
                              100 * Math.sqrt(tail)
                          )}%); raise -n`,
                      ]
                    : []
            );

        if (a.format === 'json') {
            const runs: Json[] = measured.map((r, i) => {
                const linearity: { [k: string]: Json } = { tolerance: f64(tolerance), shift };
                for (const [p, w] of r.deviations) linearity[p] = f64(w);
                if (longShifts.length) {
                    linearity['long_shifts'] = longShifts;
                    linearity['time_invariance_long'] = f64(r.longDeviation);
                }
                const run: { [k: string]: Json } = {
                    set: Object.fromEntries(r.set.map(([q, v]) => [q, f64(v)])),
                    linearity,
                    outputs: r.responses.map((pts, output) => ({
                        output,
                        mag_db: pts.map((p) => f64(p.magnitudeDb)),
                        phase: pts.map((p) => f64(p.phase)),
                        tail_energy_fraction: r.tails[output] === null ? null : f64(r.tails[output]!),
                        peak: f64(r.stats.channels[output].peak),
                    })),
                };
                const point = points[i];
                const clamps = [...clampsFixed, ...axisClamps.filter(([ax, c]) => Object.is(point.assignments[ax]?.[1], c.requested)).map(([, c]) => c)];
                if (clamps.length) run['clamped'] = clamps.map(clampJson);
                const notes = notesOf(r);
                if (notes.length) run['notes'] = notes;
                if (r.stats.timing) run['timing'] = this.timingJson(r.stats.timing);
                return run;
            });
            const doc = this.document();
            doc['frames'] = a.render;
            doc['freqresp'] = { input: channel, settle: a.settle, hz: hz.map(f64), runs };
            this.describeProgram(doc, compiled.eval ? labels : null, compiled.seconds);
            this.printJson(doc);
            return;
        }
        if (!a.quiet) {
            const header = [...axes.map((x) => x.path), 'hz'];
            for (let o = 0; o < probe.outputs; o++) header.push(`mag_db_out${o}`, `phase_out${o}`);
            this.io.stdout(header.join(','));
            for (const r of measured) {
                hz.forEach((f, k) => {
                    const row = [...r.set.map(([, v]) => displayF64(v)), fmt.computed(f)];
                    for (const pts of r.responses) row.push(fmt.computed(pts[k].magnitudeDb), fmt.computed(pts[k].phase));
                    this.io.stdout(row.join(','));
                });
            }
        }
        const excited =
            channel !== null ? `input ${channel}` : probe.inputs === 1 ? 'the input' : `all ${probe.inputs} inputs at once`;
        const sink = beside(!a.quiet);
        this.say(
            sink,
            `# freqresp: ${hz.length} frequenc${hz.length === 1 ? 'y' : 'ies'} from ${fmt.computed(grid.fmin)} to ${fmt.computed(
                grid.fmax
            )} Hz, from the response of ${a.render} frames to an impulse on ${excited}${a.settle === 0 ? '' : ` at frame ${a.settle}`}${
                axes.length ? `, at each of ${measured.length} sweep points` : ''
            }`
        );
        if (compiled.eval) labels.forEach((l, o) => this.say(sink, `# eval out${o} = ${l}`));
        this.sayAll(sink, [...clampsFixed, ...axisClamps.map(([, c]) => c)].map(clampLine));
        for (const r of measured) {
            const tag = r.set.length ? ` [${label(r.set)}]` : '';
            this.say(
                sink,
                `# freqresp${tag}: linear and time-invariant within ${lowerExpF64(tolerance)} of the peak (${r.deviations
                    .map(([p, w]) => `${p} ${fmt.computed(w)}`)
                    .join(', ')})`
            );
            r.tails.forEach((tail, o) => {
                const c = r.stats.channels[o];
                this.say(
                    sink,
                    tail !== null
                        ? `# freqresp${tag} out${o}: peak=${fmt.sample(c.peak)} peak_at=${
                              c.peakAt === null ? 'none' : c.peakAt
                          }, the last tenth of the window holds ${fmt.computed(tail)} of the energy`
                        : `# freqresp${tag} out${o}: the response is exactly zero: nothing reaches this output from ${excited}`
                );
            });
            this.sayAll(
                sink,
                notesOf(r).map((n) => `# note: ${n}`)
            );
        }
        this.sayAll(sink, this.totalTimeLines(total, compiled.seconds, measured.length));
    }

    // ---------------------------------------------------------------- --nvoices

    private async runPoly(): Promise<void> {
        const a = this.args;
        const fmt = this.fmt0();
        if (a.format === 'ir') throw new Error('--format ir is scoped to the scalar impulse-test protocol');
        if (a.bargraphs) throw new Error('--bargraphs reads the scalar Probe only; use --nvoices 0');
        const given = compilerArgs(a);
        if (given.length) throw new Error(`the compiler options (${given.join(' ')}) reach the scalar Probe only; use --nvoices 0`);
        refuse(
            [
                ['--eval', a.evals.length > 0],
                ['--compare/--ref/--check', verificationRequested(a)],
                ['--random', a.random !== null],
                ['--change-at', a.changeAt !== null],
                ['--freqresp', a.freqresp !== null],
            ],
            (flag) => `${flag} operates on the scalar Probe only; use --nvoices 0`
        );
        const { axes, points } = this.sweepPoints();
        const sweeping = axes.length > 0;
        if (a.out !== null) {
            refuse(
                [
                    [this.sweepFlag(), sweeping],
                    ['--every', a.every !== 1],
                ],
                (flag) => `${flag} cannot be combined with --out, which writes every frame of one render`
            );
        }
        const started = Date.now();
        const poly = await this.compilePoly();
        const compileSeconds = (Date.now() - started) / 1000;
        for (const w of poly.warnings) this.io.stderr(`warning: ${w}`);
        if (a.listParams && a.format === 'json') {
            const doc = this.document();
            doc['nvoices'] = poly.nvoices;
            doc['voice_inputs'] = poly.inputs;
            doc['outputs'] = poly.outputs;
            doc['effect'] = poly.hasEffect ? { inputs: poly.busOutputs, outputs: poly.outputs } : null;
            doc['controls'] = this.controlsJson(poly.voiceControls());
            this.printJson(doc);
            return;
        }
        if (a.listParams) {
            this.io.stdout(
                `${poly.nvoices} voice(s), ${poly.inputs} input(s)/voice, ${poly.outputs} output(s), effect: ${
                    poly.hasEffect ? `yes (${poly.busOutputs} -> ${poly.outputs})` : 'no'
                }`
            );
            this.printControls('path (per voice)', poly.voiceControls(), fmt);
            return;
        }
        const fixed = a.sets.map(parseAssignment);
        const schedule = this.schedule();
        const clamped: Clamped[] = [];
        const checkPoly = (q: string, v: number) => {
            for (const { target, write } of poly.checkWrite(q, v)) {
                if (inRange(write)) continue;
                if (!a.clamp) {
                    throw new Error(
                        `${rangeError(write, q)} ${target === 'voices' ? 'on every voice' : 'on the effect'} (--clamp accepts it, clamped to the range)`
                    );
                }
                const record = { path: write.control.path, requested: v, applied: write.applied };
                if (!clamped.some((c) => c.path === record.path && Object.is(c.requested, v) && Object.is(c.applied, record.applied))) clamped.push(record);
            }
        };
        for (const [q, v] of fixed) checkPoly(q, v);
        for (const [, q, v] of schedule.paramWrites()) checkPoly(q, v);
        for (const path of schedule.paramPaths()) {
            const axis = axes.find((x) => x.path === path);
            if (axis) {
                throw new Error(
                    `--at writes \`${axis.path}\`, which ${this.sweepFlag()} is also driving; the scheduled write would override the swept value`
                );
            }
        }
        for (const axis of axes) for (const v of axis.values) checkPoly(axis.path, v);
        const measures = this.measures(poly.outputs);
        // one pitch for every render, whatever the point of a sweep
        measures.ask(a.describePitch, null);
        const spec: PolyRenderSpec = {
            frames: a.render,
            block: a.block,
            input: this.inputAt(a.input, poly.inputs),
            skip: a.skip,
            schedule,
            limit: a.failAbove,
            time: a.time,
        };
        const silence = (stats: RenderStats): string[] => {
            if (!isSilent(stats)) return [];
            const notes = ['every output is exactly zero over the window'];
            if (!schedule.needsPoly()) notes.push('no --note or --chord is scheduled: every voice stays free');
            if (spec.input.kind === 'zero' && poly.inputs > 0) notes.push(`input is \`zero\` and a voice has ${poly.inputs} input(s)`);
            return notes;
        };
        const fail = (stats: RenderStats, written: [string, number][]) => {
            const failure = this.renderFailure(stats, firstNonFinite(stats), (frame) => this.polyFailureContext(frame, written, schedule, poly));
            if (failure) throw new Error(failure);
        };
        const appliedPoly = (point: Point): [string, number][] =>
            point.assignments.map(([q, v]) => {
                try {
                    return [q, poly.checkWrite(q, v)[0].write.applied];
                } catch {
                    return [q, v];
                }
            });

        if (sweeping) {
            const csv = a.format === 'csv';
            if (csv && !a.quiet) this.io.stdout([...axes.map((x) => x.path), ...measures.header(poly.outputs)].join(','));
            if (csv) this.sayAll('stderr', clamped.map(clampLine));
            const runs: Json[] = [];
            const all: Measured[] = [];
            let silentPoints = 0;
            let total: Timing | null = null;
            let lastNotes: string[] = [];
            for (const point of points) {
                poly.reset();
                for (const [q, v] of fixed) poly.setAll(q, v);
                for (const [q, v] of point.assignments) poly.setAll(q, v);
                const collected: number[][] = Array.from({ length: poly.outputs }, () => []);
                const needs = measures.needsSamples();
                const stats = poly.render(spec, (_, s) => {
                    if (needs) for (let ch = 0; ch < s.length; ch++) collected[ch].push(s[ch]);
                });
                fail(stats, [...fixed, ...point.assignments]);
                const m = measures.measure(
                    stats,
                    collected.map((c) => Float64Array.from(c))
                );
                const notes = silence(stats);
                if (notes.length) silentPoints++;
                if (stats.timing) {
                    if (total) absorb(total, stats.timing);
                    else total = { ...stats.timing };
                }
                const applied = appliedPoly(point);
                if (csv) {
                    this.io.stdout([...applied.map(([, v]) => displayF64(v)), ...measures.row(m, stats, fmt)].join(','));
                } else {
                    const entry: { [k: string]: Json } = { set: Object.fromEntries(applied.map(([q, v]) => [q, f64(v)])) };
                    if (notes.length) entry['notes'] = notes;
                    entry['window'] = this.windowJson(stats);
                    entry['active_voices'] = poly.activeVoiceCount();
                    const reduced = measures.reducedJson(m);
                    if (reduced) entry[reduced[0]] = reduced[1];
                    else entry['channels'] = this.channelsJson(stats);
                    Object.assign(entry, measures.describeJson(m));
                    if (stats.timing) entry['timing'] = this.timingJson(stats.timing);
                    runs.push(entry);
                }
                all.push(m);
                lastNotes = notes;
            }
            if (csv) {
                this.sayAll('stderr', this.totalTimeLines(total, compileSeconds, points.length));
                if (silentPoints === points.length) for (const n of lastNotes) this.io.stderr(`# note: ${n} (at every sweep point)`);
                this.sayAll('stderr', measures.sweepNotes(all));
                return;
            }
            const doc = this.document();
            doc['nvoices'] = a.nvoices;
            doc['frames'] = a.render;
            doc['reduce'] = measures.reduction;
            if (clamped.length) doc['clamped'] = clamped.map(clampJson);
            doc['runs'] = runs;
            if (a.time) doc['timing'] = { compile_s: f64(compileSeconds) };
            this.printJson(doc);
            return;
        }

        for (const [q, v] of fixed) poly.setAll(q, v);
        const out = a.out !== null ? outputFormat(a.out, poly.outputs, a.double) : null;
        const every = Math.max(a.every, 1);
        const dumping = !a.quiet && a.format === 'csv' && out === null;
        if (dumping) this.io.stdout(['frame', ...Array.from({ length: poly.outputs }, (_, ch) => `out${ch}`)].join(','));
        const collected: number[][] = Array.from({ length: poly.outputs }, () => []);
        const keep = measures.needsSamples() || out !== null;
        const stats = poly.render(spec, (frame, s) => {
            if (keep) for (let ch = 0; ch < s.length; ch++) collected[ch].push(s[ch]);
            if (!dumping || (frame - spec.skip) % every !== 0) return;
            let line = String(frame);
            for (const v of s) line += ',' + fmt.sample(v);
            this.io.stdout(line);
        });
        const window = collected.map((c) => Float64Array.from(c));
        if (out !== null) this.io.writeBytes(a.out!, encodeAudio(out.format, window, out.wide, a.sr));
        fail(stats, fixed);
        const notes = silence(stats);
        const m = measures.measure(stats, window);
        if (a.format === 'json') {
            const doc = this.document();
            doc['nvoices'] = a.nvoices;
            doc['frames'] = a.render;
            doc['window'] = this.windowJson(stats);
            doc['active_voices'] = poly.activeVoiceCount();
            doc['channels'] = this.channelsJson(stats);
            const reduced = measures.reducedJson(m);
            if (reduced) doc[reduced[0]] = reduced[1];
            Object.assign(doc, measures.describeJson(m));
            if (clamped.length) doc['clamped'] = clamped.map(clampJson);
            if (notes.length) doc['notes'] = notes;
            if (stats.timing) {
                const t = this.timingJson(stats.timing) as { [k: string]: Json };
                t['compile_s'] = f64(compileSeconds);
                doc['timing'] = t;
            }
            this.printJson(doc);
            return;
        }
        const sink = beside(!a.quiet && a.out === null);
        this.say(
            sink,
            `# frames=${a.render} sr=${a.sr} nvoices=${a.nvoices} active_voices=${poly.activeVoiceCount()} window=${stats.windowStart}..${
                stats.windowStart + stats.windowLen
            } (${stats.windowLen} frames)`
        );
        this.sayAll(sink, this.channelLines(stats));
        this.sayAll(sink, measures.lines(m, fmt));
        this.sayAll(sink, clamped.map(clampLine));
        this.sayAll(
            sink,
            notes.map((n) => `# note: ${n}`)
        );
        if (stats.timing) this.sayAll(sink, this.renderTimeLines(compileSeconds, stats.timing));
    }

    /** The voices of an instrument and its effect: `--effect FILE`, else the program's own `effect`. */
    private async compilePoly(): Promise<PolyProbe> {
        const a = this.args;
        const voiceFactory = (await this.compileFile(a.file!, a.double, [], [], true)).factory;
        const io = (f: Factory) => JSON.parse(f.json) as { inputs: number; outputs: number };
        const busOutputs = io(voiceFactory).outputs;
        const warnings: string[] = [];
        let effect: Factory | null = null;
        if (a.effect !== null) {
            const factory = (await this.compileFile(a.effect, a.double, [], [], true)).factory;
            if (io(factory).inputs !== busOutputs) {
                throw new Error(
                    `--effect expects ${io(factory).inputs} input(s) but the poly bus produces ${busOutputs}; channel-arity auto-adaptation is out of scope for this tool, pass a matching effect`
                );
            }
            effect = factory;
        } else {
            const source = this.io.readText(a.file!);
            const tryCompile = async (code: string) => {
                try {
                    const name = 'faustprobe-effect';
                    return await this.build(name, a.file!, { name, source: code, double: a.double, args: [], poly: true });
                } catch {
                    return null;
                }
            };
            const adapted = await tryCompile(adaptedEffectSource(source));
            if (adapted) {
                if (io(adapted).inputs === busOutputs) effect = adapted;
                else {
                    warnings.push(
                        `the program's adapted \`effect\` takes ${io(adapted).inputs} input(s) but a voice has ${busOutputs} output(s): the effect is left out`
                    );
                }
            } else {
                const bare = await tryCompile(bareEffectSource(source));
                if (bare) {
                    warnings.push(
                        `the program's \`effect\` takes ${io(bare).inputs} input(s) but a voice has ${busOutputs} output(s), which \`poly-dsp.h\`'s adaptor does not reconcile (one count must be a multiple of the other): the effect is left out; pass a matching --effect FILE`
                    );
                }
            }
        }
        return PolyProbe.create(this.compiler, voiceFactory, a.nvoices, {
            effect,
            sampleRate: a.sr,
            block: a.block,
            stopLevel: a.voiceStopLevel,
            warnings,
        });
    }

    private polyFailureContext(frame: number, fixed: [string, number][], schedule: Schedule, poly: PolyProbe): string {
        const landing = (q: string, v: number): [string, number][] => {
            try {
                return poly.checkWrite(q, v).map(({ write }) => [write.control.path, write.applied]);
            } catch {
                return [];
            }
        };
        const then: [string, number][] = [];
        const record = (p: string, v: number) => {
            const entry = then.find(([q]) => q === p);
            if (entry) entry[1] = v;
            else then.push([p, v]);
        };
        let last: [number, string, number] | null = null;
        for (const [q, v] of fixed) for (const [p, w] of landing(q, v)) record(p, w);
        for (const [at, q, v] of schedule.paramWrites()) {
            if (at > frame) break;
            for (const [p, w] of landing(q, v)) {
                record(p, w);
                last = [at, p, w];
            }
        }
        let text = writtenText(then, last);
        const held = schedule.notesHeldAt(frame);
        text += held.length ? `\n  notes held then: ${held.map(([p, on]) => `${p} (on at frame ${on})`).join(', ')}` : '\n  notes held then: none';
        return text;
    }

    // ---------------------------------------------------------------- --svg

    private async runSvg(): Promise<void> {
        const a = this.args;
        refuse(
            [
                ['-n', a.renderGiven],
                ['--set', a.sets.length > 0],
                ['--sweep', a.sweeps.length > 0],
                ['--freqresp', a.freqresp !== null],
                ['--describe', a.describe !== null],
                ['--nvoices', a.nvoices > 0],
                ['--list-params', a.listParams],
                ['--out', a.out !== null],
                ['--non-finite', a.nonFinite !== 'fail'],
                ['--repeat', a.repeat !== null],
                ['--segment', a.segment !== null],
                ['--tolerance-db', a.toleranceDb !== null],
                ['--random', a.random !== null],
                ['--change-at', a.changeAt !== null],
            ],
            (flag) => `${flag} cannot be combined with --svg, which draws the program and renders nothing`
        );
        const path = a.file!;
        const code = this.io.readText(path);
        const name = stem(path);
        const ev = a.evals.length ? new EvalProgram(code, a.evals) : null;
        const importDirs = this.io.importDirs(this.compiler, [dirOf(path), ...a.importDirs]);
        const options = [...importDirs.flatMap((d) => ['-I', d]), ...compilerArgs(a), ...a.svgArgs].join(' ');
        const { FaustSvgDiagrams } = await import('@grame/faustwasm/dist/esm/index.js');
        let svgs: Record<string, string>;
        try {
            svgs = await this.limited(path, () => new FaustSvgDiagrams(this.compiler.compiler).from(name, ev ? ev.source() : code, options));
        } catch (e) {
            throw new CompileError((e as Error).message.trim() || `cannot draw ${path}`);
        }
        this.io.mkdirp(a.svg!);
        const files = Object.keys(svgs).sort();
        for (const file of files) this.io.writeBytes(`${a.svg}/${file}`, new TextEncoder().encode(svgs[file]));
        const entries = files.map((file) => [file, file.replace(/\.svg$/, '')]);
        if (a.format === 'json') {
            this.printJson({ dir: a.svg, diagrams: entries.map(([file, n]) => ({ file, name: n })) });
            return;
        }
        this.io.stdout('file,name');
        for (const [file, n] of entries) this.io.stdout(`${file},${n}`);
    }
}

/** The value of each written control at a frame, and the last scheduled write before it. */
interface WrittenBy {
    then: [string, number][];
    last: [number, string, number] | null;
}

/** What a `WrittenBy` says, one line per fact, unindented. */
function writtenLines(then: [string, number][], last: [number, string, number] | null): string[] {
    const lines = [
        then.length
            ? `controls written by then: ${then.map(([p, v]) => `${p}=${displayF64(v)}`).join(' ')}`
            : 'controls then: all at their initial values',
    ];
    if (last) lines.push(`last scheduled write before it: frame ${last[0]}, ${last[1]}=${displayF64(last[2])}`);
    return lines;
}

/** `writtenLines` as the end of a failure's message. */
function writtenText(then: [string, number][], last: [number, string, number] | null): string {
    return writtenLines(then, last)
        .map((line) => `\n  ${line}`)
        .join('');
}

/** A render that turned non-finite, under `--non-finite report`: a result, with what a failure would have said. */
interface NonFiniteRender {
    /** The output and the first non-finite sample of the render. */
    channel: number;
    first: Located;
    /** Frames with a non-finite sample on any output, and frames rendered. */
    frames: number;
    of: number;
    /** The controls written by its frame. */
    by: WrittenBy;
}

/** Its `# non-finite:` lines, each prefixed with `tag` (`row 2: ` in a sweep). */
function nonFiniteLines(r: NonFiniteRender, tag: string): string[] {
    return [
        `frame ${r.first.frame}, out${r.channel} (${nonFiniteName(r.first.value)}); ${r.frames} of ${r.of} frames affected`,
        ...writtenLines(r.by.then, r.by.last),
    ].map((line) => `# non-finite: ${tag}${line}`);
}

/** Its `non_finite` object in a JSON run. */
function nonFiniteJson(r: NonFiniteRender): Json {
    return {
        controls: Object.fromEntries(r.by.then.map(([p, v]) => [p, f64(v)])),
        frame: r.first.frame,
        frames: r.frames,
        last_scheduled_write: r.by.last ? { frame: r.by.last[0], path: r.by.last[1], value: f64(r.by.last[2]) } : null,
        output: r.channel,
        value: nonFiniteName(r.first.value),
    };
}

/** The `# time:` line of `--repeat`: the N passes' `compute` times. */
function passesLine(p: Passes): string {
    return `# time: ${p.count} passes: compute min ${humanSeconds(p.min)}, median ${humanSeconds(p.median)}, max ${humanSeconds(
        p.max
    )}, spread ${threeDigits(100 * passesSpread(p))}%`;
}

/** `passesLine` for the JSON documents: the `passes` of a `timing`. */
function passesJson(p: Passes): Json {
    return { count: p.count, max_s: f64(p.max), median_s: f64(p.median), min_s: f64(p.min), spread: f64(passesSpread(p)) };
}

/** One frame of the `.ir` text. */
function irLine(frame: number, samples: ArrayLike<number>): string {
    let line = `${String(frame).padStart(6)} : `;
    for (let i = 0; i < samples.length; i++) {
        let v = samples[i];
        if (Number.isFinite(v) && Math.abs(v) < 0.000001) v = 0;
        const text = Number.isNaN(v) ? 'NaN' : v === Infinity ? 'inf' : v === -Infinity ? '-inf' : fixedF64(v, 6);
        line += ' ' + text.padStart(8);
    }
    return line;
}

/** Refuses `--non-finite report`, `--repeat` and `--segment` where they do not apply, and a `--repeat` of no pass. */
function rejectReportAndRepeatConflicts(a: Args) {
    const otherModes: [string, boolean][] = [
        ['--nvoices', a.nvoices > 0],
        ['--freqresp', a.freqresp !== null],
    ];
    if (a.nonFinite === 'report') {
        refuse(
            [
                ...otherModes,
                ['--compare', a.compare !== null],
                ['--ref', a.reference !== null],
                ['--check', a.checks.length > 0],
                ['--format ir', a.format === 'ir'],
            ],
            (flag) => `--non-finite report cannot be combined with ${flag}: it reports a plain render, a sweep or --points`
        );
    }
    if (a.repeat !== null) {
        if (a.repeat === 0) throw new Error('--repeat takes a number of passes, at least 1');
        refuse(
            [['--sweep', a.sweeps.length > 0], ['--points', a.points !== null], ['--random', a.random !== null], ...otherModes],
            (flag) => `--repeat cannot be combined with ${flag}: it times the passes of one render`
        );
    }
    if (a.segment !== null) {
        refuse(
            [
                ['--sweep', a.sweeps.length > 0],
                ['--points', a.points !== null],
                ['--random', a.random !== null],
                ['--format ir', a.format === 'ir'],
                ...otherModes,
            ],
            (flag) => `--segment cannot be combined with ${flag}: it measures one render`
        );
    }
}

function rejectProtocolConflicts(a: Args) {
    const offenders = (
        [
            ['--sr', a.sr !== 44100],
            ['--block', a.block !== 64],
            ['--in', a.input !== 'impulse'],
            ['--skip', a.skip !== 0],
            ['--bargraphs', a.bargraphs],
            ['--every', a.every !== 1],
            ['--set', a.sets.length > 0],
            ['--format', a.format !== 'ir'],
            ['--sweep', a.sweeps.length > 0],
            ['--points', a.points !== null],
            ['--random', a.random !== null],
            ['--change-at', a.changeAt !== null],
            ['--reduce', a.reduce !== null],
            ['--describe', a.describe !== null],
            ['--at', a.ats.length > 0],
            ['--note/--chord', a.notes.length > 0 || a.chords.length > 0],
            ['--nvoices', a.nvoices !== 0],
            ['--precision', a.precision !== null],
            ['--out', a.out !== null],
            ['--fail-above', a.failAbove !== null],
            ['--eval', a.evals.length > 0],
            ['--compare/--ref/--check', verificationRequested(a)],
            ['--freqresp', a.freqresp !== null],
            ['--svg', a.svg !== null],
            ['--non-finite', a.nonFinite !== 'fail'],
            ['--repeat', a.repeat !== null],
            ['--segment', a.segment !== null],
        ] as [string, boolean][]
    )
        .filter(([, g]) => g)
        .map(([f]) => f);
    if (offenders.length) throw new Error(`--protocol impulse-test fixes the rendering conditions; remove ${offenders.join(', ')}`);
}

type Check =
    | { kind: 'block'; size: number }
    | { kind: 'reset' }
    | { kind: 'reinit'; rate: number }
    | { kind: 'determinism' }
    | { kind: 'width' };

const checkName = (c: Check) => (c.kind === 'block' ? `block=${c.size}` : c.kind === 'reinit' ? `reinit=${c.rate}` : c.kind);

const DEFAULT_CHECK_BLOCKS = [1, 7, 512];

function parseChecks(specs: string[], ownBlock: number): Check[] {
    const checks: Check[] = [];
    const push = (c: Check) => {
        if (c.kind === 'block' && c.size === ownBlock) return;
        if (!checks.some((x) => checkName(x) === checkName(c))) checks.push(c);
    };
    for (const spec of specs) {
        if (spec === 'reset' || spec === 'determinism' || spec === 'width') push({ kind: spec });
        else if (spec === 'block') DEFAULT_CHECK_BLOCKS.forEach((size) => push({ kind: 'block', size }));
        else if (spec === 'all') {
            DEFAULT_CHECK_BLOCKS.forEach((size) => push({ kind: 'block', size }));
            push({ kind: 'reset' });
            push({ kind: 'determinism' });
            push({ kind: 'width' });
        } else if (spec.startsWith('reinit=')) {
            for (const rate of spec.slice(7).split(',')) {
                const t = rate.trim();
                // Rust's `i32` parse: an optional sign, digits, at most 2^31 - 1
                const sr = /^[+-]?\d+$/.test(t) ? Number(t) : NaN;
                if (!(sr > 0 && sr <= 2147483647)) throw new Error(`\`--check ${spec}\`: \`${rate}\` is not a sample rate`);
                push({ kind: 'reinit', rate: sr });
            }
        } else if (spec.startsWith('block=')) {
            for (const size of spec.slice(6).split(',')) {
                const t = size.trim();
                if (!/^\d+$/.test(t) || parseInt(t, 10) === 0) throw new Error(`\`--check ${spec}\`: \`${size}\` is not a block size`);
                push({ kind: 'block', size: parseInt(t, 10) });
            }
        } else {
            throw new Error(`unknown check \`${spec}\` (expected block[=N1,N2,...], reset, reinit=SR0[,SR1,...], determinism, width or all)`);
        }
    }
    return checks;
}

/** faustwasm caches factories by source: a second compilation must bypass the cache. */
function clearFactoryCache(compiler: ProbeCompiler) {
    const cls = compiler.compiler.constructor as unknown as { gFactories?: Map<string, unknown> };
    cls.gFactories?.clear();
}

function bytesEqual(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

/**
 * A control's path without its first group, which is the program's own name
 * when it declares none: two versions of a program differ there and nowhere
 * else. The whole path when that would name two controls.
 */
function rootless(control: Control, controls: ControlMap): string {
    const path = control.path.replace(/^\/+/, '');
    const slash = path.indexOf('/');
    const rest = path.slice(slash + 1);
    return slash >= 0 && controls.resolve(rest).kind === 'unique' ? rest : control.path;
}

/** A comparison or a check that failed: what did, and where first. */
interface Disagrees {
    what: string;
    first: string;
}

interface Verdict {
    lines: string[];
    json: { [k: string]: Json };
    failure: Disagrees | null;
    /** The comparison with the second program or the saved render. */
    comparison: Comparison | null;
    /** The same of the descriptors, under `--describe`. */
    likeness: Likeness | null;
}

/** What a render is measured by, what it measured, and its place in a sweep. */
interface MeasuredRender {
    measures: Measures;
    measured: Measured;
    row: number;
}

class Verification {
    private readonly tolerance: Tolerance;
    private readonly explicitTolerance: boolean;
    /** `--tolerance-db`: the relative tolerance, as given in decibels. */
    private readonly toleranceDb: number | null;
    /**
     * Whether a sample beyond the tolerance fails the command, or is only
     * reported: `--describe-tolerance` alone judges the descriptors instead.
     */
    private readonly judgesSamples: boolean;
    /** `--compare-outputs`; null for all. */
    readonly outputs: number[] | null;

    constructor(
        private readonly cli: Cli,
        readonly requested: boolean,
        private readonly checks: Check[],
        private readonly other: [string, Probe] | null,
        private readonly otherSets: [string, number][],
        private readonly reference: [string, Samples] | null,
        /** Whether the render is one of a sweep's. */
        private readonly sweeping: boolean
    ) {
        const a = cli.argsView;
        this.tolerance = {
            abs: a.tolerance ?? 0,
            rel: a.relTolerance ?? (a.toleranceDb !== null ? Math.pow(10, a.toleranceDb / 20) : 0),
        };
        this.explicitTolerance = a.tolerance !== null || a.relTolerance !== null || a.toleranceDb !== null;
        this.judgesSamples = this.explicitTolerance || a.describeTolerance === null;
        this.toleranceDb = a.toleranceDb;
        this.outputs = a.compareOutputs.length ? a.compareOutputs : null;
    }

    /** Whether the points of a sweep are compared with a second program. */
    get compares(): boolean {
        return this.other !== null;
    }

    /** Whether `max_db` and `rms_db` go with a comparison. */
    private get inDb(): boolean {
        return this.toleranceDb !== null || this.sweeping;
    }

    /** The line that names the reference and the tolerance. */
    private heading(name: string): string {
        if (!this.judgesSamples) return `# compare: against ${name} (a report: --describe-tolerance judges the descriptors)`;
        const relative = this.toleranceDb !== null ? `db=${displayF64(this.toleranceDb)}` : `rel=${displayF64(this.tolerance.rel)}`;
        return `# compare: against ${name}, tolerance abs=${displayF64(this.tolerance.abs)} ${relative}`;
    }

    /** What is said once, before the rows of a sweep that compares. */
    sweepHeading(): string[] {
        return this.other ? [this.heading(this.other[0])] : [];
    }

    /** The columns a comparison adds to a sweep's rows; none without one. */
    header(outputs: number): string[] {
        if (!this.other) return [];
        const compared = this.outputs ?? Array.from({ length: outputs }, (_, ch) => ch);
        return compared.flatMap((ch) => ['max_abs', 'max_db', 'rms_db', 'first_beyond'].map((name) => `${name}_out${ch}`));
    }

    async judge(
        render: Samples,
        spec: RenderSpec,
        fixed: [string, number][],
        point: Point,
        factory: Factory,
        probe: Probe,
        context: (frame: number) => string,
        { measures, measured, row }: MeasuredRender
    ): Promise<Verdict> {
        const verdict: Verdict = { lines: [], json: {}, failure: null, comparison: null, likeness: null };
        if (!this.requested) return verdict;
        const fmt = this.cli.formatView;
        const a = this.cli.argsView;
        const failed = (what: string, c: Comparison) => {
            const fb = firstBeyond(c);
            if (verdict.failure === null && fb) {
                const [ch, { frame, value, reference }] = fb;
                verdict.failure = {
                    what,
                    first: `frame ${frame}, out${ch}: ${fmt.sample(value)} vs ${fmt.sample(reference)}${context(frame)}`,
                };
            }
        };
        // the descriptors beyond their tolerance: said when no sample is
        let unlike: Disagrees | null = null;
        let reference: [string, Samples] | null = null;
        if (this.other) {
            const [path, other] = this.other;
            reference = [path, this.cli.renderForComparison(other, spec, [...this.otherSets, ...point.assignments], `\`${path}\``)];
        } else if (this.reference) reference = this.reference;
        if (reference) {
            const [name, samples] = reference;
            let comparison: Comparison;
            try {
                comparison = compare(render, samples, this.tolerance, this.outputs);
            } catch (e) {
                throw new Error(`cannot compare with \`${name}\`: ${(e as Error).message}`);
            }
            verdict.lines.push(this.heading(name));
            verdict.lines.push(...comparisonLines('compare', comparison, this.judgesSamples, this.inDb, fmt));
            const json = comparisonJson(comparison, this.inDb) as { [k: string]: Json };
            json['reference'] = name;
            if (measures.judges()) json['gate'] = this.judgesSamples;
            verdict.json['compare'] = json;
            verdict.comparison = comparison;
            if (this.judgesSamples && !agrees(comparison)) failed(`the render differs from \`${name}\` beyond the tolerance`, comparison);
            verdict.likeness = measures.against(measured, samples.channels, row, this.outputs);
            if (verdict.likeness) {
                verdict.lines.push(...measures.likenessLines(verdict.likeness, fmt));
                Object.assign(json, measures.likenessJson(verdict.likeness));
                const first = measures.firstBeyond(verdict.likeness, fmt);
                if (first !== null) unlike = { what: `the descriptors differ from \`${name}\` beyond the tolerance`, first };
            }
        }
        const checksJson: Json[] = [];
        for (const check of this.checks) {
            const tag = `check ${checkName(check)}`;
            let samples: Samples;
            let gate = true;
            let limit = this.tolerance;
            if (check.kind === 'block') {
                const fresh = Probe.instantiate(factory, a.sr, check.size);
                samples = this.cli.renderForComparison(fresh, { ...spec, block: check.size }, fixed, tag);
            } else if (check.kind === 'reset') {
                samples = this.cli.renderForComparison(probe, spec, fixed, tag);
            } else if (check.kind === 'reinit') {
                // a first life at the first rate, under the same writes and
                // schedule, whatever it gives; then `init` at the render's
                // rate, and the writes again, as a host does
                const again = Probe.instantiate(factory, check.rate, spec.block);
                for (const [p, v] of fixed) again.set(p, v);
                again.render(spec, () => {});
                again.init(a.sr);
                verdict.lines.push(`# ${tag}: ${spec.frames} frames at ${check.rate} Hz, then init(${a.sr}) on the same instance`);
                samples = this.cli.renderAsItIs(again, spec, fixed, tag);
            } else if (check.kind === 'determinism') {
                const second = await this.cli.recompile();
                const same = bytesEqual(wasmBytes(factory), wasmBytes(second));
                verdict.lines.push(`# ${tag}: a second compilation gives ${same ? 'the same' : 'ANOTHER'} WebAssembly module`);
                verdict.lines.push(`# ${tag}: rendered by a fresh instance of the second compilation`);
                samples = this.cli.renderForComparison(Probe.instantiate(second, a.sr, spec.block), spec, fixed, tag);
                limit = { abs: 0, rel: 0 };
            } else {
                const otherWidth = (await this.cli.compileFile(a.file!, !a.double, a.evals)).factory;
                verdict.lines.push(
                    `# ${tag}: this render in ${a.double ? 'double' : 'single'} precision against the ${a.double ? 'single' : 'double'} one${
                        this.explicitTolerance ? '' : ' (a report: no tolerance given)'
                    }`
                );
                samples = this.cli.renderForComparison(Probe.instantiate(otherWidth, a.sr, spec.block), spec, fixed, tag);
                gate = this.explicitTolerance;
            }
            let comparison: Comparison;
            try {
                comparison = compare(render, samples, limit, this.outputs);
            } catch (e) {
                throw new Error(`${tag}: ${(e as Error).message}`);
            }
            verdict.lines.push(...comparisonLines(tag, comparison, gate, this.inDb, fmt));
            const json = comparisonJson(comparison, this.inDb) as { [k: string]: Json };
            json['check'] = checkName(check);
            json['gate'] = gate;
            checksJson.push(json);
            if (gate && !agrees(comparison)) failed(`--${tag} failed: the render is not the same`, comparison);
        }
        if (checksJson.length) verdict.json['checks'] = checksJson;
        verdict.failure ??= unlike;
        return verdict;
    }
}

function wasmBytes(factory: Factory): Uint8Array | undefined {
    return factory.code;
}

/**
 * `maxRel` or `rmsRel` in decibels, rounded to 0.01 dB (half away from zero): the three
 * faustprobes compute a logarithm with three math libraries, which may part in
 * the last bit, never in the second decimal. Minus infinity for identical
 * renders, plus infinity against a silent reference.
 */
function decibels(relative: number): number {
    if (relative === 0) return -Infinity;
    const db = 20 * Math.log10(relative) * 100;
    return (Math.sign(db) * Math.round(Math.abs(db))) / 100;
}

/** The fields of `Verification.header` for one point. */
function comparisonRow(c: Comparison | null, fmt: NumberFormat): string[] {
    return (c?.channels ?? []).flatMap(([, d]) => [
        fmt.computed(d.maxAbs),
        fmt.computed(decibels(d.maxRel)),
        fmt.computed(decibels(d.rmsRel)),
        d.firstBeyond ? String(d.firstBeyond.frame) : '',
    ]);
}

/** What is said once, after the rows: the largest difference of all the points, as a peak and as an RMS, and where each is. */
function comparisonSummary(comparisons: Comparison[], fmt: NumberFormat): string[] {
    if (comparisons.length === 0) return [];
    if (comparisons.every(identical)) return ['# compare: identical at every point'];
    const worst = (of: (d: ChannelDiff) => number): string => {
        let [largest, row, output] = [-Infinity, 0, 0];
        comparisons.forEach((c, index) => {
            for (const [ch, d] of c.channels) if (of(d) > largest) [largest, row, output] = [of(d), index + 1, ch];
        });
        return `${fmt.computed(decibels(largest))} at row ${row}, out${output}`;
    };
    return [`# compare: largest max_db=${worst((d) => d.maxRel)}; largest rms_db=${worst((d) => d.rmsRel)}`];
}

function comparisonLines(tag: string, c: Comparison, gate: boolean, inDb: boolean, fmt: NumberFormat): string[] {
    return c.channels.map(([ch, d]) => {
        if (d.identical) return `# ${tag} out${ch}: identical`;
        const at = d.maxAbsAt === null ? 'a non-finite sample' : `frame ${d.maxAbsAt}`;
        const verdict =
            d.firstBeyond && gate
                ? `first beyond tolerance: frame ${d.firstBeyond.frame} (${fmt.sample(d.firstBeyond.value)} vs ${fmt.sample(d.firstBeyond.reference)})`
                : d.firstBeyond
                  ? `first difference: frame ${d.firstBeyond.frame}`
                  : 'within tolerance';
        const db = inDb ? `, max_db=${fmt.computed(decibels(d.maxRel))}, rms_db=${fmt.computed(decibels(d.rmsRel))}` : '';
        return `# ${tag} out${ch}: max_abs=${fmt.computed(d.maxAbs)} at ${at}, max_rel=${fmt.computed(d.maxRel)}${db}, ${verdict}`;
    });
}

function comparisonJson(c: Comparison, inDb: boolean): Json {
    return {
        agrees: agrees(c),
        channels: c.channels.map(([ch, d]) => ({
            ...(inDb ? { max_db: f64(decibels(d.maxRel)), rms_db: f64(decibels(d.rmsRel)) } : {}),
            output: ch,
            identical: d.identical,
            max_abs: f64(d.maxAbs),
            max_abs_at: d.maxAbsAt,
            max_rel: f64(d.maxRel),
            first_beyond: d.firstBeyond
                ? { frame: d.firstBeyond.frame, value: f64(d.firstBeyond.value), reference: f64(d.firstBeyond.reference) }
                : null,
        })),
    };
}
