# @grame/faustprobe

An offline probe for Faust programs, on [faustwasm](https://github.com/grame-cncm/faustwasm)
(libfaust compiled to WebAssembly). It compiles a DSP, sets its controls, renders it
offline and reports samples, statistics, sweeps, sound descriptors (including
BS.1770 / EBU R 128 loudness), frequency responses, comparisons and polyphonic
renders.

It is a TypeScript port of `faustprobe`, the probe of
[faust-rs](https://github.com/grame-cncm/faust-rs) (which JIT-compiles with
Cranelift). The command keeps the Rust tool's option names, messages and output
formats wherever libfaust allows, so scripts and agent skills written for one
mostly work with the other.

- **Library**: the measures and the engine have no Node dependency and run in a
  browser.
- **CLI**: `faustprobe`, on Node ≥ 18.

Status: prototype (0.6.1).

## Install

```bash
npm install @grame/faustprobe        # the library and the command
npx faustprobe --help                # the command, without installing it
npm install -g @grame/faustprobe     # `faustprobe` on the PATH
```

It needs Node 18 or later, and brings `@grame/faustwasm` (libfaust in WebAssembly, with the
Faust libraries): no native Faust install.

From the sources:

```bash
npm install          # @grame/faustwasm 0.25.6, TypeScript; builds dist/
npm test             # unit tests, and comparisons with faust-rs's faustprobe if installed
```

Run the command with `node bin/faustprobe.js ...`, or `npm link` to get `faustprobe` on the
PATH. `npm publish` runs the tests first (`prepublishOnly`).

## CLI

```bash
faustprobe --double -n 64 osc.dsp                          # CSV dump + statistics
faustprobe --double --quiet --set cutoff=500 filt.dsp      # statistics only
faustprobe --double --at 4410 gain=0 -n 8820 --quiet gain.dsp
faustprobe --double --sweep freq=110,440,1760 --reduce f0 -n 8192 --skip 1024 osc.dsp
faustprobe --double --points presets.csv --describe loudness,centroid synth.dsp
faustprobe --double --sr 48000 -n 480000 --quiet --describe lufs,lra,true-peak tone.dsp
faustprobe --double -n 4096 --freqresp 64:20:20000 filt.dsp
faustprobe --double --in white --quiet --check all filt.dsp
faustprobe --double --compare other.dsp --tolerance 1e-9 --quiet filt.dsp
faustprobe --double --in white --random 24:1 --change-at 4096 --tolerance-db -60 --compare other.dsp filt.dsp  # at 24 random settings, each changing on the way
faustprobe --nvoices 8 --note 60@0..22050 --chord 64,67:100@11025..33075 -n 44100 synth.dsp
faustprobe --nvoices 4 --list-params synth.dsp
faustprobe --double --eval 'onepole(0.5)' --eval twice -n 16 my.lib
faustprobe --protocol impulse-test filt.dsp                 # the .ir text of the impulse tests
faustprobe --svg out/ filt.dsp
faustprobe --double --format json --describe attack,decay -n 44100 env.dsp
faustprobe --double --sweep g=0,1 --non-finite report -n 4096 nan.dsp  # a NaN is a result, not an error
faustprobe --list-params --format json filt.dsp             # the controls as a JSON document
faustprobe --double --quiet --time --repeat 5 -n 44100 filt.dsp  # the fastest of 5 passes
faustprobe -v --format json                                 # the provenance alone
faustprobe --quiet -n 44100 --sr 48000 --check reinit=192000 filt.dsp  # init(48000) after a run at 192 kHz
faustprobe --double --quiet --ref old.f64 --tolerance-db -60 filt.dsp  # within 1e-3 of the reference's peak
faustprobe --quiet -n 441000 --segment 1 --non-finite report filt.dsp  # statistics of each second
faustprobe --quiet --timeout 60 big.dsp                     # an error if it compiles for more than a minute
faustprobe --quiet --cache /tmp/probe --set g=0.5 filt.dsp  # compiled by the first run, read back by the next ones
```

`faustprobe --help` lists every option. Exit status: 0, 1 on an error (the
message on stderr), 2 on a usage error.

Output conventions, as in faust-rs: when rows (a dump, a sweep) own stdout, the
`#` annotations go to stderr; with `--quiet` (or `--out`) they are the output.
Numbers print as Rust prints them (shortest round-trip, `1.0`, `1e-5`), the
JSON has sorted keys and the same schema.

Every JSON document carries a `provenance` object, which says which tool wrote
it: `implementation` (`"typescript"` here, `"rust"` and `"c++"` for the other
two), `version` (this package's), `commit` (the commit of this repository the
build was made from, written into `src/build-info.ts` by
`tools/provenance.mjs` at `npm run build`), `modified` (whether `src/`, `bin/`
or the package files differed from it), `engine` (`"wasm"`) and `libfaust`
(the version faustwasm reports). `commit` and `modified` are `null` for a
build made outside a checkout, an install from npm included. `-v --format
json` prints the provenance alone.

### A compilation that does not end: `--timeout`

A recursion that ends only after an exponential number of calls is compiled for
ever. `--timeout SECONDS` (or `-timeout`), in whole seconds, limits the
compilation: beyond it the command fails as on any program that does not
compile, with exit status 1 and nothing on stdout.

```text
$ faustprobe --timeout 1 test/dsp/endless.dsp
error [FRS-COMP-0008] compilation timeout (1s limit exceeded)
  = note: program: `test/dsp/endless.dsp`
  = help: raise `--timeout`, or set it to 0 to disable it; a recursion whose argument never becomes a constant can also run until the limit
```

- Only compilations are limited, never a render, nor the loading of libfaust.
- Each program has the whole limit: FILE, the OTHER of `--compare`, an effect,
  the second compilation of a `--check`, the small program that counts the
  outputs of several `--eval`. The note names the one that exceeded it.
- The default is 0, no limit: a large program that takes minutes to compile is
  no error. Give one in a script or to an agent.
- It is an option of the command. libfaust blocks the thread it compiles on, so
  with a limit `main()` runs the command in a worker thread and ends it from the
  main one. `runCli`, `runInMemory` and a browser run libfaust on the thread
  that calls them, and refuse `--timeout` other than 0, unless the `CliIO` given
  to `runCli` has a `watchCompilation` that can stop the run.

### Many runs of one program: `--cache`

Each run of the command copies the import directories into libfaust's file
system, then compiles. With the checkout of a large library that takes seconds
(2.0 s for `freeverb_demo_test` in a faustlibraries checkout with its builds,
0.1 s of it to compile). `--cache DIR` keeps the WebAssembly of every program
compiled and reads it back in the runs that would compile it again the same
way, which then do neither (0.1 s). What is printed is the same.

- A program is compiled again when something it is made of has changed: its
  text, a library it imports, a new library that would now be found first, the
  import directories, the compiler options, this package or faustwasm.
- Several runs may share DIR at the same time. A damaged entry is compiled again.
- DIR is created if needed and never cleaned: remove it when you are done. What
  it holds is run: keep it yours.
- `--time` and `--svg` need a compilation, and refuse it. The second compilation
  of `--check determinism` is always a real one. A compile error is not kept.
- `runInMemory` and a browser have no files to keep programs in, and refuse it,
  unless the `CliIO` given to `runCli` has an `openCache`.

## Library

Node:

```js
import { createNodeCompiler, measure, runInMemory } from '@grame/faustprobe/node';

const compiler = await createNodeCompiler();          // loads libfaust once

// Measure a source held in memory.
const r = await measure(compiler, {
  code: 'import("stdfaust.lib"); process = os.osc(hslider("freq",440,20,2000,1)) * 0.5;',
  sampleRate: 48000,
  frames: 96000,
  set: { freq: 997 },
  describe: 'lufs,true-peak',
});
r.stats.channels[0].rms;      // window statistics
r.describe.lufs;              // -9.03...

// Follow descriptors in time, and compare the pitch played with the one asked.
const p = await measure(compiler, { code: source, set: { freq: 440 }, describe: 'pitch,loudness', describePitch: 440, describeEvery: 0.05 });
p.describeEvery.descriptors.pitch;   // { values, min, minAt, max, maxAt, missing }

// Each output by itself instead of their mean.
const o = await measure(compiler, { code: source, describe: 'loudness,width', describeOutputs: 'each' });
o.describeOutputs[0].loudness;       // width, which reads both, stays in o.describe

// Or run the command itself over an in-memory file system.
const run = await runInMemory(compiler, ['--double', '--format', 'json', '--sweep', 'freq=110,220', 'a.dsp'], {
  'a.dsp': source,
});
JSON.parse(run.stdout);
```

Browser: build the `ProbeCompiler` from a faustwasm `FaustCompiler` and use the same
API from `@grame/faustprobe`:

```js
import { instantiateFaustModuleFromFile, LibFaust, FaustCompiler } from '@grame/faustwasm';
import { ProbeCompiler, measure, runInMemory } from '@grame/faustprobe';

const module = await instantiateFaustModuleFromFile('/libfaust-wasm/libfaust-wasm.js');
const compiler = new ProbeCompiler(new FaustCompiler(new LibFaust(module)));
```

Lower level, the pieces are exported one by one:

| Export | What it does |
|---|---|
| `ProbeCompiler` | `compile(name, code, {double, importDirs, args})`, `writeFiles(dir, files)` into libfaust's virtual FS |
| `Probe` | one instance: `set`, `reset`, `render(spec, onFrame)`, `collect`, `bargraphs()`, `controls` |
| `PolyProbe` | N voices + effect, faustwasm's `FaustPolyWebAudioDsp` (`PolyProbe.create`, voices and effect compiled with `{ poly: true }`): `keyOn`, `keyOff`, `setAll`, `render` |
| `runCli(argv, compiler, io)` | the command over any `CliIO` (stdout, stderr, file access) |
| `describe`, `parseDescriptors` | loudness, attack, decay, sustain, centroid, width, roughness, sharpness, pitch, clarity, band, t60, click, click-at, noise, noise-band, vibrato, vibrato-rate, tremolo, tremolo-rate, lufs, lufs-momentary, lufs-short, lra, sample-peak, true-peak; the last argument is the pitch asked at each frame, Hz, for pitch, clarity, noise, noise-band, vibrato and vibrato-rate |
| `follow`, `extremes`, `missing`, `stretches` | the descriptors on consecutive stretches of a window (`--describe-every`), the lowest and the highest value of one and where they are, its stretches without a value |
| `roughness`, `sharpness` | `(signal, sr, spl)`: the roughness of Daniel & Weber (1997), asper, and the sharpness of DIN 45692, acum, of a signal whose RMS of 1 is heard at `spl` dB SPL (below) |
| `pitch` | `track(signal, asked, sr)`: the pitch played every 5 ms against the pitch asked at each sample; `pitch(frames)`, the median in cents, and `clarity(frames)`, the mean (below) |
| `bands`, `clicks`, `noise`, `modulation` | the measures of the next descriptors (below): `power(signal, sr, band)`, `filter(signal, sr, band)`, `t60(signal, sr, hop)`, a band being a nominal frequency or `[low, high]`, `track(channels, sr)` of the jumps, `split(signal, asked, sr, band)` of the noise, `vibrato(signal, asked, sr)` and `tremolo(signal, sr)` |
| `bs1770`, `spectrum`, `freqresp` | K-weighting, gating, true peak; FFT, f0, SFDR, THD; transfer function from an impulse response and the linearity checks |
| `compare`, `decodeAudio`, `encodeAudio` | sample comparison with tolerances; .wav / .npy / .f64 / .f32 |
| `Schedule`, `parseNote`, `parseChord`, `parseAt`, `parsePoints` | the scheduled events and sweeps |

## What is ported

| Group | Options | Status |
|---|---|---|
| Render | `-n`, `--sr`, `--block`, `--in` (zero, impulse, impulse:CH, dc, white[:SEED], sine:HZ, file:PATH[:CH]), `--skip`, `--every`, `--quiet`, `--precision`, `--format csv\|ir\|json` | ported |
| Controls | `--set`, `--clamp`, `--list-params` (a JSON document with `--format json`), `--at FRAME PATH=VALUE` (sample-accurate) | ported |
| Bargraphs | `--bargraphs`, the `# bargraph` lines | ported (read after every block, as faust-rs) |
| Sweeps | `--sweep` (cartesian), `--points FILE`, `--random N[:SEED]`, `--change-at FRAME`, `--reduce rms\|peak\|energy\|dc\|f0\|sfdr\|thd`, `--f0` | ported |
| Descriptors | `--describe` (loudness, attack, decay[:DB], sustain:A..B, centroid, width, roughness[:A..B], sharpness[:A..B], pitch[:A..B], clarity[:A..B], band:BAND[:A..B], bands[:A..B], t60[:BAND][:A..B], t60-bands[:A..B], click[:A..B], click-at[:A..B], noise[:A..B], noise-band:BAND[:A..B], noise-bands[:A..B], vibrato[:A..B], vibrato-rate[:A..B], tremolo[:A..B], tremolo-rate[:A..B], lufs, lufs-momentary, lufs-short, lra, sample-peak, true-peak; BAND is HZ or LO-HI), `--describe-hop`, `--describe-fft`, `--describe-spl`, `--describe-pitch`, `--describe-every`, `--describe-outputs mid\|each`, `--lufs-weights` | ported |
| Frequency response | `--freqresp N[:FMIN:FMAX]`, `--settle`, `--linearity-tolerance`, with the homogeneity / time-invariance / superposition checks | ported, with a second time-invariance check over long shifts (below) |
| Verification | `--compare` (at every point of a sweep too), `--ref`, `--set-a`, `--set-b`, `--tolerance`, `--rel-tolerance`, `--tolerance-db`, `--compare-outputs`, `--describe-tolerance`, `--describe-floor`, `--check block[=N,..]\|reset\|reinit=SR0[,..]\|width\|all` | ported (`reinit` calls the module's `init` on the instance) |
| | `--check determinism` | partly: a second compilation (faustwasm's factory cache cleared) rendered by a fresh instance in the same process; faust-rs renders in an independent process |
| Failures | `--fail-above`, the non-finite report with the controls written by then, `--non-finite fail\|report` | ported |
| Segments | `--segment SECONDS`: the statistics of each segment of the window | ported |
| Output | `--out FILE.npy\|.wav\|.f64\|.f32` | ported |
| Polyphony | `--nvoices`, `--note`, `--chord`, `--effect`, `--voice-stop-level`, the program's own `effect` | ported: faustwasm's polyphonic DSP renders them (below) |
| Programs | `--eval EXPR` (repeatable), `-I`, `--process-name` / `-pn` | ported |
| Time limit | `--timeout SECONDS` / `-timeout` | ported in the command (above); without the JSON report, as `--error-format json` is not |
| Cache | `--cache DIR` | here and in the C++ port only (above): faust-rs's Cranelift JIT cannot give its code back |
| Protocol | `--protocol impulse-test` | ported (with faust-rs's soundfile fixture) |
| Provenance | the `provenance` object of the JSON documents, `-v --format json` | ported: `engine` is `"wasm"`, `libfaust` faustwasm's version |
| Cost | `--time`, `--repeat N` | ported, but it times the WebAssembly engine of the host, not the Cranelift JIT: the numbers are not comparable with faust-rs's |
| Diagrams | `--svg DIR`, `--fold`, `--fold-complexity`, `--max-name-size`, `--simplify-diagrams`, `--scaled-svg`, `--shadow-blur`, `--draw-route-frame` | partly: libfaust draws the diagrams, its file names (`name-NNN.svg`) differ from faust-rs's |
| Compiler options | `--double`/`--single`, `--mcd`, `--dlt`, `--check-table`, `--ftz`, `--vec`, `--vs`, `--lv`, `--scheduling-strategy` | passed to libfaust |
| | `--color` | accepted, ignored (libfaust's messages have no colors) |
| Differentiation | `--train` and its options (`--loss-lane`, `--grad-lane`, `--optimizer`, `--lr`, `--blocks`, `--reset-per-block`, `--train-verbose`), `--fd-check`, `--fd-step`, `--fd-tolerance`, `--bra-tape` | **not portable**: `fad`/`rad` exist in faust-rs only; refused with the reason |
| Diagnostics | `--error-format json` | **not portable**: libfaust reports errors as one line of text, with no structured report or machine-applicable fixes |
| Engine | `--engine`, `--opt-level` | **not portable**: the engine is the host's WebAssembly runtime |
| Generated code | `--memory-manager`, `--ec`, `--os`, `--table-init`, `--simple-names` | **not portable**: the probe calls `compute` of the standard wasm module only |

## Roughness and sharpness

Two descriptors say how a sound is heard, in the units of psychoacoustics:

- `roughness[:A..B]`, asper: the sensation of beats of about 20 to 250 Hz, too
  fast to be followed. The definition is the published one of P. Daniel and
  R. Weber, *Psychoacoustical roughness: implementation of an optimized model*,
  Acustica united with Acta Acustica 83 (1997) 113-123. One asper is a 1 kHz
  tone at 60 dB SPL, fully modulated in amplitude at 70 Hz.
- `sharpness[:A..B]`, acum: how much of the loudness lies high. DIN 45692:2009 on
  the loudness of ISO 532-1:2017. One acum is a critical band of noise around
  1 kHz at 60 dB SPL.

Both read frames of 200 ms every 100 ms, and depend on the level the sound is
heard at: `--describe-spl DB` (`describeSettings: { spl: DB }` in `measure()`) is
the sound pressure level of an RMS of 1, 94 by default. A stretch shorter than a frame is
refused; one in which nothing is heard gives `NaN` and a note.

```sh
$ faustprobe --double --sr 48000 -n 48000 --in zero --sweep fm=4,70,500 --describe roughness,sharpness test/dsp/am.dsp
fm,roughness,sharpness
4,0.00013531988983719705,1.0097178294046476
70,1.000083928122021,1.0007947771326462
500,0.000384728435458935,0.9992231482519467
```

The values, their limits (the roughness of a low note depends on the phases of
its partials) and how they were checked are in faust-rs's user guide of
faustprobe.

## The pitch played, and descriptors in time

`--describe-pitch HZ|PATH` gives the pitch asked: a frequency in Hz, or the
control that asks for it, followed through `--set`, a sweep and `--at`. A control
named `key`, `note` or `midi` holds a MIDI key (69 is 440 Hz), any other a
frequency; `midi:PATH` or `hz:PATH` says otherwise. With `--nvoices`, a
frequency only. Two descriptors compare the render with it, every 5 ms, by the
normalised square difference of McLeod & Wyvill (ICMC 2005):

- `pitch[:A..B]`, cents: how far the sound plays from the pitch asked, searched
  within 120 cents; the median of the windows of clarity 0.8 or more. A sound
  an octave above reads +1200; any other more than 120 cents away has no clear
  pitch, `NaN`.
- `clarity[:A..B]`, 0 to 1: how well it repeats at that pitch, the mean. A noise
  `N` dB below the note reads `1 - 1 / (1 + 10^(N/10))`.

`--describe-every SECONDS` also gives the descriptors on the consecutive
stretches of that length, then the lowest and the highest value of each and when.
A stretch is read alone, or over the shortest that the descriptor needs, centred
on it (one transform for `centroid`, `band` and `noise`, 200 ms for `roughness`
and `sharpness`, half a second for `vibrato` and `tremolo`). `attack`, `decay`,
`t60`, `sustain`, `lufs`, `lra` and `true-peak` are not followed.

```sh
$ faustprobe --double -n 8820 --quiet --in zero --set cents=0 --at 4410 cents=-31 --describe pitch --describe-pitch key --describe-every 0.05 test/dsp/note.dsp
# frames=8820 sr=44100 window=0..8820 (8820 frames)
# out0: peak=0.27052658615084363 rms=0.1548549697873424 dc=0.0005133602968208464 finite=yes peak_at=6437
# out1: peak=0.09017552871694788 rms=0.051618323262447384 dc=0.00017112009894028118 finite=yes peak_at=6437
# describe pitch=-13.525832251825083
# every 0 0..0.05 pitch=-0.00014972164969874832
# every 1 0.05..0.1 pitch=-0.00014972165065977488
# every 2 0.1..0.15 pitch=-30.999511236679503
# every 3 0.15..0.2 pitch=-30.99882797596979
# every pitch: min=-30.999511236679503 at 0.1, max=-0.00014972164969874832 at 0
```

A sweep's rows get `_min`, `_min_at`, `_max`, `_max_at` and `_missing` columns (the
stretches without a value), JSON a `describe_every` object.

## Each output instead of their mean

Most descriptors read the mid, the mean of the outputs, which hides what differs from one
to another: two outputs exchanged have the same mid, two opposite ones have none.
`--describe-outputs each` reads them on each output by itself, as a program of that
output alone. `width`, `click`, `click-at`, the BS.1770 loudnesses, `sample-peak` and
`true-peak` read every output already, and are given once.

```sh
$ faustprobe --double -n 8820 --in zero --quiet --describe loudness,centroid,width --describe-outputs each test/dsp/pair.dsp
# frames=8820 sr=44100 window=0..8820 (8820 frames)
# out0: peak=0.4999968282268047 rms=0.35355339059327456 dc=-2.5426876527696328e-17 finite=yes peak_at=8368
# out1: peak=0.24998572714134096 rms=0.17677669529663803 dc=-1.332550849709531e-17 finite=yes peak_at=7045
# describe out0: loudness=-9.030899869919429 centroid=1000.000000049072
# describe out1: loudness=-15.051499783199045 centroid=3000.0000000002633
# describe width=2.4868995751603507e-14
```

A sweep's rows get a column per output, `loudness_out0`, `loudness_out1`; so do those of
`--describe-every`, whose lines say `out0:` too. JSON gets a `describe_outputs` array, an
object per output, beside `describe`, which keeps what is given once, and `describe_every`
an `outputs` array. Without the option, a note says when the mid is more than 60 dB below
the strongest output: they cancel, and its values say nothing of the sound.

## The descriptors of two renders

With `--describe`, `--compare` and `--ref` read the descriptors on both renders and give
their differences. Two renders may differ by their samples and sound the same: single
against double precision, a port that orders its operations differently.
`--describe-tolerance` judges the descriptors in the place of the samples; with
`--tolerance`, `--rel-tolerance` or `--tolerance-db` too, both are judged.

```sh
$ faustprobe --double -n 44100 --quiet --compare test/dsp/fall.dsp --set-a t60=1 --set-b t60=1.01 --describe t60,band:300-600 --describe-tolerance 0.2,t60=2% test/dsp/fall.dsp
# frames=44100 sr=44100 window=0..44100 (44100 frames)
# out0: peak=0.4980426887902298 rms=0.09511958878921703 dc=0.000180616729015659 finite=yes peak_at=25
# describe t60=0.999717731106394 band:300-600=-21.509765033902042
# compare: against test/dsp/fall.dsp (a report: --describe-tolerance judges the descriptors)
# compare out0: max_abs=0.0018298423078947357 at frame 6490, max_rel=0.0036739247538544227, first difference: frame 1
# compare describe: tolerance 0.2 dB, t60=2%, levels read down to -80.39138708214226 dB
# compare describe: t60=0.999717731106394 vs 1.0096726288185793, diff=-0.009954897712185384 s, within tolerance
# compare describe: band:300-600=-21.509765033902042 vs -21.45270762588146, diff=-0.05705740802058301 dB, within tolerance
```

The tolerances are a list: `VALUE` for every descriptor in dB, `NAME=VALUE` in the unit
of the descriptor, for all those of a name (`band=0.5`) or for one (`band:1000=2`),
`NAME=VALUE%` of the reference's value for what is in Hz or in seconds. A level is read
down to `--describe-floor` dB (60) under the loudest output of the reference: below, two
bands hold rounding and are as silent. A value that one render alone has not is beyond
every tolerance. `--describe-every` adds the RMS and the largest of the differences over the
stretches, which are not judged; a sweep the columns `NAME_diff`; JSON a `describe` array
in `compare`.

## Bands, decays, clicks, noise, vibrato and tremolo

- `band:HZ[:A..B]`, dB: the level of the mid in a third-octave band of IEC 61260,
  named by its nominal frequency, 20 to 20000 Hz. A full-scale sine reads -3.01 in
  its band. Here and below, `LO-HI` in the place of `HZ` is any other band, by its
  edges: `band:2000-5000`.
- `t60[:HZ][:A..B]`, s: how long the mid, or a band of it, takes to fall by 60 dB,
  the T30 of ISO 3382. `NaN` when it does not fall by 50 dB before the end. A sound that
  is not heard that long is read at two instants, `band:300-600:0..0.2,band:300-600:0.6..0.8`:
  it falls by 60 dB in `60 * 0.6` over the difference of the two. A reverberation is read
  after its direct sound, `t60:1000:0.1..4`.
- `click[:A..B]`, dB: the largest jump of an output against those from 2 to 50 ms
  around it: about 0 for what repeats, tens of dB for a cut or a step.
  `click-at[:A..B]`, s: when it is; `NaN` under 6 dB, where there is no click.
- `noise[:A..B]`, dB: what the mid holds beside the harmonics of the pitch it
  plays, against the whole: breath, hiss, aliasing. `noise-band:HZ[:A..B]`, dB: its
  level in a band, to compare with `band:HZ`.
- `vibrato[:A..B]`, cents, and `vibrato-rate[:A..B]`, Hz: the depth (half of what
  it moves from end to end) and the rate of the regular modulation of the pitch,
  from 0.5 to 20 Hz (less for a note under 59 Hz: 14 Hz at 41 Hz).
  `tremolo[:A..B]`, dB, and `tremolo-rate[:A..B]`, Hz: those of the level.

`bands`, `t60-bands` and `noise-bands` (each `[:A..B]`) stand for the 21 bands from
100 Hz to 10 kHz. `noise`, `noise-band`, `vibrato` and `vibrato-rate` read the pitch
asked, and need `--describe-pitch`.

```sh
$ faustprobe --double -n 88200 --in zero --sweep depth=10,40 --describe vibrato,vibrato-rate,tremolo,noise,band:200 --describe-pitch freq test/dsp/wobble.dsp
depth,vibrato,vibrato-rate,tremolo,noise,band:200
10,9.999441117184993,5.999963758526752,1.7545761512657347,-85.3238789449604,-18.59259250864903
40,40.00799188345837,5.999995768840872,1.7545582956056718,-61.65301090503743,-18.673570345316133
```

## Differences from faust-rs's probe

A pitch near 0 cents is the logarithm of a ratio near 1: it moves by up to 5e-12
cents with the last digits of the samples. So does the level of a band that holds
nothing but rounding: by 4e-7 dB at -233 dB.

Measured on faust-rs's own snapshot corpus (553 recorded runs, replayed with
`node tools/snapshots.mjs`, the `provenance` objects left out of both sides)
and with `npm test`.

- **317 runs identical** byte for byte, **131 identical but for the last digits**
  (within faust-rs's own cross-platform tolerance, 1e-9 relative / 1e-12
  absolute).
- The 105 others:
  - 45 `--train` / `--fd-check` runs: not portable.
  - 16 programs that use the `upsampling` / `downsampling` primitives, which
    are faust-rs extensions libfaust 2.95.5 does not have.
  - 1 program libfaust refuses (`norm3`: its interval analysis rejects a delay
    faust-rs accepts).
  - 7 compile errors: libfaust's text (`file:LINE : ERROR : undefined symbol : foo`)
    instead of faust-rs's diagnostics (`file:1:15: error [FRS-EVAL-0002] ...` with the
    source excerpt and notes).
  - 14 runs in `--double` that print a control's value or step: faust-rs keeps
    control zones in single precision even in a double program, faustwasm's
    `-double` makes them double, so a step of 0.01 lists as `0.01` instead of
    `0.009999999776482582`, and `--check width` measures slightly different gaps.
  - 3 `--freqresp` runs whose numbers differ at the level of rounding noise (a
    stop band at -340 dB instead of -327 dB, a deviation of 1.3e-6 instead of
    1.7e-6 in single precision).
  - 15 runs where clap's text differs: `--help`, `--version`, the `Usage:` line of
    a usage error, the "did you mean" tip.
  - 1 run with `--engine llvm` (`-v --format json`): not portable.
  - 1 run with `--random` and `--svg`, refused with another status (below).
  - 1 `--timeout` run with `--error-format json`, which is refused.
  - 1 polyphonic render whose effect has more outputs than the voices
    (`poly_widen.dsp`): faustwasm stops on an out-of-bounds memory access.
- `--cache` is an option of the two ports on libfaust: faust-rs has none.
- `--svg` with `--non-finite` or `--repeat` is refused with exit status 1, as
  this port refuses the other options of a render beside `--svg`; faust-rs's
  clap refuses them as usage errors (status 2).

**Polyphony is faustwasm's.** `--nvoices` compiles the voices and the effect
as faustwasm's polyphonic factories and renders them with
`FaustPolyWebAudioDsp`, whose `compute` takes the notes and writes as timed
events: the block grid of `--block` frames is kept and a block is cut at its
events, so a note lands on its exact frame. The allocation, the stealing (the
voice allocated longest ago, on one clock for the instrument, as `poly-dsp.h`),
the crossfade of a stolen voice over the next block (faded out, then in), and
the release of a voice at the end of a block on its loudest slice are
faustwasm's. faust-rs renders the same way since `d1cd32ad`, sample for sample
up to the rounding of `Math`. Before, this package ported an older
`poly-dsp.h` (`src/poly.ts`): the date was counted per voice, a stolen voice
only faded out, and the grid restarted at each event. `--voice-stop-level`
must be in ]0, 0.01], as faustwasm requires. A voice with inputs that is stolen
reads the second half of the block's inputs on its second half, from faustwasm
0.24.0 on (0.23.3 gave it the first half twice). This package requires 0.25.6.

**Mono renders keep the grid of blocks.** A plain render goes through
faustwasm's `FaustOfflineProcessor`, which keeps the grid of `--block` frames
and cuts a block at an `--at` write; the bargraphs are read at the end of
each block, and the last block renders the frames left. faust-rs renders the
same way since `2073d630`. `--time` still differs in
what it times: here the whole host callback (the copies of the inputs and
outputs, the first call's set-up), in faust-rs the JIT's `compute` alone, on
another engine.

**Time invariance over long shifts.** One shift of 37 frames (a quarter of
the window when it is shorter) does not see a slow modulation move, least of
all near its peak or its trough: a lowpass swept by a 0.5 Hz LFO, measured
after half a second of `--settle` at 48 kHz, passed as linear and
time-invariant. Both probes (faust-rs since `b2f9a5b0`) check time invariance
again with two long shifts, 23.71 % and 41.29 % of the window (non-round
fractions, so that common LFO rates come back to another phase), the ones
longer than the short shift, after the three checks. A refusal by a long shift
adds the line `a shift of 37 frames did not see it change`; the JSON
`linearity` object gains `long_shifts` and `time_invariance_long` (the largest
deviation over them). The text output of a program that passes is unchanged.
A `/usr/local/bin/faustprobe` built before that commit lacks them.

A bound or a step of more than six digits (`615.0004`) reaches the probe with six: the JSON
of a WebAssembly module, where the controls are read, writes no more. `--list-params`, the
ranges `--set` is checked against and the draws of `--random` have the rounded value; with
six digits or fewer, a seed gives the points of faust-rs's probe.

Why numbers differ in their last digits:

- The WebAssembly module imports `sin`, `cos`, `pow`, `exp`... from JavaScript's
  `Math`, which may round the last bit differently from the C library faust-rs
  calls; libfaust and faust-rs's front end may also order a few floating-point
  operations differently.
- The probe's own arithmetic follows faust-rs's: the sum of squares is a fused
  multiply-add, emulated exactly in JavaScript.

## How it drives faustwasm

The probe renders with faustwasm's own renderers, through its public pieces:

- `FaustCompiler.createMonoDSPFactory` compiles. The source's directory and
  every `-I` directory are copied into libfaust's virtual file system, so
  `import` and `library` resolve.
- `FaustWasmInstantiator.createSyncMonoDSPInstance` instantiates, and a
  `FaustMonoWebAudioDsp` wrapped in a `FaustOfflineProcessor` renders:
  `render(inputs, length, { events, onBlock })` (faustwasm 0.24.0), with
  buffers in the program's width (`Float64Array` in `-double`). The block is
  fixed when the probe is made (`Probe.instantiate(factory, sr, block)`).
- `--at` writes are timed events: faustwasm cuts the block they fall in, so
  they land on their exact frame without moving the grid of blocks. Writes at
  or past the end of the render are not applied.
- `onBlock` gives each block's outputs; bargraphs are read there, at the end
  of the block, with `getParamValue`. Controls are written with
  `setParamValue` on the instance.
- A long render is handed to `render` by chunks of whole blocks (about 65536
  frames), which continue one another: `render` keeps the whole of its inputs
  and outputs, which a render of millions of frames would not afford.
- Polyphony is faustwasm's own: `createPolyDSPFactory` for the voices and the
  effect, the internal mixer module, `createSyncPolyDSPInstance` and
  `FaustPolyWebAudioDsp`, whose `compute` takes the notes and writes as timed
  events (`FaustTimedEvent`) and the frames of the last block. The program's own `effect` is
  compiled by wrapping the source in `environment{...}`, as faust-rs does.
- Soundfiles get faust-rs's fixture (`sin(part + chan + 2πi/4096)`), given to
  faustwasm as its soundfile data: `Float64Array` samples in `-double`, which
  faustwasm's loader copies unrounded (`AudioData`, faustwasm 0.24.1).
- MIDI metadata play no part in a render, but faustwasm reads them when it makes
  the DSP: a number above 127 (`[midi:ctrl 200]`), which MIDI does not have, kept
  the program from rendering until faustwasm 0.25.6.
- `--check determinism` clears faustwasm's static factory cache
  (`FaustCompiler.gFactories`) to get a real second compilation, and compares
  the WebAssembly bytes.
- emscripten's `Aborted(...)` notice, printed beside every libfaust compile
  error, is filtered out.

## Proposals for faustwasm and libfaust

What would let this package drop its workarounds, or reach the parts that are
not portable. The first two are in faustwasm 0.24.0:

1. **An offline renderer with double buffers and timed events.** For example
   `FaustOfflineProcessor.render(inputs, frames, { events, blockSize, onBlock })`:
   - `Float64Array` buffers in `-double`;
   - sample-accurate control changes;
   - a per-block callback to read bargraphs.

   Done in faustwasm 0.24.0: `FaustOfflineProcessor.render(inputs, length,
   { events, onBlock })`, which the mono probe uses. faustwasm 0.24.1 ends a
   render on its last frame (`compute` takes a `count`), grows the memory for
   its buffers, takes `Float64Array` soundfile data and keeps its diagnostics
   behind `FaustBaseWebAudioDsp.gDebug`.
2. **An offline polyphonic renderer.** Done: faustwasm's
   `FaustPolyWebAudioDsp` renders offline, with timed `keyOn`/`keyOff`, and the
   probe uses it, which replaced the port in `src/poly.ts`. faustwasm 0.24.0
   also fixes the inputs of a stolen voice (above).
3. **A documented memory layout.** No longer needed: the probe lets
   faustwasm lay its buffers out.
4. **Control of the factory cache.** `FaustCompiler.gFactories` is static and
   private: an option to bypass or clear it (needed for a real second
   compilation).
5. **Structured diagnostics.** libfaust's errors are one string. A JSON error
   (file, line, column, code, message, notes) from libfaust would make
   `--error-format json` portable; machine-applicable fixes would need libfaust
   itself to produce them.
6. **Quiet failures.** libfaust compiled without exception catching makes
   emscripten print `Aborted(...)` on every compile error; building with
   `-sEXCEPTION_CATCHING_ALLOWED` for the compile entry points, or routing
   `printErr` to a hook, would end the noise.
7. **libm-equivalent math.** The module's `sin`/`cos`/`pow` imports are
   JavaScript's. An option to import a correctly rounded or libm-compatible
   implementation would make renders bit-comparable with native backends.
8. **Single-precision control zones in `-double`.** An option (or the C++
   backends' behaviour, if that is what faust-rs follows) to keep `FAUSTFLOAT`
   zones in `float` while computing in double, so that control values match
   native builds.
9. **`ondemand` / `upsampling` / `downsampling`** and **`fad` / `rad`**: these
   are faust-rs language extensions. Until libfaust has them, programs that use
   them, `--train` and `--fd-check` stay with faust-rs.

## Tests

- `npm test` builds and runs:
  - `test/unit.test.mjs`: number formats, BS.1770 on reference signals (997 Hz
    at 0 dBFS reads -3.01 LUFS; -20 dBFS stereo reads -20 LUFS; loudness range of
    two levels 10 dB apart), true peak, roughness (the reference tone, steady
    sines, the measurements of Fastl & Zwicker), sharpness (the 41 sounds of
    DIN 45692), pitch and clarity (detuned tones, an octave above, noise,
    silence), third-octave bands, decays, clicks, noise, vibrato and tremolo made to
    be known, the stretches and extremes of `--describe-every`, parsers, audio files, the passes of
    `--repeat` (fastest, median, spread), `--non-finite` and `--repeat` read,
    the segments of `--segment`.
  - `test/freqresp.test.mjs`: the long shifts of the time-invariance check; a
    lowpass swept by a slow LFO caught at its peak (`test/dsp/slow_lfo.dsp`) is
    refused; a linear filter passes and reports them.
  - `test/options.test.mjs`: what cannot be compared with faust-rs byte for
    byte: the `provenance` of every JSON document and of `-v --format json`,
    the passes of `--time --repeat` (the reported time is the fastest; the
    samples are those of a render without it), the refusals of `--repeat`,
    `--non-finite` and the descriptors of bands, clicks, noise and modulations;
    and `measure()` with `describePitch`, `describeEvery` and `describeOutputs`,
    against the command; a point of a sweep that does not read the `rwtable`
    the one before it wrote (`test/dsp/table.dsp`); a control mapped to a MIDI
    number above 127 (`test/dsp/midi_high.dsp`); the points of `--random`,
    and a point of a compared sweep against the same setting alone.
  - `test/timeout.test.mjs`: `--timeout`, on programs that do not end
    (`test/dsp/endless*.dsp`): each program of a command is stopped, in the
    evaluation or after it, with the whole report in a pipe; a render longer than
    the limit is not; a run within its limit is the run without the option.
  - `test/cache.test.mjs`: `--cache`: what is read back and what is compiled
    again (a changed source, option or library, a library that is now found
    first, a damaged entry), the same output in every mode with an empty cache,
    a full one and none.
  - `test/rust.test.mjs`: 175 commands run by both probes (oscillators, filters
    with `--freqresp`, envelopes, roughness, sharpness, pitch, bands,
    decays, clicks, noise, vibrato and tremolo with `--describe`, `--describe-every`,
    `--describe-outputs`, `--describe-tolerance`, LUFS, polyphonic notes and chords, `--eval`, `--non-finite report`,
    `--list-params --format json`, `--check reinit`, `--tolerance-db`,
    `--segment`, `--timeout`, `--compare` at the points of a sweep, `--random`,
    `--change-at`, errors), compared number by number, the `provenance` objects
    left out.
    faust-rs's probe is looked up as `FAUSTPROBE_RUST`, then
    `/usr/local/bin/faustprobe`, then `faustprobe` on the PATH; the C++ port,
    installed under the same name, is not taken for it. Without one these cases
    are skipped. A build that
    predates the BS.1770 descriptors skips the LUFS cases, one that predates
    `--non-finite`, `--repeat` and the provenance skips theirs, one that
    predates `--check reinit`, `--tolerance-db` and `--segment` too, one that
    predates `--random`, `--change-at` and `rms_db` too, one that leaves
    the `rwtable`s as the last render wrote them too, and one that
    predates `roughness`, `sharpness` and `--describe-spl`, `pitch`, `clarity`,
    `--describe-pitch` and `--describe-every`, or `band`, `t60`, `click`, `noise`,
    `vibrato` and `tremolo`, or `--timeout`, or `--describe-outputs`,
    `--describe-tolerance` and the bands `LO-HI`.
- `node tools/snapshots.mjs [FAUST_RS_DIR]` replays faust-rs's snapshot corpus
  and sorts the runs (`--show` writes the differing recordings, `--json` writes a
  report).

The test programs in `test/dsp/` are written for this package and need no
library, except `adsr.dsp` and `slow_lfo.dsp` (`stdfaust.lib`).

## License

MIT: see [LICENSE](LICENSE). It depends on [faustwasm](https://github.com/grame-cncm/faustwasm), which is LGPL-2.1.
