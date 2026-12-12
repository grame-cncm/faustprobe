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

import { FaustPolyWebAudioDsp, FaustWasmInstantiator } from '@grame/faustwasm/dist/esm/index.js';
import type { FaustCompiler, FaustTimedEvent } from '@grame/faustwasm/dist/esm/index.js';

import { ControlMap, type Control, type FaustUIItemLike } from './params.js';
import { StatsAccumulator, inputSample, type InputMode, type RenderStats } from './render.js';
import { Schedule, nextBlock } from './schedule.js';
import { BlockTimer } from './timing.js';
import type { Samples } from './compare.js';
import { installSoundfiles, soundfileFixtures, soundfileItems } from './soundfile.js';

/** A compiled program: the wasm module and its JSON description. */
export interface Factory {
    /** The name the source was compiled under (its controls' root group). */
    name: string;
    module: WebAssembly.Module;
    json: string;
    double: boolean;
    /** Compiled for a `PolyProbe` (`CompileOptions.poly`). */
    poly: boolean;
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
    /**
     * For the voices or the effect of a `PolyProbe`: compiled for a memory
     * the voices, the mixer and the effect share (faustwasm's poly factory).
     */
    poly?: boolean;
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
        const create = options.poly ? this.compiler.createPolyDSPFactory : this.compiler.createMonoDSPFactory;
        const factory = await quietly(() => create.call(this.compiler, name, code, argv.join(' ')));
        if (!factory) throw new Error(this.compiler.getErrorMessage() || `cannot compile ${name}`);
        return {
            name,
            module: factory.module,
            json: factory.json,
            double,
            poly: options.poly ?? false,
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

/** `poly-dsp.h`'s `VOICE_STOP_LEVEL`: -90 dB. */
export const DEFAULT_VOICE_STOP_LEVEL = 0.00003162;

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
 * A polyphonic instrument rendered by faustwasm's `FaustPolyWebAudioDsp`:
 * the voice allocation of `poly-dsp.h` (free voices first, then the oldest
 * releasing voice, then the oldest playing one, by a global allocation
 * date), stolen voices crossfaded over a whole block, a released voice freed
 * once its RMS over a block falls under the stop level, and an optional
 * effect run on the voices' mix.
 *
 * The render keeps a grid of blocks of the size given at creation; a note or
 * a control write cuts its block into slices (faustwasm's timed events), so
 * it lands on its exact frame without moving the grid. The last block is
 * computed whole and cut.
 */
export class PolyProbe {
    readonly inputs: number;
    readonly busOutputs: number;
    readonly outputs: number;
    readonly double: boolean;
    readonly hasEffect: boolean;
    private readonly voiceMap: ControlMap;
    private readonly effectMap: ControlMap | null;
    private readonly dsp: FaustPolyWebAudioDsp;
    private readonly inBuffers: (Float32Array | Float64Array)[];
    private readonly outBuffers: (Float32Array | Float64Array)[];

    private constructor(
        readonly nvoices: number,
        readonly sampleRate: number,
        readonly block: number,
        readonly stopLevel: number,
        readonly warnings: string[],
        voice: Factory,
        effect: Factory | null,
        mixer: WebAssembly.Module
    ) {
        const voiceJson = JSON.parse(voice.json);
        const effectJson = effect ? JSON.parse(effect.json) : null;
        this.double = voice.double;
        this.inputs = voiceJson.inputs;
        this.busOutputs = voiceJson.outputs;
        this.outputs = effectJson ? effectJson.outputs : this.busOutputs;
        this.hasEffect = effect !== null;
        this.voiceMap = ControlMap.fromUI(voiceJson.ui as FaustUIItemLike[], this.double);
        this.effectMap = effectJson ? ControlMap.fromUI(effectJson.ui as FaustUIItemLike[], this.double) : null;
        const soundfiles = soundfileFixtures([...soundfileItems(voiceJson.ui), ...(effectJson ? soundfileItems(effectJson.ui) : [])]);
        const loose = (f: Factory) => ({ module: f.module, json: f.json, code: f.code, shaKey: f.shaKey, soundfiles }) as any;
        this.dsp = hushed(() => {
            const instance = FaustWasmInstantiator.createSyncPolyDSPInstance(loose(voice), mixer, nvoices, effect ? loose(effect) : undefined);
            return new FaustPolyWebAudioDsp(instance, sampleRate, this.double ? 8 : 4, block, soundfiles, stopLevel);
        });
        this.dsp.start();
        const Typed = this.double ? Float64Array : Float32Array;
        this.inBuffers = Array.from({ length: this.inputs }, () => new Typed(block));
        this.outBuffers = Array.from({ length: this.outputs }, () => new Typed(block));
    }

    /**
     * `nvoices` voices of `voice`, and `effect` on their mix, rendered in
     * blocks of `block` frames. The stop level must be in ]0, 0.01], as
     * `poly-dsp.h` and faustwasm accept it.
     */
    static create(
        compiler: ProbeCompiler,
        voice: Factory,
        nvoices: number,
        options: { effect?: Factory | null; sampleRate: number; block: number; stopLevel?: number; warnings?: string[] }
    ): PolyProbe {
        if (!(nvoices >= 1)) throw new Error('nvoices must be at least 1');
        for (const f of [voice, options.effect]) {
            if (f && !f.poly) {
                throw new Error('the voices and the effect of a PolyProbe are compiled with `{ poly: true }`');
            }
        }
        const block = Math.max(Math.floor(options.block), 1);
        const stopLevel = options.stopLevel ?? DEFAULT_VOICE_STOP_LEVEL;
        if (!(stopLevel > 0 && stopLevel <= 0.01)) {
            throw new Error(`the voice stop level must be in ]0, 0.01] (up to -40 dB), not ${stopLevel}`);
        }
        const effect = options.effect ?? null;
        if (effect && effect.double !== voice.double) throw new Error('the effect and the voices must be compiled in the same precision');
        const { mixerModule } = compiler.compiler.getSyncInternalMixerModule(voice.double);
        return new PolyProbe(nvoices, options.sampleRate, block, stopLevel, options.warnings ?? [], voice, effect, mixerModule);
    }

    voiceControls(): ControlMap {
        return this.voiceMap;
    }

    activeVoiceCount(): number {
        return this.dsp.getNumActiveVoices();
    }

    /** Clears every voice and the effect, puts the controls back to their initial values; every voice is free again. */
    reset(): void {
        hushed(() => this.dsp.allNotesOff(true));
        this.dsp.instanceClear();
        this.dsp.instanceResetUserInterface();
    }

    /** Where `query` lands (every voice, the effect, or both), and the value each write applies. */
    checkWrite(query: string, value: number): { target: PolyTarget; write: import('./params.js').Write }[] {
        const maps: [PolyTarget, ControlMap | null][] = [
            ['voices', this.voiceMap],
            ['effect', this.effectMap],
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
        for (const { write } of this.checkWrite(query, value)) this.dsp.setParamValue(write.control.path, write.applied);
    }

    keyOn(pitch: number, velocity: number): void {
        hushed(() => this.dsp.keyOn(0, pitch, velocity));
    }

    keyOff(pitch: number): void {
        hushed(() => this.dsp.keyOff(0, pitch, 0));
    }

    /** Renders the instrument; notes and control writes land on their exact frame. */
    render(spec: PolyRenderSpec, onFrame?: (frame: number, samples: Float64Array) => void): RenderStats {
        if (Math.max(spec.block, 1) !== this.block) throw new Error(`this instrument renders blocks of ${this.block} frames, not ${spec.block}`);
        const acc = new StatsAccumulator(this.outputs, spec.skip, spec.limit ?? null, this.double);
        const timer = spec.time ? new BlockTimer(this.sampleRate) : null;
        const frame = new Float64Array(this.outputs);
        const events = spec.schedule.all().filter(([at]) => at < spec.frames);
        let next = 0;
        for (let start = 0; start < spec.frames; start += this.block) {
            const n = Math.min(this.block, spec.frames - start);
            const due: FaustTimedEvent[] = [];
            while (next < events.length && events[next][0] < start + this.block) {
                const [at, event] = events[next++];
                const apply =
                    event.kind === 'note-on'
                        ? () => this.keyOn(event.pitch, event.velocity)
                        : event.kind === 'note-off'
                          ? () => this.keyOff(event.pitch)
                          : () => this.setAll(event.path, event.value);
                due.push({ frame: at - start, apply });
            }
            for (let ch = 0; ch < this.inputs; ch++) {
                const buffer = this.inBuffers[ch];
                for (let j = 0; j < this.block; j++) buffer[j] = inputSample(spec.input, ch, start + j, this.sampleRate);
            }
            timer?.start();
            this.dsp.compute(this.inBuffers as Float32Array[], this.outBuffers as Float32Array[], due.length ? due : undefined);
            timer?.record(start, n);
            for (let j = 0; j < n; j++) {
                for (let ch = 0; ch < this.outputs; ch++) frame[ch] = this.outBuffers[ch][j];
                acc.push(start + j, frame);
                if (onFrame && start + j >= spec.skip) onFrame(start + j, frame);
            }
        }
        const stats = acc.finish();
        stats.timing = timer ? timer.finish() : null;
        return stats;
    }
}

/** Runs `work` without the progress lines faustwasm prints on `console.log` (stolen voices, soundfiles). */
function hushed<T>(work: () => T): T {
    const log = console.log;
    console.log = () => {};
    try {
        return work();
    } finally {
        console.log = log;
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
