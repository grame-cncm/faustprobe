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

import { FaustMonoWebAudioDsp, FaustOfflineProcessor, FaustPolyWebAudioDsp, FaustWasmInstantiator } from '@grame/faustwasm/dist/esm/index.js';
import type { FaustCompiler, FaustMonoDspInstance, FaustTimedEvent, LooseFaustDspFactory } from '@grame/faustwasm/dist/esm/index.js';

import { ControlMap, type Control, type FaustUIItemLike } from './params.js';
import { StatsAccumulator, inputSample, type InputMode, type RenderStats } from './render.js';
import { Schedule } from './schedule.js';
import { BlockTimer } from './timing.js';
import type { Samples } from './compare.js';
import { soundfileFixtures, soundfileItems } from './soundfile.js';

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

/** About how many frames a mono render hands faustwasm at once (whole blocks). */
const CHUNK_FRAMES = 65536;

/**
 * One instance of a compiled program, rendered by faustwasm's
 * `FaustOfflineProcessor`: `render(inputs, length, { events, onBlock })`,
 * buffers in the program's width, control writes as timed events.
 *
 * The block is fixed when the probe is made: faustwasm lays the buffers out
 * for it. A write cuts the block it falls in into slices, so it lands on its
 * exact frame without moving the grid of blocks.
 */
export class Probe {
    readonly controls: ControlMap;
    readonly inputs: number;
    readonly outputs: number;
    readonly double: boolean;
    private readonly api: any;
    private readonly processor: FaustOfflineProcessor;

    private constructor(
        readonly factory: Factory,
        private rate: number,
        readonly block: number,
        instance: FaustMonoDspInstance
    ) {
        this.api = instance.api;
        const json = JSON.parse(instance.json);
        this.double = factory.double;
        const sampleSize = this.double ? 8 : 4;
        this.inputs = json.inputs;
        this.outputs = json.outputs;
        const soundfiles = soundfileFixtures(soundfileItems(json.ui), this.double);
        // `init` at `sampleRate` is the constructor's, and soundfiles are loaded there
        const dsp = new FaustMonoWebAudioDsp(instance, rate, sampleSize, block, soundfiles);
        this.processor = new FaustOfflineProcessor(dsp, block);
        this.controls = ControlMap.fromUI(json.ui as FaustUIItemLike[], this.double);
    }

    /** A new instance of a compiled program, initialised at `sampleRate`, rendering blocks of `block` frames. */
    static instantiate(factory: Factory, sampleRate: number, block = 64): Probe {
        if (!Number.isInteger(block) || block < 1) throw new Error(`the block must be a whole number of frames, at least 1, not ${block}`);
        const instance = FaustWasmInstantiator.createSyncMonoDSPInstance(looseFactory(factory, {}));
        return new Probe(factory, sampleRate, block, instance);
    }

    /** The rate the instance was last initialised at. */
    get sampleRate(): number {
        return this.rate;
    }

    /**
     * Clears the state, puts every control back to its initial value and every
     * `rwtable` back to its initial content: `instanceClear` alone leaves the
     * tables as the last render wrote them, a program fills them in
     * `instanceConstants`.
     */
    reset(): void {
        this.api.instanceInit(0, this.rate);
    }

    /**
     * Initialises the instance again at `sampleRate`, as a host does when its
     * rate changes: the program's `init`, which sets the constants of the
     * rate, puts the controls back to their initial values and clears the state.
     */
    init(sampleRate: number): void {
        this.api.init(0, sampleRate);
        this.rate = sampleRate;
    }

    /** Writes a control by path or unique fragment, clamped to its range (NaN writes the initial value). */
    set(query: string, value: number): void {
        const write = this.controls.checkWrite(query, value);
        this.api.setParamValue(0, write.control.index, write.applied);
    }

    /** Writes a control by exact path, unclamped. */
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
     * Renders, calling `onFrame(frame, samples)` for each frame from `skip` on
     * (after the block it belongs to was computed: a bargraph read there has
     * its value at the end of that block). Scheduled control writes land on
     * their exact frame: faustwasm cuts the block there. Writes at or past the
     * end of the render are not applied.
     */
    render(spec: RenderSpec, onFrame?: (frame: number, samples: Float64Array) => void): RenderStats {
        if (Math.max(spec.block, 1) !== this.block) throw new Error(`this probe renders blocks of ${this.block} frames, not ${spec.block}`);
        const acc = new StatsAccumulator(this.outputs, spec.skip, spec.limit ?? null, this.double);
        const timer = spec.time ? new BlockTimer(this.sampleRate) : null;
        const frame = new Float64Array(this.outputs);
        const events: FaustTimedEvent[] = [];
        for (const [at, event] of spec.schedule.all()) {
            if (at >= spec.frames || event.kind !== 'set') continue;
            events.push({
                frame: at,
                apply: () => {
                    try {
                        this.set(event.path, event.value);
                    } catch {
                        // checked before the render
                    }
                },
            });
        }
        if (spec.driveButtons) {
            // `--protocol impulse-test`: buttons up for the first block, down after
            const buttons = this.controls.list().filter((c) => c.kind === 'button');
            const drive = (value: number) => () => {
                for (const c of buttons) this.api.setParamValue(0, c.index, value);
            };
            events.push({ frame: 0, apply: drive(1) });
            if (this.block < spec.frames) events.push({ frame: this.block, apply: drive(0) });
        }
        events.sort((x, y) => x.frame - y.frame);
        // `render` keeps the whole of its inputs and outputs: a long render
        // goes by chunks of whole blocks, which continue one another (the
        // state stays in the instance), so that only a chunk is in memory
        const chunk = this.block * Math.max(1, Math.floor(CHUNK_FRAMES / this.block));
        let next = 0;
        timer?.start();
        for (let start = 0; start < spec.frames; start += chunk) {
            const length = Math.min(chunk, spec.frames - start);
            const due: FaustTimedEvent[] = [];
            while (next < events.length && events[next].frame < start + length) {
                const event = events[next++];
                due.push({ frame: event.frame - start, apply: event.apply });
            }
            // in the program's width: a single-precision program gets its input rounded, as before
            const inputs = Array.from({ length: this.inputs }, (_, ch) => {
                const samples = this.double ? new Float64Array(length) : new Float32Array(length);
                for (let j = 0; j < length; j++) samples[j] = inputSample(spec.input, ch, start + j, this.sampleRate);
                return samples;
            });
            this.processor.render(inputs, length, {
                events: due,
                onBlock: ({ start: at, frames, outputs }) => {
                    const first = start + at;
                    timer?.record(first, frames);
                    for (let j = 0; j < frames; j++) {
                        for (let ch = 0; ch < this.outputs; ch++) frame[ch] = outputs[ch][j];
                        acc.push(first + j, frame);
                        if (onFrame && first + j >= spec.skip) onFrame(first + j, frame);
                    }
                    timer?.start();
                },
            });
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
        const soundfiles = soundfileFixtures([...soundfileItems(voiceJson.ui), ...(effectJson ? soundfileItems(effectJson.ui) : [])], voice.double);
        const instance = FaustWasmInstantiator.createSyncPolyDSPInstance(
            looseFactory(voice, soundfiles),
            mixer,
            nvoices,
            effect ? looseFactory(effect, soundfiles) : undefined
        );
        this.dsp = new FaustPolyWebAudioDsp(instance, sampleRate, this.double ? 8 : 4, block, soundfiles, stopLevel);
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

    /**
     * Clears every voice and the effect, puts the controls back to their
     * initial values and the `rwtable`s to their initial content (see
     * `Probe.reset`); every voice is free again.
     */
    reset(): void {
        this.dsp.allNotesOff(true);
        this.dsp.instanceInit();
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
        this.dsp.keyOn(0, pitch, velocity);
    }

    keyOff(pitch: number): void {
        this.dsp.keyOff(0, pitch, 0);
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
                for (let j = 0; j < n; j++) buffer[j] = inputSample(spec.input, ch, start + j, this.sampleRate);
            }
            timer?.start();
            // the last block renders the frames left (`count`, faustwasm 0.24.1)
            this.dsp.compute(this.inBuffers as Float32Array[], this.outBuffers as Float32Array[], due.length ? due : undefined, n);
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

/** A compiled factory as faustwasm's instantiator takes it, with its soundfile data. */
function looseFactory(f: Factory, soundfiles: LooseFaustDspFactory['soundfiles']): LooseFaustDspFactory {
    return { module: f.module, json: f.json, code: f.code, shaKey: f.shaKey, poly: f.poly, soundfiles };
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
