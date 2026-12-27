/**
 * The command line of `faustprobe`: the option names of faust-rs's probe,
 * single-dash Faust spellings included (`-pn`, `-double`, `-mcd`...), and
 * the options that cannot be ported to faustwasm, refused with the reason.
 */

import type { DescribeOutputs } from './measure.js';
import { parseRustF64 } from './render.js';

export type Format = 'csv' | 'ir' | 'json';

export interface Args {
    file: string | null;
    evals: string[];
    importDirs: string[];
    /** `--timeout SECONDS`: the limit of each compilation, 0 for none. */
    timeout: number;
    /** `--cache DIR`: where compiled programs are kept from one run to the next. */
    cache: string | null;
    sr: number;
    block: number;
    render: number;
    renderGiven: boolean;
    sets: string[];
    clamp: boolean;
    input: string;
    skip: number;
    every: number;
    listParams: boolean;
    bargraphs: boolean;
    quiet: boolean;
    precision: string | null;
    out: string | null;
    compare: string | null;
    reference: string | null;
    setA: string[];
    setB: string[];
    tolerance: number | null;
    relTolerance: number | null;
    /** `--tolerance-db DB`: the relative tolerance in decibels. */
    toleranceDb: number | null;
    compareOutputs: number[];
    checks: string[];
    failAbove: number | null;
    /** `--segment SECONDS`: the window measured in segments too. */
    segment: number | null;
    /** `--non-finite`: a non-finite render is an error (`fail`) or a result (`report`). */
    nonFinite: 'fail' | 'report';
    format: Format;
    sweeps: string[];
    points: string | null;
    /** `--random N[:SEED]`. */
    random: string | null;
    /** `--change-at FRAME`. */
    changeAt: number | null;
    reduce: string | null;
    f0: number | null;
    describe: string | null;
    describeHop: number | null;
    describeFft: number | null;
    describeSpl: number | null;
    /** `--describe-pitch HZ|PATH`: a frequency, or the control that asks for it. */
    describePitch: string | null;
    /** `--describe-every SECONDS`. */
    describeEvery: number | null;
    /** `--describe-outputs`. */
    describeOutputs: DescribeOutputs;
    /** `--describe-tolerance LIST` and `--describe-floor DB`, with `--compare` or `--ref`. */
    describeTolerance: string | null;
    describeFloor: number | null;
    lufsWeights: number[];
    ats: [string, string][];
    notes: string[];
    chords: string[];
    protocol: 'free' | 'impulse-test';
    nvoices: number;
    effect: string | null;
    voiceStopLevel: number;
    time: boolean;
    /** `--repeat N`: the passes `--time` renders. */
    repeat: number | null;
    freqresp: string | null;
    settle: number;
    linearityTolerance: number | null;
    svg: string | null;
    /** `--fold`, `--fold-complexity`, `--max-name-size` and the drawing flags, as libfaust options. */
    svgArgs: string[];
    processName: string;
    double: boolean;
    /** Compiler options passed to libfaust as they are (`-mcd 16`, `-ct 0`, ...). */
    compilerArgs: string[];
    help: boolean;
    version: boolean;
}

/** A usage error: exit status 2, as clap's. */
export class UsageError extends Error {}

function defaults(): Args {
    return {
        file: null,
        evals: [],
        importDirs: [],
        timeout: 0,
        cache: null,
        sr: 44100,
        block: 64,
        render: 15000,
        renderGiven: false,
        sets: [],
        clamp: false,
        input: 'impulse',
        skip: 0,
        every: 1,
        listParams: false,
        bargraphs: false,
        quiet: false,
        precision: null,
        out: null,
        compare: null,
        reference: null,
        setA: [],
        setB: [],
        tolerance: null,
        relTolerance: null,
        toleranceDb: null,
        compareOutputs: [],
        checks: [],
        failAbove: null,
        segment: null,
        nonFinite: 'fail',
        format: 'csv',
        sweeps: [],
        points: null,
        random: null,
        changeAt: null,
        reduce: null,
        f0: null,
        describe: null,
        describeHop: null,
        describeFft: null,
        describeSpl: null,
        describePitch: null,
        describeEvery: null,
        describeOutputs: 'mid',
        describeTolerance: null,
        describeFloor: null,
        lufsWeights: [],
        ats: [],
        notes: [],
        chords: [],
        protocol: 'free',
        nvoices: 0,
        effect: null,
        voiceStopLevel: 0.00003162,
        time: false,
        repeat: null,
        freqresp: null,
        settle: 0,
        linearityTolerance: null,
        svg: null,
        svgArgs: [],
        processName: 'process',
        double: false,
        compilerArgs: [],
        help: false,
        version: false,
    };
}

/** Options of faust-rs's probe that faustwasm cannot honour, and why. */
export const NOT_PORTABLE: Record<string, string> = {
    '--train': 'the host training loop of `rad`/`fad` programs needs the differentiation primitives of faust-rs, which libfaust does not have',
    '--fd-check': 'it checks the gradient lanes of a `rad` program, which libfaust cannot compile',
    '--loss-lane': 'it belongs to --train',
    '--grad-lane': 'it belongs to --train',
    '--optimizer': 'it belongs to --train',
    '--lr': 'it belongs to --train',
    '--blocks': 'it belongs to --train',
    '--reset-per-block': 'it belongs to --train',
    '--fd-step': 'it belongs to --fd-check',
    '--fd-tolerance': 'it belongs to --fd-check',
    '--train-verbose': 'it belongs to --train',
    '--engine': 'the engine is libfaust compiled to WebAssembly, run by the JavaScript host',
    '--opt-level': 'the WebAssembly engine of the host decides how the module is compiled',
    '--error-format': 'libfaust reports a compile error as text: it has no diagnostics-v2 JSON report with machine-applicable fixes',
    '--bra-tape': 'it sizes the tape of `rad`, which libfaust does not have',
    '--table-init': 'libfaust always fills tables at initialisation',
    '--table-init-sample-rate': 'libfaust always fills tables at initialisation',
    '--memory-manager': 'a probe supplies no memory manager',
    '--ec': 'the probe calls `compute` only',
    '--os': 'the probe calls `compute` only',
    '--simple-names': 'libfaust labels diagrams its own way',
};

const LEGACY: Record<string, string> = {
    '-pn': '--process-name',
    '-double': '--double',
    '-single': '--single',
    '-mcd': '--mcd',
    '-dlt': '--dlt',
    '-ct': '--check-table',
    '-ftz': '--ftz',
    '--flush-to-zero': '--ftz',
    '-vec': '--vec',
    '-vs': '--vs',
    '-lv': '--lv',
    '-ss': '--scheduling-strategy',
    '-sd': '--simplify-diagrams',
    '-f': '--fold',
    '-fc': '--fold-complexity',
    '-mns': '--max-name-size',
    '-sc': '--scaled-svg',
    '-blur': '--shadow-blur',
    '-drf': '--draw-route-frame',
    '-mem': '--memory-manager',
    '-mem0': '--memory-manager',
    '--memory-manager0': '--memory-manager',
    '-ec': '--ec',
    '--external-control': '--ec',
    '--ext-control': '--ec',
    '-os': '--os',
    '--one-sample': '--os',
    '-sn': '--simple-names',
    '-bra-tape': '--bra-tape',
    '-table-init': '--table-init',
    '-timeout': '--timeout',
    '--import-dir': '-I',
    '--render': '-n',
    '--version': '-v',
    '--help': '-h',
};

/** Options without a value. */
const FLAGS = new Set([
    '--clamp',
    '--list-params',
    '--bargraphs',
    '--quiet',
    '--time',
    '--double',
    '--single',
    '--vec',
    '--simplify-diagrams',
    '--scaled-svg',
    '--shadow-blur',
    '--draw-route-frame',
    '--memory-manager',
    '--ec',
    '--os',
    '--reset-per-block',
    '--train-verbose',
    '--simple-names',
    '-h',
    '-v',
]);

/** Options with one value. */
const VALUED = new Set([
    '--eval',
    '-I',
    '--engine',
    '--opt-level',
    '--timeout',
    '--cache',
    '--sr',
    '--block',
    '-n',
    '--set',
    '--in',
    '--skip',
    '--every',
    '--precision',
    '--out',
    '--compare',
    '--ref',
    '--set-a',
    '--set-b',
    '--tolerance',
    '--rel-tolerance',
    '--tolerance-db',
    '--compare-outputs',
    '--check',
    '--fail-above',
    '--segment',
    '--non-finite',
    '--format',
    '--sweep',
    '--points',
    '--random',
    '--change-at',
    '--reduce',
    '--f0',
    '--describe',
    '--describe-hop',
    '--describe-fft',
    '--describe-spl',
    '--describe-pitch',
    '--describe-every',
    '--describe-outputs',
    '--describe-tolerance',
    '--describe-floor',
    '--lufs-weights',
    '--note',
    '--chord',
    '--protocol',
    '--nvoices',
    '--effect',
    '--voice-stop-level',
    '--train',
    '--loss-lane',
    '--grad-lane',
    '--optimizer',
    '--lr',
    '--blocks',
    '--fd-step',
    '--fd-tolerance',
    '--repeat',
    '--freqresp',
    '--settle',
    '--linearity-tolerance',
    '--error-format',
    '--color',
    '--svg',
    '--fold',
    '--fold-complexity',
    '--max-name-size',
    '--process-name',
    '--mcd',
    '--bra-tape',
    '--dlt',
    '--check-table',
    '--ftz',
    '--table-init',
    '--table-init-sample-rate',
    '--vs',
    '--lv',
    '--scheduling-strategy',
]);

function usize(flag: string, text: string): number {
    if (!/^\+?\d+$/.test(text)) throw new UsageError(`error: invalid value '${text}' for '${flag}': invalid digit found in string`);
    return parseInt(text, 10);
}

function float(flag: string, text: string): number {
    const v = parseRustF64(text);
    if (v === null) throw new UsageError(`error: invalid value '${text}' for '${flag}': invalid float literal`);
    return v;
}

/** Parses the command line (without the program name). */
export function parseArgs(argv: string[]): Args {
    const a = defaults();
    const given = new Set<string>();
    let i = 0;
    const take = (flag: string, inline: string | null): string => {
        if (inline !== null) return inline;
        if (i >= argv.length) throw new UsageError(`error: a value is required for '${flag}' but none was supplied`);
        return argv[i++];
    };
    while (i < argv.length) {
        const raw = argv[i++];
        if (raw === '--') {
            while (i < argv.length) positional(argv[i++]);
            break;
        }
        if (!raw.startsWith('-') || raw === '-') {
            positional(raw);
            continue;
        }
        let name = raw;
        let inline: string | null = null;
        const eq = raw.indexOf('=');
        if (raw.startsWith('--') && eq > 0) {
            name = raw.slice(0, eq);
            inline = raw.slice(eq + 1);
        }
        name = LEGACY[name] ?? name;
        if (name === '--fd-check') {
            given.add(name);
            continue;
        }
        if (name.startsWith('-I') && name.length > 2 && !raw.startsWith('--')) {
            a.importDirs.push(name.slice(2));
            continue;
        }
        if (name === '--at') {
            const frame = take(name, inline);
            if (i >= argv.length) throw new UsageError("error: 2 values required for '--at <FRAME> <PATH=VALUE>' but 1 was provided");
            a.ats.push([frame, argv[i++]]);
            given.add(name);
            continue;
        }
        if (FLAGS.has(name)) {
            if (inline !== null) throw new UsageError(`error: unexpected value '${inline}' for '${name}' found; no more were expected`);
            given.add(name);
            flag(name);
            continue;
        }
        if (VALUED.has(name)) {
            given.add(name);
            value(name, take(name, inline));
            continue;
        }
        throw new UsageError(`error: unexpected argument '${raw}' found`);
    }

    function positional(text: string) {
        if (a.file !== null) throw new UsageError(`error: unexpected argument '${text}' found`);
        a.file = text;
    }

    function flag(name: string) {
        switch (name) {
            case '--clamp':
                a.clamp = true;
                break;
            case '--list-params':
                a.listParams = true;
                break;
            case '--bargraphs':
                a.bargraphs = true;
                break;
            case '--quiet':
                a.quiet = true;
                break;
            case '--time':
                a.time = true;
                break;
            case '--double':
                a.double = true;
                break;
            case '--single':
                a.double = false;
                break;
            case '--vec':
                a.compilerArgs.push('-vec');
                break;
            case '--simplify-diagrams':
                a.svgArgs.push('-sd');
                break;
            case '--scaled-svg':
                a.svgArgs.push('-sc');
                break;
            case '--shadow-blur':
                a.svgArgs.push('-blur');
                break;
            case '--draw-route-frame':
                a.svgArgs.push('-drf');
                break;
            case '-h':
                a.help = true;
                break;
            case '-v':
                a.version = true;
                break;
            default:
                break; // not portable: refused by `refuseNotPortable`
        }
    }

    function value(name: string, v: string) {
        switch (name) {
            case '--eval':
                a.evals.push(v);
                break;
            case '-I':
                a.importDirs.push(v);
                break;
            case '--timeout':
                a.timeout = usize('--timeout <SECONDS>', v);
                break;
            case '--cache':
                a.cache = v;
                break;
            case '--sr':
                a.sr = usize(name, v);
                break;
            case '--block':
                a.block = usize(name, v);
                break;
            case '-n':
                a.render = usize(name, v);
                a.renderGiven = true;
                break;
            case '--set':
                a.sets.push(v);
                break;
            case '--in':
                a.input = v;
                break;
            case '--skip':
                a.skip = usize(name, v);
                break;
            case '--every':
                a.every = usize(name, v);
                break;
            case '--precision':
                a.precision = v;
                break;
            case '--out':
                a.out = v;
                break;
            case '--compare':
                a.compare = v;
                break;
            case '--ref':
                a.reference = v;
                break;
            case '--set-a':
                a.setA.push(v);
                break;
            case '--set-b':
                a.setB.push(v);
                break;
            case '--tolerance':
                a.tolerance = float(name, v);
                break;
            case '--rel-tolerance':
                a.relTolerance = float(name, v);
                break;
            case '--tolerance-db':
                a.toleranceDb = float(name, v);
                break;
            case '--compare-outputs':
                a.compareOutputs.push(...v.split(',').map((x) => usize(name, x)));
                break;
            case '--check':
                a.checks.push(v);
                break;
            case '--fail-above':
                a.failAbove = float(name, v);
                break;
            case '--segment':
                a.segment = float(name, v);
                break;
            case '--non-finite':
                if (v !== 'fail' && v !== 'report') {
                    throw new UsageError(`error: invalid value '${v}' for '--non-finite <fail|report>'\n  [possible values: fail, report]`);
                }
                a.nonFinite = v;
                break;
            case '--repeat':
                a.repeat = usize(name, v);
                break;
            case '--format':
                if (v !== 'csv' && v !== 'ir' && v !== 'json') {
                    throw new UsageError(`error: invalid value '${v}' for '--format <FORMAT>'\n  [possible values: csv, ir, json]`);
                }
                a.format = v;
                break;
            case '--sweep':
                a.sweeps.push(v);
                break;
            case '--points':
                a.points = v;
                break;
            case '--random':
                a.random = v;
                break;
            case '--change-at':
                a.changeAt = usize(name, v);
                break;
            case '--reduce':
                a.reduce = v;
                break;
            case '--f0':
                a.f0 = float(name, v);
                break;
            case '--describe':
                a.describe = v;
                break;
            case '--describe-hop':
                a.describeHop = float(name, v);
                break;
            case '--describe-fft':
                a.describeFft = usize(name, v);
                break;
            case '--describe-spl':
                a.describeSpl = float(name, v);
                break;
            case '--describe-pitch':
                a.describePitch = v;
                break;
            case '--describe-every':
                a.describeEvery = float(name, v);
                break;
            case '--describe-tolerance':
                a.describeTolerance = v;
                break;
            case '--describe-floor':
                a.describeFloor = float(name, v);
                break;
            case '--describe-outputs':
                if (v !== 'mid' && v !== 'each') {
                    throw new UsageError(`error: invalid value '${v}' for '--describe-outputs <DESCRIBE_OUTPUTS>'\n  [possible values: mid, each]`);
                }
                a.describeOutputs = v;
                break;
            case '--lufs-weights':
                a.lufsWeights.push(...v.split(',').map((x) => float(name, x)));
                break;
            case '--note':
                a.notes.push(v);
                break;
            case '--chord':
                a.chords.push(v);
                break;
            case '--protocol':
                if (v !== 'free' && v !== 'impulse-test') {
                    throw new UsageError(`error: invalid value '${v}' for '--protocol <PROTOCOL>'\n  [possible values: free, impulse-test]`);
                }
                a.protocol = v;
                break;
            case '--nvoices':
                a.nvoices = usize(name, v);
                break;
            case '--effect':
                a.effect = v;
                break;
            case '--voice-stop-level':
                a.voiceStopLevel = float(name, v);
                break;
            case '--freqresp':
                a.freqresp = v;
                break;
            case '--settle':
                a.settle = usize(name, v);
                break;
            case '--linearity-tolerance':
                a.linearityTolerance = float(name, v);
                break;
            case '--color':
                if (!['auto', 'always', 'never'].includes(v)) {
                    throw new UsageError(`error: invalid value '${v}' for '--color <COLOR>'\n  [possible values: auto, always, never]`);
                }
                break; // libfaust's text has no colors
            case '--svg':
                a.svg = v;
                break;
            case '--fold':
                a.svgArgs.push('-f', String(usize(name, v)));
                break;
            case '--fold-complexity':
                a.svgArgs.push('-fc', String(usize(name, v)));
                break;
            case '--max-name-size':
                a.svgArgs.push('-mns', String(usize(name, v)));
                break;
            case '--process-name':
                a.processName = v;
                break;
            case '--mcd':
                a.compilerArgs.push('-mcd', String(usize(name, v)));
                break;
            case '--dlt':
                a.compilerArgs.push('-dlt', String(usize(name, v)));
                break;
            case '--check-table':
                a.compilerArgs.push('-ct', String(usize(name, v)));
                break;
            case '--ftz':
                a.compilerArgs.push('-ftz', String(usize(name, v)));
                break;
            case '--vs':
                a.compilerArgs.push('-vs', String(usize(name, v)));
                break;
            case '--lv':
                a.compilerArgs.push('-lv', String(usize(name, v)));
                break;
            case '--scheduling-strategy':
                a.compilerArgs.push('-ss', String(usize(name, v)));
                break;
            default:
                break; // not portable: refused by `refuseNotPortable`
        }
    }

    for (const flag of given) {
        const why = NOT_PORTABLE[flag];
        if (why) throw new Error(`${flag} is not available in this port of faustprobe to faustwasm: ${why}`);
    }
    for (const [flag, needs] of [
        ['--repeat', '--time'],
        ['--describe-hop', '--describe'],
        ['--describe-fft', '--describe'],
        ['--describe-spl', '--describe'],
        ['--describe-pitch', '--describe'],
        ['--describe-every', '--describe'],
        ['--describe-outputs', '--describe'],
        ['--describe-tolerance', '--describe'],
        ['--describe-floor', '--describe'],
        ['--lufs-weights', '--describe'],
        ['--fold', '--svg'],
        ['--fold-complexity', '--svg'],
        ['--max-name-size', '--svg'],
        ['--simplify-diagrams', '--svg'],
        ['--scaled-svg', '--svg'],
        ['--shadow-blur', '--svg'],
        ['--draw-route-frame', '--svg'],
    ]) {
        if (given.has(flag) && !given.has(needs)) {
            const shown = needs === '--svg' ? '--svg <DIR>' : needs === '--time' ? '--time' : `${needs} <LIST>`;
            throw new UsageError(`error: the following required arguments were not provided:\n  ${shown}`);
        }
    }
    if (a.points !== null && a.sweeps.length) {
        throw new UsageError("error: the argument '--points <FILE>' cannot be used with '--sweep <PATH=V1,V2,...>'");
    }
    for (const [other, given] of [
        ['--sweep <PATH=V1,V2,...>', a.sweeps.length > 0],
        ['--points <FILE>', a.points !== null],
    ] as [string, boolean][]) {
        if (a.random !== null && given) {
            throw new UsageError(`error: the argument '--random <N[:SEED]>' cannot be used with '${other}'`);
        }
    }
    if (!a.help && !a.version && a.file === null) {
        throw new UsageError('error: the following required arguments were not provided:\n  <FILE>');
    }
    return a;
}

/** The compiler options libfaust is given (precision apart). */
export function compilerArgs(a: Args): string[] {
    return a.processName !== 'process' ? ['-pn', a.processName, ...a.compilerArgs] : [...a.compilerArgs];
}

/** Whether `--compare`, `--ref` or `--check` was given. */
export function verificationRequested(a: Args): boolean {
    return a.compare !== null || a.reference !== null || a.checks.length > 0;
}

/** Throws the message of the first conflicting flag given. */
export function refuse<T>(conflicts: [T, boolean][], message: (flag: T) => string): void {
    const hit = conflicts.find(([, given]) => given);
    if (hit) throw new Error(message(hit[0]));
}

export const HELP = `Probe a Faust DSP on faustwasm: set controls, render offline, report samples and statistics

Usage: faustprobe [OPTIONS] <FILE>

A port of faust-rs's faustprobe to TypeScript on libfaust (faustwasm). The options
keep their names and their output formats; see README.md for what is not ported.

Program:
  <FILE>                       Faust DSP source file (or a .lib with --eval)
      --eval <EXPR>            Probe EXPR, evaluated in the scope of FILE (repeatable)
  -I, --import-dir <DIR>       Add a Faust library import directory (repeatable)
      --process-name <NAME>    Entry point instead of \`process\` (-pn)
      --double / --single      Internal precision (default single, as faust-rs)
      --mcd N, --dlt N, --check-table 0|1, --ftz 0|1|2, --vec, --vs N, --lv 0|1,
      --scheduling-strategy N  Compiler options, passed to libfaust
      --timeout <SECONDS>      Maximum compilation time; 0, the default, for no limit. Beyond
                               it the command fails as on any compile error, with exit
                               status 1. Each program compiled has the whole limit (FILE,
                               the OTHER of --compare, an effect, the second compilation of
                               a --check), and the renders have none
      --cache <DIR>            Keep the compiled programs in DIR, created if needed, and read
                               them back instead of compiling again what has not changed: the
                               program, its libraries, the compiler options, this tool. What
                               is printed is the same. DIR is never cleaned, and what it holds
                               is run: keep it yours. Not with --time nor --svg
  -v, --version                Print the version of the probe and of libfaust; with
                               --format json, the provenance document

Render:
      --sr <SR>                Sample rate in Hz [default: 44100]
      --block <BLOCK>          Frames per compute call [default: 64]
  -n, --render <N>             Frames to render [default: 15000]
      --in <MODE>              zero, impulse, impulse:CH, dc, white[:SEED], sine:HZ,
                               file:PATH[:CH] (.wav, .npy, .f64, .f32) [default: impulse]
      --set <PATH=VALUE>       Set a control before rendering (repeatable; a path or a
                               trailing fragment)
      --clamp                  Accept a value outside its control's range by clamping it
      --at <FRAME> <PATH=VALUE>  Set a control at an exact frame (repeatable)
      --skip <N>               Exclude the first N frames from dump and statistics
      --every <N>              Print one frame out of N
      --list-params            List the controls and bargraphs, and exit (a document
                               with --format json)
      --bargraphs              Add the bargraphs (block rate) to the rows
      --quiet                  Statistics only, no per-frame dump
      --precision <N|full>     Shortest round-trip text (default) or N fixed decimals
      --out <FILE>             Write the window to .npy, .wav, .f64 or .f32
      --format <FORMAT>        csv, ir or json [default: csv]
      --fail-above <LEVEL>     Fail when a sample exceeds LEVEL in magnitude
      --non-finite <fail|report>  A render with a non-finite sample is an error (fail,
                               the default) or a result (report): # non-finite: lines,
                               non_finite_frame/non_finite_out columns, a non_finite
                               object per JSON run, exit status 1 at the end
      --segment <SECONDS>      Also measure the window in segments of SECONDS: per
                               segment and output, the statistics and the first
                               non-finite sample (# segment lines, a JSON segments
                               array); one plain render only
      --protocol <PROTOCOL>    free or impulse-test [default: free]
      --time                   Report what the compilation and the compute calls cost
      --repeat <N>             Under --time, render N times from the same state and
                               report the fastest pass, with the min, median, max, spread

Sweeps and measures:
      --sweep <PATH=V1,V2,...> Sweep a control (repeatable: cartesian product)
      --points <FILE>          Sweep the points of a CSV file
      --random <N[:SEED]>      Sweep N points drawn from SEED [default: 0]: every control
                               that no --set or --at writes, each at a step of its range
      --change-at <FRAME>      At FRAME, each render of a sweep goes to the values of the
                               next point, the last to those of the first
      --reduce <R>             rms, peak, energy, dc, f0, sfdr or thd
      --f0 <HZ>                Fundamental of sfdr / thd
      --describe <LIST>        loudness, attack, decay[:DB], sustain:A..B, centroid[:A..B],
                               width[:A..B], roughness[:A..B] (Daniel & Weber, asper),
                               sharpness[:A..B] (DIN 45692, acum), pitch[:A..B] (cents from
                               the pitch asked), clarity[:A..B] (0 to 1), band:HZ[:A..B]
                               (third octave, dB), t60[:HZ][:A..B] (ISO 3382, s),
                               LO-HI for HZ being any other band, bands, t60-bands and
                               noise-bands[:A..B] (100 Hz to 10 kHz),
                               click[:A..B] (dB), click-at[:A..B] (s), noise[:A..B] (beside
                               the partials, dB), noise-band:HZ[:A..B], vibrato[:A..B]
                               (cents), tremolo[:A..B] (dB), vibrato-rate[:A..B],
                               tremolo-rate[:A..B] (Hz), lufs,
                               lufs-momentary, lufs-short, lra, sample-peak, true-peak
      --describe-hop <S>       Envelope frame, seconds [default: 0.01]
      --describe-fft <N>       Transform length of centroid [default: 2048]
      --describe-spl <DB>      Sound pressure level at which roughness and sharpness hear a
                               signal of RMS 1 [default: 94]
      --describe-pitch <HZ|PATH>  Pitch asked, for pitch, clarity, noise, noise-band,
                               vibrato and vibrato-rate: a frequency, or the
                               control that asks for it (key, note, midi: a MIDI key;
                               midi:PATH or hz:PATH says otherwise)
      --describe-every <S>     Also follow --describe on consecutive stretches of S seconds,
                               with the min and max of each descriptor and when
      --describe-outputs <mid|each>  What --describe reads: the mid (the mean of the
                               outputs), or each output by itself; those that read every
                               output (width, click, click-at, the BS.1770 measures) are
                               given once [default: mid]
      --describe-tolerance <LIST>  With --compare or --ref, how far the descriptors may be
                               from the reference's: VALUE for those in dB, NAME=VALUE
                               (centroid=20, band=0.2) in their unit, NAME=VALUE%. Alone,
                               it judges the descriptors, the samples are only reported
      --describe-floor <DB>    How far under the reference the levels of two renders are
                               told apart [default: 60]
      --lufs-weights <G,...>   BS.1770 weight of each output

Comparisons:
      --compare <OTHER>        Compare with a second program, same excitation and window;
                               with --points, --sweep or --random, at every point: a row
                               has, per output, max_abs, max_db, rms_db and first_beyond
      --ref <FILE>             Compare with saved samples (.npy, .wav, .f64, .f32)
      --set-a / --set-b <PATH=VALUE>  --set for FILE / OTHER only
      --tolerance <ABS>, --rel-tolerance <REL>  Accepted difference (default: bit equality)
      --tolerance-db <DB>      --rel-tolerance in decibels (-60 is 1e-3); every
                               comparison then reports max_db, the largest difference
                               against the reference's peak, and rms_db, the RMS of the
                               difference against the reference's RMS, to 0.01 dB
      --compare-outputs <N,...>  Outputs compared
      --check <CHECK>          block[=N,...], reset, reinit=SR0[,SR1,...] (initialized
                               at SR0, run, initialized again at --sr), determinism,
                               width, all (but reinit)

Frequency response:
      --freqresp <N[:FMIN:FMAX]>  Response of a linear program from its impulse response
      --settle <N>             Frames of silence before the impulse
      --linearity-tolerance <REL>  Tolerance of the linearity checks

Polyphony:
      --nvoices <N>            Voices; 0 renders the DSP directly [default: 0]
      --note <PITCH[:VEL]@ON[..OFF]>  Play a note (repeatable)
      --chord <P1,P2,...[:VEL]@ON[..OFF]>  Play several pitches (repeatable)
      --effect <FILE>          Effect run on the voices' mix (else the program's own \`effect\`)
      --voice-stop-level <L>   RMS below which a releasing voice is freed [default: 0.00003162]

Block diagrams:
      --svg <DIR>              Draw the block diagrams into DIR, and exit
      --fold N, --fold-complexity N, --max-name-size N, --simplify-diagrams,
      --scaled-svg, --shadow-blur, --draw-route-frame

Not ported (refused): --train, --fd-check and their options, --engine, --opt-level,
--error-format, --bra-tape, --table-init, --memory-manager, --ec, --os.

  -h, --help                   Print help
`;
