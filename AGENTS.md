# AGENTS.md

Notes for coding agents working on `@grame/faustprobe`. The user-facing
documentation is [README.md](README.md); read it before changing behaviour.

## What this is

A TypeScript port of `faustprobe`, the offline probe of
[faust-rs](https://github.com/grame-cncm/faust-rs) (`crates/cranelift-ffi`),
running on [faustwasm](https://github.com/grame-cncm/faustwasm) (libfaust in
WebAssembly). It compiles a Faust DSP, sets its controls, renders it offline and
reports samples, statistics, sweeps, descriptors, BS.1770 loudness, frequency
responses, comparisons and polyphonic renders.

**faust-rs's probe is the reference.** Option names, messages, streams (stdout
vs stderr), number formatting and JSON schema follow it wherever libfaust
allows. A difference from faust-rs is either a bug or a documented limitation
(README, "Differences from faust-rs's probe").

**The three implementations change together**, so that the tools do not
drift apart: faust-rs's probe, the C++ port in the Faust repository
([grame-cncm/faust](https://github.com/grame-cncm/faust), `tools/faustprobe`,
libfaust and the LLVM JIT) and this one.

- Any change to what the tool does (an option, a mode, a message, the text or
  JSON output, an exit status, a default) is made in the three in the same
  batch of work, faust-rs first. A command must give the same result whichever
  implementation runs it, and a script written against one must work against
  the others.
- A fix of a behaviour the three share is checked in the other two, and made
  there too if they have the same fault.
- `--cache` is in the two ports on libfaust only: the Cranelift JIT of
  faust-rs cannot give its code back. It changes nothing of what is printed.
- A change that stays in this port alone is a refactoring that leaves the
  output unchanged, a fix of a fault only this port has, or a limitation of
  faustwasm, listed in the README's differences.

## Layout

- `src/index.ts`: the browser-safe library. Nothing under `src/` except
  `src/node/` may import a `node:` module or touch a file system; file access
  goes through `CliIO`.
- `src/node/`: the Node entry point (`@grame/faustprobe/node`): loads libfaust
  from the faustwasm package, real file system, `main()` for the command.
  Under `--timeout`, `main()` runs the command in a worker thread (`worker.ts`)
  and holds the timer itself (`timeout.ts`): libfaust blocks its thread, and a
  worker cannot end the process. `CliIO.watchCompilation` is the seam.
  `cache.ts` holds the programs of `--cache`, behind `CliIO.openCache`
  (`src/cache.ts`): a change of what decides the compiled program must change
  its key.
- `bin/faustprobe.js`: the command; runs `dist/node/cli.js`.
- `src/cli.ts`: every mode of the command (`runCli(argv, compiler, io)`).
- `src/args.ts`: option parsing, `HELP`, `NOT_PORTABLE` (options refused with
  their reason: `--train`, `--fd-check`, `--error-format json`, `--engine`...).
- `src/engine.ts`: `ProbeCompiler`, `Probe` (mono, via faustwasm's
  `FaustOfflineProcessor`), `PolyProbe` (via `FaustPolyWebAudioDsp`).
- Measures: `render.ts` (inputs, statistics), `describe.ts`, `bs1770.ts`,
  `roughness.ts` and `sharpness.ts` (on `psychoacoustics.ts`), `pitch.ts`,
  `bands.ts`, `clicks.ts`, `noise.ts` and `modulation.ts` (both on `pitch.ts`),
  `spectrum.ts`, `freqresp.ts`, `compare.ts`, `measure.ts`, `timing.ts`.
- `number.ts`: Rust-compatible number printing (shortest round-trip, `1.0`,
  `1e-5`, sorted-key JSON). Use it for every number the command prints.
- `measure-api.ts`: the high-level `measure()` and `runInMemory()`.
- `version.ts`: `VERSION`.
- `dist/` is generated (`tsc`) and git-ignored: never edit it.

## Build and test

```bash
npm install     # also builds dist/ (prepare)
npm run build   # tsc
npm test        # build + node --test test/*.test.mjs
```

- `test/unit.test.mjs`: formats, BS.1770 reference signals, roughness and
  sharpness against published values, pitch and clarity, bands, decays, clicks,
  noise, vibrato and tremolo made to be known, the stretches of
  `--describe-every`, parsers, audio files.
- `test/freqresp.test.mjs`: the long-shift time-invariance check.
- `test/timeout.test.mjs`: `--timeout`, by the command run as a process (the
  other tests run `runCli` in-process, where it is refused).
- `test/cache.test.mjs`: `--cache`, what is read back and what is compiled again.
- `test/rust.test.mjs`: the same commands run by this port and by faust-rs's
  probe (`FAUSTPROBE_RUST`, else `/usr/local/bin/faustprobe`, else `PATH`),
  compared number by number with a per-case tolerance. Skipped when faust-rs's
  probe is missing, or when the one found is the C++ port; some cases skip against older builds. Add a case here when
  you port or change a behaviour.
- `node tools/snapshots.mjs FAUST_RS_DIR` replays faust-rs's snapshot corpus
  (`crates/cranelift-ffi/tests/output/expected`) and sorts the runs; use it
  after any change to output formats. Update the figures in the README if they
  move.
- Test programs live in `test/dsp/`; keep them self-contained (no
  `stdfaust.lib`) unless the case needs the library.

Run the CLI from the sources with `node bin/faustprobe.js ...` after a build.

## Conventions

- TypeScript `strict`, ES modules (`NodeNext`): relative imports end in `.js`.
- Four-space indentation, single quotes, as in the existing files.
- Render through faustwasm's own public renderers; do not reimplement what
  faustwasm provides. If faustwasm lacks something, prefer a proposal (README,
  "Proposals for faustwasm and libfaust") over a workaround, and document any
  workaround you add.
- The faustwasm version is pinned exactly in `package.json`; when it changes,
  update `package-lock.json` and the README's mentions of it.
- A version bump touches `package.json`, `package-lock.json`,
  `src/version.ts` and the README's "Status" line together.
- Keep the README in step with the code: the "What is ported" table, the
  differences, the tests section.
- Commit messages: a short imperative summary line, then a body explaining why.
