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

Status: prototype (0.1.0).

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
npm install          # @grame/faustwasm 0.23.3, TypeScript; builds dist/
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
faustprobe --nvoices 8 --note 60@0..22050 --chord 64,67:100@11025..33075 -n 44100 synth.dsp
faustprobe --nvoices 4 --list-params synth.dsp
faustprobe --double --eval 'onepole(0.5)' --eval twice -n 16 my.lib
faustprobe --protocol impulse-test filt.dsp                 # the .ir text of the impulse tests
faustprobe --svg out/ filt.dsp
faustprobe --double --format json --describe attack,decay -n 44100 env.dsp
```

`faustprobe --help` lists every option. Exit status: 0, 1 on an error (the
message on stderr), 2 on a usage error.

Output conventions, as in faust-rs: when rows (a dump, a sweep) own stdout, the
`#` annotations go to stderr; with `--quiet` (or `--out`) they are the output.
Numbers print as Rust prints them (shortest round-trip, `1.0`, `1e-5`), the
JSON has sorted keys and the same schema.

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
| `describe`, `parseDescriptors` | loudness, attack, decay, sustain, centroid, width, lufs, lufs-momentary, lufs-short, lra, sample-peak, true-peak |
| `bs1770`, `spectrum`, `freqresp` | K-weighting, gating, true peak; FFT, f0, SFDR, THD; transfer function from an impulse response and the linearity checks |
| `compare`, `decodeAudio`, `encodeAudio` | sample comparison with tolerances; .wav / .npy / .f64 / .f32 |
| `Schedule`, `parseNote`, `parseChord`, `parseAt`, `parsePoints` | the scheduled events and sweeps |

## What is ported

| Group | Options | Status |
|---|---|---|
| Render | `-n`, `--sr`, `--block`, `--in` (zero, impulse, impulse:CH, dc, white[:SEED], sine:HZ, file:PATH[:CH]), `--skip`, `--every`, `--quiet`, `--precision`, `--format csv\|ir\|json` | ported |
| Controls | `--set`, `--clamp`, `--list-params`, `--at FRAME PATH=VALUE` (sample-accurate) | ported |
| Bargraphs | `--bargraphs`, the `# bargraph` lines | ported (read after every block, as faust-rs) |
| Sweeps | `--sweep` (cartesian), `--points FILE`, `--reduce rms\|peak\|energy\|dc\|f0\|sfdr\|thd`, `--f0` | ported |
| Descriptors | `--describe` (loudness, attack, decay[:DB], sustain:A..B, centroid, width, lufs, lufs-momentary, lufs-short, lra, sample-peak, true-peak), `--describe-hop`, `--describe-fft`, `--lufs-weights` | ported |
| Frequency response | `--freqresp N[:FMIN:FMAX]`, `--settle`, `--linearity-tolerance`, with the homogeneity / time-invariance / superposition checks | ported, with a second time-invariance check over long shifts (below) |
| Verification | `--compare`, `--ref`, `--set-a`, `--set-b`, `--tolerance`, `--rel-tolerance`, `--compare-outputs`, `--check block[=N,..]\|reset\|width\|all` | ported |
| | `--check determinism` | partly: a second compilation (faustwasm's factory cache cleared) rendered by a fresh instance in the same process; faust-rs renders in an independent process |
| Failures | `--fail-above`, the non-finite report with the controls written by then | ported |
| Output | `--out FILE.npy\|.wav\|.f64\|.f32` | ported |
| Polyphony | `--nvoices`, `--note`, `--chord`, `--effect`, `--voice-stop-level`, the program's own `effect` | ported: faustwasm's polyphonic DSP renders them (below) |
| Programs | `--eval EXPR` (repeatable), `-I`, `--process-name` / `-pn` | ported |
| Protocol | `--protocol impulse-test` | ported (with faust-rs's soundfile fixture) |
| Cost | `--time` | ported, but it times the WebAssembly engine of the host, not the Cranelift JIT: the numbers are not comparable with faust-rs's |
| Diagrams | `--svg DIR`, `--fold`, `--fold-complexity`, `--max-name-size`, `--simplify-diagrams`, `--scaled-svg`, `--shadow-blur`, `--draw-route-frame` | partly: libfaust draws the diagrams, its file names (`name-NNN.svg`) differ from faust-rs's |
| Compiler options | `--double`/`--single`, `--mcd`, `--dlt`, `--check-table`, `--ftz`, `--vec`, `--vs`, `--lv`, `--scheduling-strategy` | passed to libfaust |
| | `--color` | accepted, ignored (libfaust's messages have no colors) |
| Differentiation | `--train` and its options (`--loss-lane`, `--grad-lane`, `--optimizer`, `--lr`, `--blocks`, `--reset-per-block`, `--train-verbose`), `--fd-check`, `--fd-step`, `--fd-tolerance`, `--bra-tape` | **not portable**: `fad`/`rad` exist in faust-rs only; refused with the reason |
| Diagnostics | `--error-format json` | **not portable**: libfaust reports errors as one line of text, with no structured report or machine-applicable fixes |
| Engine | `--engine`, `--opt-level` | **not portable**: the engine is the host's WebAssembly runtime |
| Generated code | `--memory-manager`, `--ec`, `--os`, `--table-init`, `--simple-names` | **not portable**: the probe calls `compute` of the standard wasm module only |

## Differences from faust-rs's probe

Measured on faust-rs's own snapshot corpus (371 recorded runs, replayed with
`node tools/snapshots.mjs`) and with `npm test`.

- **191 runs identical** byte for byte, **88 identical but for the last digits**
  (within faust-rs's own cross-platform tolerance, 1e-9 relative / 1e-12
  absolute).
- The 92 others:
  - 44 `--train` / `--fd-check` runs: not portable.
  - 16 programs that use the `upsampling` / `downsampling` primitives, which
    are faust-rs extensions libfaust 2.95.5 does not have.
  - 1 program libfaust refuses (`norm3`: its interval analysis rejects a delay
    faust-rs accepts).
  - 7 compile errors: libfaust's text (`file:LINE : ERROR : undefined symbol : foo`)
    instead of faust-rs's diagnostics (`file:1:15: error [FRS-EVAL-0002] ...` with the
    source excerpt and notes).
  - 12 runs in `--double` that print a control's value or step: faust-rs keeps
    control zones in single precision even in a double program, faustwasm's
    `-double` makes them double, so a step of 0.01 lists as `0.01` instead of
    `0.009999999776482582`, and `--check width` measures slightly different gaps.
  - 3 `--freqresp` runs whose numbers differ at the level of rounding noise (a
    stop band at -340 dB instead of -327 dB, a deviation of 1.3e-6 instead of
    1.7e-6 in single precision).
  - 9 runs where clap's text differs: `--help`, `--version`, the `Usage:` line of
    a usage error, the "did you mean" tip.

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
0.24.0 on, which this package requires (0.23.3 gave it the first half twice).

**Mono renders keep the grid of blocks.** A plain render goes through
faustwasm's `FaustOfflineProcessor`, which keeps the grid of `--block` frames
and cuts a block at an `--at` write; faust-rs restarts its grid at each write.
The samples are the same; three things differ from faust-rs:
- the bargraphs are read at the end of each block of the grid: under
  `--format csv --bargraphs`, the frames of a block cut by a write show the
  value at the end of the whole block, where faust-rs shows it at the write;
- `--time` counts the blocks of the grid (256 frames with a write at frame
  100 are 4 blocks, faust-rs says 5), and times the whole host callback:
  the copies of the inputs and outputs and the first call's set-up are in it;
- when `-n` is not a multiple of `--block`, faustwasm computes the last block
  whole: the bargraphs printed after the render are those of the end of that
  block, on zero input (faust-rs's are those of the last frame).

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
- The probe grows the module's memory before faustwasm lays its buffers out:
  `FaustMonoWebAudioDsp` does not, and a block of 16384 frames on a module
  whose memory is sized for the DSP alone fails with `memory access out of
  bounds`.
- Polyphony is faustwasm's own: `createPolyDSPFactory` for the voices and the
  effect, the internal mixer module, `createSyncPolyDSPInstance` and
  `FaustPolyWebAudioDsp`, whose `compute` takes the notes and writes as timed
  events (`FaustTimedEvent`). Its `keyOn` and `keyOff` log to `console.log`,
  which the probe silences around them. The program's own `effect` is
  compiled by wrapping the source in `environment{...}`, as faust-rs does.
- Soundfiles get faust-rs's fixture (`sin(part + chan + 2πi/4096)`), given to
  faustwasm as its soundfile data: `Float64Array` samples in `-double`, which
  faustwasm's loader copies unrounded although its `AudioData` type says
  `Float32Array`.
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
   { events, onBlock })`, which the mono probe uses. Left to do there:
   - the last block is computed whole: a render of 100 frames in blocks of 64
     computes 128, and the bargraphs and the state after it are those of frame
     127, the input zero-padded. A frame count for the last block (`compute`
     of fewer frames than the buffer) would end it on the last frame;
   - `FaustMonoWebAudioDsp` does not grow the memory for its buffers (above).
2. **An offline polyphonic renderer.** Done: faustwasm's
   `FaustPolyWebAudioDsp` renders offline, with timed `keyOn`/`keyOff`, and the
   probe uses it, which replaced the port in `src/poly.ts`. faustwasm 0.24.0
   also fixes the inputs of a stolen voice (above).
3. **A documented memory layout.** No longer needed by the probe, which lets
   `FaustMonoWebAudioDsp` lay its buffers out; it still grows the memory for
   them (proposal 1).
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
    two levels 10 dB apart), true peak, parsers, audio files.
  - `test/freqresp.test.mjs`: the long shifts of the time-invariance check; a
    lowpass swept by a slow LFO caught at its peak (`test/dsp/slow_lfo.dsp`) is
    refused; a linear filter passes and reports them.
  - `test/rust.test.mjs`: 28 commands run by both probes (oscillators, filters
    with `--freqresp`, envelopes with `--describe`, LUFS, polyphonic notes and
    chords, `--eval`, errors), compared number by number. faust-rs's probe is
    looked up as `FAUSTPROBE_RUST`, then `/usr/local/bin/faustprobe`, then `faustprobe` on the PATH. A build that
    predates the BS.1770 descriptors skips the LUFS cases.
- `node tools/snapshots.mjs [FAUST_RS_DIR]` replays faust-rs's snapshot corpus
  and sorts the runs (`--show` writes the differing recordings, `--json` writes a
  report).

The test programs in `test/dsp/` are written for this package and need no
library, except `adsr.dsp` and `slow_lfo.dsp` (`stdfaust.lib`).

## License

MIT: see [LICENSE](LICENSE). It depends on [faustwasm](https://github.com/grame-cncm/faustwasm), which is LGPL-2.1.
