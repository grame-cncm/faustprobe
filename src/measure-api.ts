/**
 * High-level entry points for a host (an MCP server, a web page): measure a
 * source held in memory, or run the command over an in-memory file system.
 */

import { runCli, type CliIO } from './cli.js';
import { Probe, ProbeCompiler, PolyProbe, renderSpec } from './engine.js';
import {
    checkDescriptors,
    checkEvery,
    checkPitch,
    descriptorName,
    DEFAULT_DESCRIBE_SETTINGS,
    parseDescriptors,
    stretches,
    type DescribeSettings,
} from './describe.js';
import { checkAsked, followedValues, readAll, readingsOf, startOf, type DescribeOutputs, type FollowedValues } from './measure.js';
import { parseInput, type InputMode, type RenderStats } from './render.js';
import { parseAt, parseChord, parseNote, Schedule } from './schedule.js';

/** What `measure` renders and reports. */
export interface MeasureRequest {
    /** The Faust source. */
    code: string;
    /** Name it compiles under: the root of the control paths (default `dsp`). */
    name?: string;
    /** Library files the source imports, name to text (written under one virtual directory). */
    libraries?: Record<string, string>;
    sampleRate?: number;
    frames?: number;
    block?: number;
    /** `--in` syntax (`impulse`, `zero`, `sine:440`, `white:7`...), or an input mode. Default `impulse`. */
    input?: string | InputMode;
    skip?: number;
    /** `--set`: control (path or trailing fragment) to value. */
    set?: Record<string, number>;
    /** `--at FRAME PATH=VALUE`. */
    at?: [number, string, number][];
    /** `--note` / `--chord` specs; require `nvoices`. */
    notes?: string[];
    chords?: string[];
    nvoices?: number;
    /** `--describe` list, e.g. `lufs,true-peak,attack`. */
    describe?: string;
    describeSettings?: Partial<DescribeSettings>;
    /** `--describe-pitch`: the pitch that `pitch`, `clarity`, `noise`, `noise-band` and `vibrato` compare the render with, Hz. */
    describePitch?: number;
    /** `--describe-every`: also follow the descriptors on consecutive stretches of so many seconds. */
    describeEvery?: number;
    /** `--describe-outputs`: `each` reads every output by itself instead of their mean (`mid`, the default). */
    describeOutputs?: DescribeOutputs;
    /** Single precision (as faust-rs's default) instead of double. */
    single?: boolean;
    /** Keep the window's samples in the result. */
    keepSamples?: boolean;
}

export interface MeasureResult {
    inputs: number;
    outputs: number;
    stats: RenderStats;
    /** Bargraph values after the render (block rate). */
    bargraphs: Record<string, number>;
    /** Descriptor name to value (NaN when it has none). */
    describe: Record<string, number>;
    /** With `describeOutputs: 'each'`: the descriptors read on each output, which are then not in `describe`. */
    describeOutputs?: Record<string, number>[];
    /**
     * With `describeEvery`: the start of each stretch, seconds from the window's start, and each descriptor followed;
     * `outputs` holds those read on each output, with `describeOutputs: 'each'`.
     */
    describeEvery?: { seconds: number; at: number[]; descriptors: Record<string, FollowedValues>; outputs?: Record<string, FollowedValues>[] };
    activeVoices?: number;
    samples?: Float64Array[];
}

let libraryDirs = 0;

/** Compiles `request.code`, renders it and measures the window. */
export async function measure(compiler: ProbeCompiler, request: MeasureRequest): Promise<MeasureResult> {
    const sr = request.sampleRate ?? 44100;
    const frames = request.frames ?? 15000;
    const importDirs: string[] = [];
    if (request.libraries && Object.keys(request.libraries).length) {
        const dir = `/faustprobe/mem${libraryDirs++}`;
        compiler.writeFiles(dir, request.libraries);
        importDirs.push(dir);
    }
    const nvoices = request.nvoices ?? 0;
    const factory = await compiler.compile(request.name ?? 'dsp', request.code, { double: !request.single, importDirs, poly: nvoices > 0 });
    const input = typeof request.input === 'string' ? parseInput(request.input) : (request.input ?? ({ kind: 'impulse' } as InputMode));
    const schedule = new Schedule();
    for (const [frame, path, value] of request.at ?? []) {
        const [at, event] = parseAt(String(frame), `${path}=${value}`);
        schedule.push(at, event);
    }
    for (const n of request.notes ?? []) for (const [f, e] of parseNote(n)) schedule.push(f, e);
    for (const c of request.chords ?? []) for (const [f, e] of parseChord(c)) schedule.push(f, e);
    const skip = request.skip ?? 0;
    const settings = { ...DEFAULT_DESCRIBE_SETTINGS, ...request.describeSettings };
    const descriptors = request.describe ? parseDescriptors(request.describe) : [];
    const keep = request.keepSamples || descriptors.length > 0;
    const window: number[][] = [];
    const onFrame = keep
        ? (_: number, s: Float64Array) => {
              for (let ch = 0; ch < s.length; ch++) (window[ch] ??= []).push(s[ch]);
          }
        : undefined;

    let stats: RenderStats;
    let inputs: number;
    let outputs: number;
    let bargraphs: Record<string, number> = {};
    let activeVoices: number | undefined;
    if (nvoices > 0) {
        const poly = PolyProbe.create(compiler, factory, nvoices, { sampleRate: sr, block: request.block ?? 64 });
        for (const [q, v] of Object.entries(request.set ?? {})) poly.setAll(q, v);
        inputs = poly.inputs;
        outputs = poly.outputs;
        stats = poly.render({ frames, block: request.block ?? 64, input, skip, schedule, limit: null, time: false }, onFrame);
        activeVoices = poly.activeVoiceCount();
    } else {
        if (schedule.needsPoly()) throw new Error('notes and chords require nvoices > 0');
        const probe = Probe.instantiate(factory, sr, request.block ?? 64);
        for (const [q, v] of Object.entries(request.set ?? {})) probe.set(q, v);
        inputs = probe.inputs;
        outputs = probe.outputs;
        stats = probe.render(renderSpec({ frames, block: request.block ?? 64, input, skip, schedule }), onFrame);
        bargraphs = Object.fromEntries(probe.bargraphs());
    }
    const samples = Array.from({ length: outputs }, (_, ch) => Float64Array.from(window[ch] ?? []));
    const { describePitch, describeEvery: every } = request;
    const measured = Math.max(frames - skip, 0);
    if (descriptors.length) checkDescriptors(descriptors, settings, outputs, measured, sr);
    checkAsked(descriptors, describePitch !== undefined);
    if (every !== undefined) checkEvery(descriptors, every, measured, sr);
    if (describePitch !== undefined) checkPitch(descriptors, [{ from: 0, to: measured, hz: describePitch }], measured, sr);
    const asked = describePitch !== undefined ? new Float64Array(measured).fill(describePitch) : [];
    const describeOutputs = request.describeOutputs ?? 'mid';
    const readings = readingsOf(descriptors, describeOutputs, outputs);
    const { described, followed } = readAll(readings, samples, sr, settings, asked, every ?? null);
    const describedOn = (output: number | null): Record<string, number> =>
        Object.fromEntries(readings.flatMap((r, i) => (r.output === output ? [[descriptorName(r.descriptor), described[i]]] : [])));
    const each = describeOutputs === 'each' ? samples.map((_, ch) => ch) : null;
    const result: MeasureResult = { inputs, outputs, stats, bargraphs, describe: describedOn(null) };
    if (each) result.describeOutputs = each.map(describedOn);
    if (every !== undefined) {
        const followedOn = (output: number | null): Record<string, FollowedValues> =>
            Object.fromEntries(
                followed.flatMap((f) => (f.output === output ? [[descriptorName(f.descriptor), followedValues(f, every)]] : []))
            );
        result.describeEvery = {
            seconds: every,
            at: Array.from({ length: stretches(measured, every, sr) }, (_, k) => startOf(k, every)),
            descriptors: followedOn(null),
        };
        if (each) result.describeEvery.outputs = each.map(followedOn);
    }
    if (activeVoices !== undefined) result.activeVoices = activeVoices;
    if (request.keepSamples) result.samples = samples;
    return result;
}

/** What `runInMemory` returns. */
export interface CliRun {
    status: number;
    stdout: string;
    stderr: string;
    /** Files the command wrote (`--out`, `--svg`), path to bytes. */
    written: Record<string, Uint8Array>;
}

/**
 * Runs the `faustprobe` command over an in-memory file system: `files` maps
 * the paths the arguments name to their contents. Add `--format json` to get
 * a document to parse.
 */
export async function runInMemory(compiler: ProbeCompiler, argv: string[], files: Record<string, string | Uint8Array>): Promise<CliRun> {
    const out: string[] = [];
    const err: string[] = [];
    const written: Record<string, Uint8Array> = {};
    const lookup = (p: string) => {
        const f = files[p] ?? written[p];
        if (f === undefined) throw new Error('No such file or directory (os error 2)');
        return f;
    };
    const dirs = new Map<string, string>();
    const io: CliIO = {
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
        readText: (p) => {
            const f = lookup(p);
            return typeof f === 'string' ? f : new TextDecoder().decode(f);
        },
        readBytes: (p) => {
            const f = lookup(p);
            return typeof f === 'string' ? new TextEncoder().encode(f) : f;
        },
        writeBytes: (p, data) => (written[p] = data),
        mkdirp: () => {},
        importDirs: (c, hostDirs) =>
            hostDirs.map((dir) => {
                let v = dirs.get(dir);
                if (v === undefined) {
                    v = `/faustprobe/mem${libraryDirs++}`;
                    const prefix = dir === '.' ? '' : dir.endsWith('/') ? dir : dir + '/';
                    const inDir: Record<string, string | Uint8Array> = {};
                    for (const [p, content] of Object.entries(files)) {
                        if (p.startsWith(prefix) && /\.(lib|dsp)$/.test(p)) inDir[p.slice(prefix.length)] = content;
                    }
                    c.writeFiles(v, inDir);
                    dirs.set(dir, v);
                }
                return v;
            }),
    };
    const status = await runCli(argv, compiler, io);
    const text = (lines: string[]) => (lines.length ? lines.join('\n') + '\n' : '');
    return { status, stdout: text(out), stderr: text(err), written };
}
