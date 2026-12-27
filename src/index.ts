/**
 * @grame/faustprobe: offline measures of Faust programs on libfaust
 * (faustwasm), for Node and the browser. Nothing here touches a file system:
 * the `node` entry point (`@grame/faustprobe/node`) loads libfaust and reads
 * files.
 */

export type { CompileRequest, ProgramCache } from './cache.js';
export { ProbeCompiler, Probe, PolyProbe, renderSpec, adaptedEffectSource, bareEffectSource } from './engine.js';
export type { Factory, CompileOptions, RenderSpec, PolyRenderSpec, PolyTarget } from './engine.js';
export { runCli } from './cli.js';
export type { CliIO } from './cli.js';
export { parseArgs, NOT_PORTABLE, UsageError } from './args.js';
export type { Args } from './args.js';
export { ControlMap } from './params.js';
export type { Control, ControlKind } from './params.js';
export { Schedule, parseAt, parseAssignment, parseNote, parseChord, parseAxis, parsePoints, parseRandom, randomPoints, cartesian } from './schedule.js';
export type { Axis, Point, Range, Event } from './schedule.js';
export { parseInput, white, StatsAccumulator, isSilent, firstNonFinite, firstAbove } from './render.js';
export type { InputMode, RenderStats, ChannelStats } from './render.js';
export {
    describe,
    follow,
    parseDescriptors,
    checkDescriptors,
    checkPitch,
    checkEvery,
    stretches,
    extremes,
    missing,
    readsTheMid,
    midCancels,
    descriptorName,
    DEFAULT_DESCRIBE_SETTINGS,
} from './describe.js';
export type { AskedPitch, Descriptor, DescribeSettings, Followed } from './describe.js';
export * as bs1770 from './bs1770.js';
export { roughness } from './roughness.js';
export { sharpness } from './sharpness.js';
export * as pitch from './pitch.js';
export * as bands from './bands.js';
export * as clicks from './clicks.js';
export * as noise from './noise.js';
export * as modulation from './modulation.js';
export * as spectrum from './spectrum.js';
export * as freqresp from './freqresp.js';
export { differenceOf, floorOf, isLevel, limitAround, Tolerances, unitOf } from './likeness.js';
export type { Limit, Unit } from './likeness.js';
export { compare, agrees, firstBeyond } from './compare.js';
export type { Samples, Tolerance, Comparison } from './compare.js';
export { decodeAudio, encodeAudio, formatOf } from './audio.js';
export { EvalProgram } from './eval.js';
export { Measures } from './measure.js';
export type { DescribeOutputs, FollowedValues } from './measure.js';
export { prettyJson, debugF64, displayF64 } from './number.js';
export { VERSION } from './version.js';
export { measure } from './measure-api.js';
export { runInMemory } from './measure-api.js';
export type { MeasureRequest, MeasureResult, CliRun } from './measure-api.js';
