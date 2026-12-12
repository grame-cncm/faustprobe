/**
 * High-level entry points for a host (an MCP server, a web page): measure a
 * source held in memory, or run the command over an in-memory file system.
 */

import { runCli, type CliIO } from './cli.js';
import { Probe, ProbeCompiler, PolyProbe, renderSpec } from './engine.js';
import { checkDescriptors, describe, descriptorName, DEFAULT_DESCRIBE_SETTINGS, parseDescriptors, type DescribeSettings } from './describe.js';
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
    const factory = await compiler.compile(request.name ?? 'dsp', request.code, { double: !request.single, importDirs });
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
    const nvoices = request.nvoices ?? 0;
    if (nvoices > 0) {
        const voices = Array.from({ length: nvoices }, () => Probe.instantiate(factory, sr));
        const poly = new PolyProbe(voices, null, 0.00003162, []);
        for (const [q, v] of Object.entries(request.set ?? {})) poly.setAll(q, v);
        inputs = poly.inputs;
        outputs = poly.outputs;
        stats = poly.render({ frames, block: request.block ?? 64, input, skip, schedule, limit: null, time: false }, onFrame);
        activeVoices = poly.activeVoiceCount();
    } else {
        if (schedule.needsPoly()) throw new Error('notes and chords require nvoices > 0');
        const probe = Probe.instantiate(factory, sr);
        for (const [q, v] of Object.entries(request.set ?? {})) probe.set(q, v);
        inputs = probe.inputs;
        outputs = probe.outputs;
        stats = probe.render(renderSpec({ frames, block: request.block ?? 64, input, skip, schedule }), onFrame);
        bargraphs = Object.fromEntries(probe.bargraphs());
    }
    const samples = Array.from({ length: outputs }, (_, ch) => Float64Array.from(window[ch] ?? []));
    const described: Record<string, number> = {};
    if (descriptors.length) {
        checkDescriptors(descriptors, settings, outputs, Math.max(frames - skip, 0), sr);
        const values = describe(samples, sr, descriptors, settings);
        descriptors.forEach((d, i) => (described[descriptorName(d)] = values[i]));
    }
    const result: MeasureResult = { inputs, outputs, stats, bargraphs, describe: described };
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
