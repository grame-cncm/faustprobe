/**
 * The engine: a Faust program compiled by libfaust (faustwasm) to WebAssembly
 * and run offline, block by block, from outside faustwasm's Web Audio
 * classes.
 *
 * faustwasm's `FaustOfflineProcessor` renders through `Float32Array`
 * buffers and offers neither exact-frame control changes nor bargraph reads
 * between blocks. The probe therefore drives the compiled module itself: it
 * instantiates it with `FaustWasmInstantiator`, lays its own audio buffers
 * out in the module's memory after the DSP structure (as faustwasm's
 * `FaustMonoWebAudioDsp` does), in the program's width (`-double` gives
 * `double` buffers), writes control zones with `setParamValue`, reads
 * bargraph zones with `getParamValue`, and calls `compute` with block sizes
 * of its choosing.
 */

import { FaustWasmInstantiator } from '@grame/faustwasm/dist/esm/index.js';
import type { FaustCompiler } from '@grame/faustwasm/dist/esm/index.js';

import { ControlMap, type Control, type FaustUIItemLike } from './params.js';
import { StatsAccumulator, inputSample, type InputMode, type RenderStats } from './render.js';
import { Schedule, nextBlock } from './schedule.js';
import { BlockTimer } from './timing.js';
import type { Samples } from './compare.js';
import * as poly from './poly.js';
import { installSoundfiles, soundfileItems } from './soundfile.js';

/** A compiled program: the wasm module and its JSON description. */
export interface Factory {
    /** The name the source was compiled under (its controls' root group). */
    name: string;
    module: WebAssembly.Module;
    json: string;
    double: boolean;
    /** faustwasm's key of the compilation (a hash of name, source and options). */
    shaKey: string;
    /** The WebAssembly bytes. */
    code: Uint8Array;
    /** Time the compilation took, seconds. */
    compileSeconds: number;
}

/** How a source is compiled. */
export interface CompileOptions {
    /** `-double` (the default here: measure in double). */
    double?: boolean;
    /** Import directories, as paths of libfaust's virtual file system. */
    importDirs?: string[];
    /** Further compiler options, e.g. `['-ftz', '2']`. */
    args?: string[];
}

/** Lines emscripten prints when libfaust throws: noise beside the error itself. */
const NOISE = /^Aborted\(|exception catching is not enabled/;

async function quietly<T>(work: () => Promise<T>): Promise<T> {
    const saved = { error: console.error, warn: console.warn, log: console.log };
    const filter =
        (out: (...a: unknown[]) => void) =>
        (...a: unknown[]) => {
            if (typeof a[0] === 'string' && NOISE.test(a[0])) return;
            out(...a);
        };
    console.error = filter(saved.error);
    console.warn = filter(saved.warn);
    console.log = filter(saved.log);
    try {
        return await work();
    } finally {
        console.error = saved.error;
        console.warn = saved.warn;
        console.log = saved.log;
    }
}

const now = () => (typeof performance !== 'undefined' ? performance.now() / 1000 : Date.now() / 1000);

/**
 * libfaust behind the probe: compiles sources and holds the virtual file
 * system they import from.
 */
export class ProbeCompiler {
    constructor(readonly compiler: FaustCompiler) {}

    /** libfaust's version. */
    version(): string {
        return this.compiler.version();
    }

    /** The emscripten file system of libfaust (`/usr/share/faust` holds the standard libraries). */
    fs(): any {
        return this.compiler.fs();
    }

    /** Writes files (name to text) into a directory of the virtual file system, created if needed. */
    writeFiles(dir: string, files: Record<string, string | Uint8Array>): void {
        const fs = this.fs();
        fs.mkdirTree(dir);
        for (const [name, content] of Object.entries(files)) {
            const path = `${dir}/${name}`;
            const parent = path.slice(0, path.lastIndexOf('/'));
            if (parent) fs.mkdirTree(parent);
            fs.writeFile(path, content);
        }
    }

    /**
     * Compiles a source. A compile error throws an Error whose message is
     * libfaust's text.
     */
    async compile(name: string, code: string, options: CompileOptions = {}): Promise<Factory> {
        const double = options.double ?? true;
        const argv: string[] = [];
        for (const dir of options.importDirs ?? []) argv.push('-I', dir);
        argv.push(...(options.args ?? []));
        if (double) argv.push('-double');
        const started = now();
        const factory = await quietly(() => this.compiler.createMonoDSPFactory(name, code, argv.join(' ')));
        if (!factory) throw new Error(this.compiler.getErrorMessage() || `cannot compile ${name}`);
        return {
            name,
            module: factory.module,
            json: factory.json,
            double,
            shaKey: factory.shaKey,
            code: factory.code,
            compileSeconds: now() - started,
        };
    }
}

/** What a render does. */
export interface RenderSpec {
    frames: number;
    block: number;
    input: InputMode;
    /** Frames excluded from the statistics and from the callback. */
    skip: number;
    schedule: Schedule;
    /** `--protocol impulse-test`: buttons at 1 during the first block, 0 after. */
    driveButtons?: boolean;
    /** `--fail-above`. */
    limit?: number | null;
    /** Time the `compute` calls. */
    time?: boolean;
}

export function renderSpec(partial: Partial<RenderSpec> & { frames: number }): RenderSpec {
    return {
        block: 64,
        input: { kind: 'impulse' },
        skip: 0,
        schedule: new Schedule(),
        driveButtons: false,
        limit: null,
        time: false,
        ...partial,
    };
}

/** One instance of a compiled program, with its buffers in the module's memory. */
export class Probe {
    readonly controls: ControlMap;
    readonly inputs: number;
    readonly outputs: number;
    readonly double: boolean;
    private readonly api: any;
    private readonly memory: WebAssembly.Memory;
    private readonly sampleSize: number;
    private base: number;
    private capacity = 0;
    private insPtr = 0;
    private outsPtr = 0;
    private inBuffers: (Float32Array | Float64Array)[] = [];
    private outBuffers: (Float32Array | Float64Array)[] = [];

    private constructor(
        readonly factory: Factory,
        readonly sampleRate: number,
        instance: { memory: WebAssembly.Memory; api: any; json: string }
    ) {
        this.api = instance.api;
        this.memory = instance.memory;
        const json = JSON.parse(instance.json);
        this.double = factory.double;
        this.sampleSize = this.double ? 8 : 4;
        this.inputs = json.inputs;
        this.outputs = json.outputs;
        this.base = Math.ceil(json.size / 16) * 16;
        const soundfiles = soundfileItems(json.ui);
        if (soundfiles.length) this.base = Math.ceil(installSoundfiles(this.memory, 0, soundfiles, this.sampleSize, this.base) / 16) * 16;
        this.api.init(0, sampleRate);
        this.controls = ControlMap.fromUI(json.ui as FaustUIItemLike[], this.double);
        this.ensureCapacity(64);
    }

    /** A new instance of a compiled program, initialised at `sampleRate`. */
    static instantiate(factory: Factory, sampleRate: number): Probe {
        const instance = FaustWasmInstantiator.createSyncMonoDSPInstance({
            module: factory.module,
            json: factory.json,
            soundfiles: {},
        } as any);
        return new Probe(factory, sampleRate, instance as any);
    }

    /** Lays the audio buffers out for blocks of up to `frames` frames, growing the memory if needed. */
    private ensureCapacity(frames: number): void {
        if (frames <= this.capacity) return;
        const size = this.sampleSize;
        const insPtr = this.base;
        const outsPtr = insPtr + 4 * this.inputs;
        const data = Math.ceil((outsPtr + 4 * this.outputs) / 16) * 16;
        const end = data + (this.inputs + this.outputs) * frames * size;
        const have = this.memory.buffer.byteLength;
        if (end > have) this.memory.grow(Math.ceil((end - have) / 65536));
        const heap = this.memory.buffer;
        const i32 = new Int32Array(heap);
        const Typed = size === 8 ? Float64Array : Float32Array;
        this.inBuffers = [];
        this.outBuffers = [];
        for (let ch = 0; ch < this.inputs; ch++) {
            const at = data + ch * frames * size;
            i32[(insPtr >> 2) + ch] = at;
            this.inBuffers.push(new Typed(heap, at, frames));
        }
        for (let ch = 0; ch < this.outputs; ch++) {
            const at = data + (this.inputs + ch) * frames * size;
            i32[(outsPtr >> 2) + ch] = at;
            this.outBuffers.push(new Typed(heap, at, frames));
        }
        this.insPtr = insPtr;
        this.outsPtr = outsPtr;
        this.capacity = frames;
    }

    /** Clears the state and puts every control back to its initial value. */
    reset(): void {
        this.api.instanceResetUserInterface(0);
        this.api.instanceClear(0);
    }

    /** Writes a control by path or unique fragment, clamped to its range (NaN writes the initial value). */
    set(query: string, value: number): void {
        const write = this.controls.checkWrite(query, value);
        this.api.setParamValue(0, write.control.index, write.applied);
    }

    /** Writes a control by exact path, unclamped (what `poly-dsp.h`'s voices do). */
    setExact(path: string, value: number): void {
        const control = this.controls.get(path);
        if (!control) throw new Error(`no control at \`${path}\``);
        this.api.setParamValue(0, control.index, value);
    }

    /** The current value of a control's zone. */
    value(control: Control): number {
        return this.api.getParamValue(0, control.index);
    }

    /** Every bargraph's current value, ordered by path. */
    bargraphs(): [string, number][] {
        return this.controls.bargraphs().map((c) => [c.path, this.value(c)]);
    }

    /** Every writable control's current value. */
    controlValues(): [Control, number][] {
        return this.controls
            .list()
            .filter((c) => c.kind !== 'bargraph')
            .map((c) => [c, this.value(c)]);
    }

    /**
     * Computes `frames` frames from `inputs` (one array per input, at least
     * `frames` long) and returns the outputs as doubles.
     */
    computeRaw(inputs: ArrayLike<number>[], frames: number): Float64Array[] {
        this.ensureCapacity(frames);
        for (let ch = 0; ch < this.inputs; ch++) {
            const buffer = this.inBuffers[ch];
            const source = inputs[ch];
            for (let j = 0; j < frames; j++) buffer[j] = source[j];
        }
        this.api.compute(0, frames, this.insPtr, this.outsPtr);
        return this.outBuffers.map((b) => Float64Array.from(b.subarray(0, frames)));
    }

    /**
     * Renders, calling `onFrame(frame, samples)` for each frame from `skip` on
     * (after the block it belongs to was computed: a bargraph read there has
     * its value at the end of that block). Scheduled control writes land on
     * their exact frame: the block is cut there.
     */
    render(spec: RenderSpec, onFrame?: (frame: number, samples: Float64Array) => void): RenderStats {
        const block = Math.max(spec.block, 1);
        this.ensureCapacity(block);
        const acc = new StatsAccumulator(this.outputs, spec.skip, spec.limit ?? null, this.double);
        const timer = spec.time ? new BlockTimer(this.sampleRate) : null;
        const frame = new Float64Array(this.outputs);
        const buttons = spec.driveButtons ? this.controls.list().filter((c) => c.kind === 'button') : [];
        let written = 0;
        let cycle = 0;
        while (written < spec.frames) {
            for (const event of spec.schedule.at(written)) {
                if (event.kind === 'set') {
                    try {
                        this.set(event.path, event.value);
                    } catch {
                        // checked before the render
                    }
                }
            }
            const n = nextBlock(spec.schedule, block, spec.frames, written);
            for (const c of buttons) this.api.setParamValue(0, c.index, cycle === 0 ? 1 : 0);
            for (let ch = 0; ch < this.inputs; ch++) {
                const buffer = this.inBuffers[ch];
                for (let j = 0; j < n; j++) buffer[j] = inputSample(spec.input, ch, written + j, this.sampleRate);
            }
            timer?.start();
            this.api.compute(0, n, this.insPtr, this.outsPtr);
            timer?.record(written, n);
            for (let j = 0; j < n; j++) {
                for (let ch = 0; ch < this.outputs; ch++) frame[ch] = this.outBuffers[ch][j];
                acc.push(written + j, frame);
                if (onFrame && written + j >= spec.skip) onFrame(written + j, frame);
            }
            written += n;
            cycle++;
        }
        const stats = acc.finish();
        stats.timing = timer ? timer.finish() : null;
        return stats;
    }

    /** Renders and keeps the window's samples. */
    collect(spec: RenderSpec): [RenderStats, Samples] {
        const channels: number[][] = Array.from({ length: this.outputs }, () => []);
        const stats = this.render(spec, (_, samples) => {
            for (let ch = 0; ch < samples.length; ch++) channels[ch].push(samples[ch]);
        });
        return [stats, { start: spec.skip, channels: channels.map((c) => Float64Array.from(c)) }];
    }
}

/** Where a broadcast write of a polyphonic instrument lands. */
export type PolyTarget = 'voices' | 'effect';

export function placeOf(target: PolyTarget): string {
    return target === 'voices' ? 'on every voice' : 'on the effect';
}

/** What `--nvoices` renders: what a polyphonic render does. */
export interface PolyRenderSpec {
    frames: number;
    block: number;
    input: InputMode;
    skip: number;
    schedule: Schedule;
    limit?: number | null;
    time?: boolean;
}

/**
 * A polyphonic instrument: N instances of one voice, the allocation,
 * stealing, legato and reclamation of `poly-dsp.h`, and an optional effect
 * run on the voices' mix. A port of faust-rs's `PolyProbe`.
 */
export class PolyProbe {
    readonly voices: { probe: Probe; paths: poly.VoiceControlPaths }[];
    private state: poly.PolyState;
    readonly inputs: number;
    readonly busOutputs: number;
    readonly outputs: number;
    readonly sampleRate: number;

    constructor(
        voices: Probe[],
        readonly effect: Probe | null,
        readonly stopLevel: number = poly.DEFAULT_VOICE_STOP_LEVEL,
        readonly warnings: string[] = []
    ) {
        if (voices.length === 0) throw new Error('nvoices must be at least 1');
        this.voices = voices.map((probe) => ({
            probe,
            paths: poly.extractPaths(probe.controls.list().map((c) => c.path)),
        }));
        this.state = new poly.PolyState(voices.length);
        this.inputs = voices[0].inputs;
        this.busOutputs = voices[0].outputs;
        this.outputs = effect ? effect.outputs : this.busOutputs;
        this.sampleRate = voices[0].sampleRate;
    }

    get double(): boolean {
        return this.voices[0].probe.double;
    }

    voiceControls(): ControlMap {
        return this.voices[0].probe.controls;
    }

    activeVoiceCount(): number {
        return this.state.activeCount();
    }

    voiceStates(): readonly poly.VoiceState[] {
        return this.state.voices;
    }

    /** Clears every voice and the effect; every voice is free again. */
    reset(): void {
        for (const v of this.voices) v.probe.reset();
        this.effect?.reset();
        this.state = new poly.PolyState(this.voices.length);
    }

    /** Where `query` lands (every voice, the effect, or both), and the value each write applies. */
    checkWrite(query: string, value: number): { target: PolyTarget; write: import('./params.js').Write }[] {
        const maps: [PolyTarget, ControlMap | null][] = [
            ['voices', this.voices[0].probe.controls],
            ['effect', this.effect ? this.effect.controls : null],
        ];
        const writes: { target: PolyTarget; write: import('./params.js').Write }[] = [];
        for (const [target, controls] of maps) {
            if (!controls || controls.resolve(query).kind === 'not-found') continue;
            try {
                writes.push({ target, write: controls.checkWrite(query, value) });
            } catch (e) {
                throw new Error(`${(e as Error).message} (${placeOf(target)})`);
            }
        }
        if (writes.length === 0) throw new Error(`no control matching \`${query}\` on any voice or the effect`);
        return writes;
    }

    /** Writes a control on every voice and on the effect, where it resolves. */
    setAll(query: string, value: number): void {
        for (const { target, write } of this.checkWrite(query, value)) {
            if (target === 'voices') for (const v of this.voices) v.probe.setExact(write.control.path, write.applied);
            else this.effect?.setExact(write.control.path, write.applied);
        }
    }

    keyOn(pitch: number, velocity: number): number {
        const [voice, write] = this.state.keyOn(pitch, velocity, this.voices[0].paths.keyFun, this.voices[0].paths.velFun);
        if (write) applyWrite(this.voices[voice], write);
        return voice;
    }

    keyOff(pitch: number, hard = false): number | null {
        const r = this.state.keyOff(pitch, hard);
        if (!r) return null;
        applyWrite(this.voices[r[0]], r[1]);
        return r[0];
    }

    /** Renders the instrument; notes and control writes land on their exact frame. */
    render(spec: PolyRenderSpec, onFrame?: (frame: number, samples: Float64Array) => void): RenderStats {
        const acc = new StatsAccumulator(this.outputs, spec.skip, spec.limit ?? null, this.double);
        const block = Math.max(spec.block, 1);
        const timer = spec.time ? new BlockTimer(this.sampleRate) : null;
        const frame = new Float64Array(this.outputs);
        let written = 0;
        while (written < spec.frames) {
            for (const event of spec.schedule.at(written)) {
                if (event.kind === 'note-on') this.keyOn(event.pitch, event.velocity);
                else if (event.kind === 'note-off') this.keyOff(event.pitch, false);
                else this.setAll(event.path, event.value);
            }
            const n = nextBlock(spec.schedule, block, spec.frames, written);
            const inputs = Array.from({ length: this.inputs }, (_, ch) => {
                const a = new Float64Array(n);
                for (let j = 0; j < n; j++) a[j] = inputSample(spec.input, ch, written + j, this.sampleRate);
                return a;
            });
            timer?.start();
            const out = this.computeWithInputs(inputs, n);
            timer?.record(written, n);
            for (let j = 0; j < n; j++) {
                for (let ch = 0; ch < this.outputs; ch++) frame[ch] = out[ch][j];
                acc.push(written + j, frame);
                if (onFrame && written + j >= spec.skip) onFrame(written + j, frame);
            }
            written += n;
        }
        const stats = acc.finish();
        stats.timing = timer ? timer.finish() : null;
        return stats;
    }

    /** One block: the playing voices, their mix, the effect. */
    computeWithInputs(inputs: Float64Array[], frames: number): Float64Array[] {
        const mixed = Array.from({ length: this.busOutputs }, () => new Float64Array(frames));
        for (let i = 0; i < this.voices.length; i++) {
            const cur = this.state.voices[i].curNote;
            if (cur === poly.FREE_VOICE) continue;
            const out = cur === poly.LEGATO_VOICE ? this.computeLegato(i, frames, inputs) : this.voices[i].probe.computeRaw(inputs, frames);
            const level = poly.mixCheckVoice(out, mixed);
            this.state.recordLevel(i, level, this.stopLevel);
        }
        return this.effect ? this.effect.computeRaw(mixed, frames) : mixed;
    }

    private computeLegato(voice: number, frames: number, inputs: Float64Array[]): Float64Array[] {
        const v = this.voices[voice];
        for (const path of v.paths.gate) v.probe.setExact(path, 0);
        const half = Math.floor(frames / 2);
        const rest = frames - half;
        const first = v.probe.computeRaw(
            inputs.map((c) => c.subarray(0, half)),
            half
        );
        applyWrite(v, this.state.applyLegato(voice, v.paths.keyFun, v.paths.velFun));
        const second = v.probe.computeRaw(
            inputs.map((c) => c.subarray(half, half + rest)),
            rest
        );
        const joined = first.map((c, ch) => {
            const all = new Float64Array(frames);
            all.set(c, 0);
            all.set(second[ch], half);
            return all;
        });
        poly.fadeOut(joined, half);
        return joined;
    }
}

function applyWrite(voice: { probe: Probe; paths: poly.VoiceControlPaths }, write: poly.VoiceWrite): void {
    if (write.kind === 'key-on') {
        for (const p of voice.paths.freq) voice.probe.setExact(p, write.freq);
        for (const p of voice.paths.gate) voice.probe.setExact(p, 1);
        for (const p of voice.paths.gain) voice.probe.setExact(p, write.gain);
    } else {
        for (const p of voice.paths.gate) voice.probe.setExact(p, 0);
    }
}

/**
 * The source that extracts a single-file instrument's `effect` the way
 * `poly-dsp.h` does: the source wrapped in an environment, its process
 * outputs adapted (split or merged) to the effect's inputs.
 */
export function adaptedEffectSource(source: string): string {
    return (
        'bus(n) = par(i,n,_); adapt(1,n,m) = bus(n) <: bus(m); adapt(0,n,m) = bus(n) :> bus(m);\n' +
        'adaptor(F,G) = adapt(outputs(F) <= inputs(G), outputs(F), inputs(G));\n' +
        `dsp_code = environment{ ${source} };\n` +
        'process = adaptor(dsp_code.process, dsp_code.effect) : dsp_code.effect;\n'
    );
}

/** The effect of a single-file instrument alone, without the adaptor. */
export function bareEffectSource(source: string): string {
    return `dsp_code = environment{ ${source} };\nprocess = dsp_code.effect;\n`;
}
