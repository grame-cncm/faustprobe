// This port against faust-rs's faustprobe on the same commands: the same
// text, the same exit status, and numbers within a tolerance that says why
// they may differ. Skipped when faust-rs's probe is not installed.
//
// Why numbers differ at all: the WebAssembly module imports its math
// functions (sin, cos, pow, exp...) from JavaScript's `Math`, which may round
// the last bit differently from the C library faust-rs calls; libfaust and
// faust-rs's front end may order a few floating-point operations differently.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NO_RUST, RUST, command, ts, rust, close } from './helpers.mjs';

const d = (f) => `test/dsp/${f}`;
process.chdir(new URL('..', import.meta.url).pathname);

const KNOBS = ['--double', '-n', '8', '--in', 'dc', '--compare', d('knobs_latch.dsp')];

/** [name, args, tolerance]: rel and abs gaps accepted on every number. */
const CASES = [
    ['osc dump, double', ['--double', '-n', '64', d('osc.dsp')], { rel: 1e-12, abs: 1e-14 }],
    ['osc dump, single', ['-n', '64', d('osc.dsp')], { rel: 1e-6, abs: 1e-7 }],
    ['osc --at and --every', ['--double', '-n', '200', '--every', '20', '--at', '100', 'freq=880', d('osc.dsp')], { rel: 1e-12, abs: 1e-14 }],
    ['osc --sweep --reduce f0', ['--double', '-n', '8192', '--skip', '1024', '--sweep', 'freq=110,440,1760', '--reduce', 'f0', d('osc.dsp')], { rel: 1e-9 }],
    ['osc --reduce sfdr', ['--double', '-n', '8192', '--quiet', '--reduce', 'sfdr', d('osc.dsp')], { rel: 1e-6 }],
    ['osc --points', ['--double', '-n', '2048', '--points', d('points.csv'), d('osc.dsp')], { rel: 1e-9 }],
    ['a table written by the point before', ['--double', '-n', '400', '--in', 'white:1', '--points', d('table_points.csv'), '--reduce', 'rms', d('table.dsp')], { rel: 1e-12, table: true }],
    ['a table written by the point before, --nvoices', ['--double', '--nvoices', '2', '--note', '60@0', '-n', '400', '--in', 'white:1', '--points', d('table_points.csv'), '--reduce', 'rms', d('table.dsp')], { rel: 1e-12, table: true }],
    ['--check reset, a written table', ['--double', '--quiet', '-n', '400', '--in', 'white:1', '--check', 'reset', d('table.dsp')], { rel: 1e-12, table: true }],
    ['osc --format json', ['--double', '-n', '512', '--format', 'json', '--set', 'gain=0.25', d('osc.dsp')], { rel: 1e-9 }],
    ['filt --list-params, single', ['--list-params', d('filt.dsp')], { rel: 0 }],
    ['filt --freqresp', ['--double', '-n', '4096', '--freqresp', '24:20:10000', d('filt.dsp')], { rel: 1e-9, abs: 1e-9 }],
    ['filt --freqresp --sweep', ['--double', '-n', '4096', '--freqresp', '8:100:8000', '--sweep', 'cutoff=500,2000', '--sweep', 'q=0.707,4', d('filt.dsp')], { rel: 1e-9, abs: 1e-9 }],
    ['filt --bargraphs', ['--double', '-n', '256', '--every', '32', '--in', 'white:3', '--bargraphs', d('filt.dsp')], { rel: 1e-12, abs: 1e-14 }],
    ['filt --check block,reset', ['--double', '-n', '2048', '--quiet', '--in', 'white', '--check', 'block', '--check', 'reset', d('filt.dsp')], { rel: 1e-9 }],
    ['filt --protocol impulse-test', ['--protocol', 'impulse-test', '-n', '256', d('filt.dsp')], { rel: 0, abs: 1e-6 }],
    ['decay --describe', ['--double', '-n', '44100', '--quiet', '--describe', 'loudness,attack,decay,decay:20,centroid,width', d('decay.dsp')], { rel: 1e-9 }],
    ['adsr (stdfaust) --describe', ['--double', '-n', '44100', '--quiet', '--in', 'zero', '--at', '441', 'gate=1', '--at', '22050', 'gate=0', '--describe', 'attack,sustain:0.2..0.4,decay', d('adsr.dsp')], { rel: 1e-6 }],
    ['tone LUFS, EBU R 128', ['--double', '--sr', '48000', '-n', '480000', '--quiet', '--set', 'level=-20', '--describe', 'lufs,lufs-momentary,lufs-short,lra,sample-peak,true-peak', d('tone.dsp')], { rel: 1e-9 }],
    ['roughness and sharpness', ['--double', '-n', '17640', '--in', 'zero', '--sweep', 'fm=4,30,70,150,500', '--describe', 'roughness,roughness:0.1..0.35,sharpness', d('am.dsp')], { rel: 1e-9 }],
    ['roughness and sharpness, 48 kHz, pure sines', ['--double', '--sr', '48000', '-n', '9600', '--in', 'zero', '--set', 'depth=0', '--sweep', 'fc=100,1000,6000', '--sweep', 'level=-34,-14', '--describe', 'roughness,sharpness', d('am.dsp')], { rel: 1e-9, abs: 1e-12 }],
    ['roughness and sharpness of noise, 96 kHz', ['--double', '--sr', '96000', '-n', '38400', '--quiet', '--in', 'white:3', '--set', 'cutoff=5000', '--describe', 'roughness,sharpness', d('filt.dsp')], { rel: 1e-9 }],
    ['--describe-spl, JSON', ['--double', '-n', '8820', '--in', 'zero', '--format', 'json', '--describe', 'roughness,sharpness', '--describe-spl', '114', d('am.dsp')], { rel: 1e-9, abs: 1e-12 }],
    ['roughness and sharpness of silence', ['--double', '-n', '8820', '--quiet', '--in', 'zero', '--describe', 'roughness,sharpness', d('thru.dsp')], { rel: 0 }],
    ['a stretch shorter than a frame', ['--double', '-n', '8819', '--describe', 'roughness', d('am.dsp')], { rel: 0 }],
    ['--describe-spl without roughness or sharpness', ['--describe', 'loudness', '--describe-spl', '80', d('am.dsp')], { rel: 0 }],
    ['pitch and clarity against a frequency', ['--double', '-n', '8820', '--quiet', '--in', 'zero', '--describe', 'pitch,clarity,pitch:0.05..0.15', '--describe-pitch', '4.4e2', d('note.dsp')], { rel: 1e-9, pitch: true }],
    ['pitch against a MIDI key swept, single', ['-n', '8820', '--in', 'zero', '--sweep', 'key=28,45,69,96', '--describe', 'pitch,clarity', '--describe-pitch', 'key', d('note.dsp')], { rel: 1e-6, pitch: true }],
    ['pitch an octave above, 96 kHz', ['--double', '--sr', '96000', '-n', '9600', '--quiet', '--in', 'zero', '--set', 'cents=1190', '--describe', 'pitch,clarity', '--describe-pitch', 'midi:key', d('note.dsp')], { rel: 1e-9, pitch: true }],
    ['pitch of noise and of silence', ['--double', '-n', '8820', '--in', 'white:3', '--sweep', 'gain=0,1', '--describe', 'pitch,clarity', '--describe-pitch', '440', d('meter.dsp')], { rel: 1e-9, pitch: true }],
    ['--describe-every, --at and --skip', ['--double', '-n', '22050', '--skip', '1000', '--quiet', '--in', 'zero', '--set', 'key=60', '--at', '500', 'key=62', '--at', '9000', 'key=67', '--at', '15000', 'cents=17', '--describe', 'pitch:0.05..0.45,clarity,loudness,centroid,width,sample-peak,lufs-momentary,attack', '--describe-pitch', 'key', '--describe-every', '0.05', d('note.dsp')], { rel: 1e-9, pitch: true }],
    ['--describe-every shorter than a frame of roughness', ['--double', '-n', '17640', '--quiet', '--in', 'zero', '--at', '8820', 'fm=150', '--describe', 'roughness,sharpness:0.1..0.35', '--describe-every', '0.03', d('am.dsp')], { rel: 1e-9, pitch: true }],
    ['--describe-every --sweep', ['--double', '-n', '8820', '--in', 'zero', '--at', '4410', 'cents=12', '--sweep', 'key=57,69', '--describe', 'pitch,attack,loudness', '--describe-pitch', 'key', '--describe-every', '0.04', d('note.dsp')], { rel: 1e-9, pitch: true }],
    ['--describe-every --sweep, stretches without a value', ['--double', '-n', '8820', '--in', 'zero', '--at', '4410', 'cents=-300', '--sweep', 'pan=0,0.5', '--describe', 'pitch,clarity,width', '--describe-pitch', '440', '--describe-every', '0.05', d('note.dsp')], { rel: 1e-9, abs: 1e-9, pitch: true }],
    ['--describe-every, JSON', ['--double', '-n', '8820', '--in', 'zero', '--at', '4410', 'cents=-300', '--format', 'json', '--describe', 'pitch:0.05..0.2,loudness', '--describe-pitch', '440', '--describe-every', '0.05', d('note.dsp')], { rel: 1e-9, pitch: true }],
    ['--describe-every --nvoices', ['--double', '--nvoices', '2', '-n', '8820', '--quiet', '--note', '69@0..6000', '--describe', 'pitch,loudness', '--describe-pitch', '435', '--describe-every', '0.05', d('synth.dsp')], { rel: 1e-9, pitch: true }],
    ['--describe-every --nvoices --sweep, JSON', ['--double', '--nvoices', '2', '-n', '8820', '--format', 'json', '--note', '69@0', '--sweep', 'gain=0.25,0.5', '--describe', 'pitch', '--describe-pitch', '435', '--describe-every', '0.1', d('synth.dsp')], { rel: 1e-9, pitch: true }],
    ['pitch without --describe-pitch', ['--describe', 'loudness,pitch:0..0.1', d('note.dsp')], { rel: 0, pitch: true }],
    ['--describe-outputs each', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--describe', 'loudness,decay,centroid,width,sample-peak', '--describe-outputs', 'each', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-outputs each --describe-every', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--describe', 'band:1000,centroid,width', '--describe-outputs', 'each', '--describe-every', '0.1', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-outputs each --sweep', ['--double', '-n', '8820', '--in', 'zero', '--sweep', 'turn=-1,0,1', '--describe', 'loudness,decay,width', '--describe-outputs', 'each', '--describe-every', '0.1', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-outputs each, JSON', ['--double', '-n', '8820', '--in', 'zero', '--format', 'json', '--describe', 'loudness,width', '--describe-outputs', 'each', '--describe-every', '0.1', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-outputs each --nvoices', ['--double', '--nvoices', '2', '-n', '8820', '--quiet', '--note', '69@0', '--describe', 'loudness,sample-peak', '--describe-outputs', 'each', d('synth.dsp')], { rel: 1e-9, outputs: true }],
    ['a mid that cancels', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--set', 'turn=-1', '--describe', 'loudness', d('pair.dsp')], { rel: 1e-9, outputs: true }],
    ['--compare --describe', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--compare', d('pair.dsp'), '--set-b', 'turn=1', '--describe', 'band:1000,centroid,decay,sample-peak', '--describe-outputs', 'each', '--describe-every', '0.1', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-tolerance', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--compare', d('pair.dsp'), '--set-b', 'turn=0.001', '--describe', 'band:1000,centroid,loudness', '--describe-tolerance', '0.2,centroid=1%,loudness=0.01', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-tolerance --tolerance-db', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--compare', d('pair.dsp'), '--set-b', 'turn=0.001', '--describe', 'band:1000', '--describe-tolerance', 'band=0.2', '--tolerance-db', '-60', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-floor', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--compare', d('pair.dsp'), '--set-b', 'turn=1', '--describe', 'band:3150', '--describe-floor', '100', '--describe-tolerance', '0.2', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-tolerance --compare-outputs', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--compare', d('pair.dsp'), '--set-b', 'turn=1', '--compare-outputs', '0', '--describe', 'loudness,sample-peak', '--describe-outputs', 'each', '--describe-tolerance', '0.2', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-tolerance --sweep', ['--double', '--clamp', '-n', '882', '--compare', d('half_gain.dsp'), '--sweep', 'gain=0.2,0.6,1', '--describe', 'loudness', '--describe-tolerance', '0.2', d('osc.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-tolerance, JSON', ['--double', '-n', '8820', '--in', 'zero', '--compare', d('pair.dsp'), '--set-b', 'turn=1', '--format', 'json', '--describe', 'loudness,centroid,width', '--describe-every', '0.1', '--describe-tolerance', 'centroid=1%,loudness=6', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-tolerance alone', ['--describe', 'loudness', '--describe-tolerance', '0.2', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--describe-tolerance of what is not asked', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--compare', d('pair.dsp'), '--describe', 'loudness', '--describe-tolerance', 'band=0.2', d('pair.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['band LO-HI', ['--double', '-n', '44100', '--quiet', '--in', 'white:1', '--describe', 'band:2000-5000,band:100-10000,band:1000-1010,noise-band:100-8000:0..0.9', '--describe-pitch', '440', d('meter.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['t60:LO-HI', ['--double', '-n', '44100', '--quiet', '--set', 'two=1', '--set', 't60=1', '--describe', 't60:300-600,t60:3000-5000,t60:300-600:0.1..0.9', d('fall.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['--compare --describe t60, in %', ['--double', '-n', '44100', '--quiet', '--compare', d('fall.dsp'), '--set-a', 't60=1', '--set-b', 't60=1.01', '--describe', 't60,band:300-600', '--describe-tolerance', 't60=2%,band:300-600=0.01', d('fall.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['band HI-LO', ['--describe', 'band:5000-2000', d('fall.dsp')], { rel: 1e-9, abs: 1e-9, outputs: true }],
    ['a mid that cancels, --sweep', ['--double', '-n', '8820', '--in', 'zero', '--sweep', 'turn=-1,0,1', '--describe', 'loudness', d('pair.dsp')], { rel: 1e-9, outputs: true }],
    ['a mid that cancels and is not read', ['--double', '-n', '8820', '--in', 'zero', '--quiet', '--set', 'turn=-1', '--describe', 'width,sample-peak', d('pair.dsp')], { rel: 1e-9, outputs: true }],
    ['--describe-pitch without a descriptor that reads it', ['--describe', 'loudness', '--describe-pitch', '440', d('note.dsp')], { rel: 0, more: true }],
    ['--describe-pitch, not a number', ['--describe', 'pitch', '--describe-pitch', '0x10', d('note.dsp')], { rel: 0, pitch: true }],
    ['--describe-pitch, a pitch out of what is followed', ['--describe', 'clarity', '--describe-pitch', 'inf', d('note.dsp')], { rel: 0, pitch: true }],
    ['--describe-pitch, a stretch too short for a pitch', ['--in', 'zero', '--at', '100', 'key=28', '--describe', 'pitch:0..0.05', '--describe-pitch', 'key', d('note.dsp')], { rel: 0, pitch: true }],
    ['--describe-pitch refuses a control with --nvoices', ['--nvoices', '2', '--describe', 'pitch', '--describe-pitch', 'freq', d('synth.dsp')], { rel: 0, pitch: true }],
    ['--describe-every of what is not followed', ['--describe', 'attack,decay,t60', '--describe-every', '0.1', d('note.dsp')], { rel: 0, more: true }],
    ['--describe-every NaN', ['--describe', 'loudness', '--describe-every', 'nan', d('note.dsp')], { rel: 0, pitch: true }],
    ['--describe-every shorter than a sample', ['--describe', 'loudness', '--describe-every', '1e-6', d('note.dsp')], { rel: 0, pitch: true }],
    ['--describe-every longer than the window', ['--describe', 'loudness', '--describe-every', '0.5', d('note.dsp')], { rel: 0, pitch: true }],
    ['--describe-every, a stretch that holds none', ['--describe', 'centroid:0.11..0.19', '--describe-every', '0.1', d('note.dsp')], { rel: 0, pitch: true }],
    ['bands, white noise', ['--double', '--in', 'white:1', '-n', '44100', '--quiet', '--describe', 'bands,band:50,band:16000:0.1..0.9', d('meter.dsp')], { rel: 1e-9, more: true }],
    ['bands of a tone, single', ['--in', 'zero', '-n', '44100', '--quiet', '--describe', 'band:200,band:400', d('wobble.dsp')], { rel: 1e-6, abs: 1e-7, more: true }],
    ['t60, of the sound and of its bands', ['--double', '-n', '44100', '--quiet', '--describe', 't60,t60:1000,t60:1000:0..0.9,t60:100,t60:8000', d('decay.dsp')], { rel: 1e-9, more: true }],
    ['t60 of what does not fall', ['--double', '--in', 'white:1', '-n', '44100', '--quiet', '--describe', 't60,t60:500', d('meter.dsp')], { rel: 1e-9, more: true }],
    ['click, a control written', ['--double', '--in', 'sine:440', '-n', '22050', '--quiet', '--at', '11000', 'gain=0.1', '--at', '18000', 'gain=0.4', '--describe', 'click,click-at,click-at:0..0.2', '--describe-every', '0.1', d('meter.dsp')], { rel: 1e-9, more: true }],
    ['click of noise, 96 kHz', ['--double', '--sr', '96000', '--in', 'white:1', '-n', '48000', '--quiet', '--describe', 'click,click-at', d('meter.dsp')], { rel: 1e-9, abs: 1e-9, more: true }],
    ['noise, white, over the sound and in bands', ['--double', '--in', 'white:1', '-n', '44100', '--quiet', '--describe', 'noise,noise:0.1..0.9,noise-bands', '--describe-pitch', '440', d('meter.dsp')], { rel: 1e-9, more: true }],
    ['noise and modulations of silence', ['--double', '--in', 'zero', '-n', '44100', '--quiet', '--describe', 'noise,noise-band:1000,vibrato,vibrato-rate,tremolo,tremolo-rate,click,click-at,t60,band:100', '--describe-pitch', '440', d('meter.dsp')], { rel: 0, more: true }],
    ['vibrato, tremolo and noise', ['--double', '--in', 'zero', '-n', '88200', '--quiet', '--describe', 'vibrato,vibrato-rate,tremolo,tremolo-rate,noise:0.5..1.5,noise-band:1000', '--describe-pitch', 'freq', d('wobble.dsp')], { rel: 1e-9, more: true }],
    ['vibrato and tremolo, single, 48 kHz', ['--sr', '48000', '--in', 'zero', '-n', '48000', '--quiet', '--describe', 'vibrato,vibrato-rate,tremolo,tremolo-rate', '--describe-pitch', 'freq', d('wobble.dsp')], { rel: 1e-6, abs: 1e-7, more: true }],
    ['vibrato and tremolo, --describe-every and --at', ['--double', '--in', 'zero', '-n', '88200', '--quiet', '--at', '44100', 'depth=50', '--at', '60000', 'freq=247', '--describe', 'vibrato,tremolo-rate,noise', '--describe-pitch', 'freq', '--describe-every', '0.5', d('wobble.dsp')], { rel: 1e-9, more: true }],
    ['vibrato, --sweep', ['--double', '--in', 'zero', '-n', '66150', '--sweep', 'depth=0,40', '--sweep', 'rate=4,7.5', '--describe', 'vibrato-rate,band:200', '--describe-pitch', 'freq', d('wobble.dsp')], { rel: 1e-9, more: true }],
    ['vibrato-rate, tremolo, t60 and click-at, JSON', ['--double', '--in', 'zero', '-n', '66150', '--format', 'json', '--describe', 'vibrato-rate,tremolo,t60:250,click-at', '--describe-pitch', '220', d('wobble.dsp')], { rel: 1e-9, more: true }],
    ['noise --nvoices', ['--double', '--nvoices', '2', '--note', '69@0', '-n', '44100', '--quiet', '--describe', 'noise,band:400,noise-band:4000', '--describe-pitch', '440', d('synth.dsp')], { rel: 1e-9, more: true }],
    ['a band that is none', ['--describe', 'band:1100', d('wobble.dsp')], { rel: 0, more: true }],
    ['noise-band without its band', ['--describe', 'noise-band:0..1', d('wobble.dsp')], { rel: 0, more: true }],
    ['a band given twice', ['--describe', 'bands,band:1e3', d('wobble.dsp')], { rel: 0, more: true }],
    ['a band above half the sample rate', ['--sr', '32000', '--describe', 'band:16000', d('wobble.dsp')], { rel: 0, more: true }],
    ['a window too short for a band', ['-n', '4096', '--describe', 'bands', d('wobble.dsp')], { rel: 0, more: true }],
    ['a window too short for t60', ['-n', '4096', '--describe', 't60', d('wobble.dsp')], { rel: 0, more: true }],
    ['a window too short for click', ['-n', '4096', '--describe', 'click', d('wobble.dsp')], { rel: 0, more: true }],
    ['a window too short for vibrato', ['-n', '22050', '--describe', 'vibrato', '--describe-pitch', '440', d('wobble.dsp')], { rel: 0, more: true }],
    ['a stretch too short for tremolo', ['-n', '44100', '--describe', 'tremolo:0..0.5', d('wobble.dsp')], { rel: 0, more: true }],
    ['vibrato without --describe-pitch', ['-n', '44100', '--describe', 'vibrato', d('wobble.dsp')], { rel: 0, more: true }],
    ['tone LUFS sweep', ['--double', '--sr', '48000', '-n', '96000', '--sweep', 'level=-30,-20,-10', '--describe', 'lufs,true-peak', d('tone.dsp')], { rel: 1e-9 }],
    ['synth --nvoices --list-params', ['--nvoices', '4', '--list-params', d('synth.dsp')], { rel: 0 }],
    ['synth --nvoices notes and chord', ['--double', '--nvoices', '4', '-n', '13230', '--quiet', '--note', '60@0..4410', '--chord', '64,67:100@2205..8820', d('synth.dsp')], { rel: 1e-9 }],
    ['synth --nvoices steals the oldest note', ['--double', '--nvoices', '2', '-n', '30000', '--quiet', '--note', '50@0..2000', '--note', '52@6001..7000', '--chord', '60,64,67:100@12003..25000', d('synth.dsp')], { rel: 1e-9 }],
    ['synth --nvoices odd block, notes off the grid', ['--double', '--nvoices', '2', '--block', '37', '-n', '9000', '--quiet', '--chord', '60,64,67:90@100..5000', '--at', '3001', 'wet=0.2', d('synth.dsp')], { rel: 1e-9 }],
    ['thru --nvoices --in, a voice with an input stolen', ['--double', '--nvoices', '1', '-n', '6000', '--quiet', '--in', 'sine:440', '--note', '60@0..5000', '--note', '64@1000..5000', d('thru.dsp')], { rel: 1e-9 }],
    ['synth --nvoices short last block', ['--double', '--nvoices', '3', '-n', '1001', '--quiet', '--chord', '60,64,67:90@10..700', d('synth.dsp')], { rel: 1e-9 }],
    ['synth --nvoices --sweep', ['--double', '--nvoices', '2', '-n', '4000', '--note', '69@0..2000', '--sweep', 'gain=0.25,0.5', '--sweep', 'wet=0.5,1', '--reduce', 'rms', d('synth.dsp')], { rel: 1e-9 }],
    ['synth --nvoices --format json', ['--double', '--nvoices', '3', '-n', '3000', '--note', '57:64@0..1500', '--format', 'json', '--describe', 'attack', d('synth.dsp')], { rel: 1e-9 }],
    ['meter long render, writes across chunks', ['--double', '-n', '200000', '--in', 'white', '--at', '65536', 'gain=0.9', '--at', '70001', 'gain=0.2', d('meter.dsp')], { rel: 0 }],
    ['meter block larger than the module memory', ['--double', '-n', '300000', '--block', '100000', '--in', 'white', '--at', '150000', 'gain=0.9', d('meter.dsp')], { rel: 0 }],
    ['meter --bargraphs, a write inside a block', ['--double', '-n', '140', '--in', 'sine:1000', '--format', 'csv', '--bargraphs', '--at', '100', 'gain=1', d('meter.dsp')], { rel: 1e-12, grid: true }],
    ['meter, a render that ends inside its last block', ['--double', '-n', '100', '--in', 'sine:1000', d('meter.dsp')], { rel: 1e-12, grid: true }],
    ['soundfile in -double', ['--double', '-n', '300', '--quiet', d('sound.dsp')], { rel: 0 }],
    ['small.lib --eval', ['--double', '-n', '8', '--eval', 'onepole(0.5)', '--eval', 'pair', d('small.lib')], { rel: 1e-12 }],
    ['unknown control', ['--double', '--set', 'nope=1', d('osc.dsp')], { rel: 0 }],
    ['value out of range', ['--double', '--set', 'gain=7', d('osc.dsp')], { rel: 0 }],
    ['clamped value', ['--double', '-n', '16', '--quiet', '--clamp', '--set', 'gain=7', d('osc.dsp')], { rel: 1e-12 }],
    ['non-finite refusal', ['--double', '-n', '64', '--quiet', '--in', 'dc', '--set', 't60=10', '--fail-above', '20', d('decay.dsp')], { rel: 1e-12 }],
    ['freqresp refuses a non-linear program', ['--double', '-n', '1024', '--freqresp', '8', d('synth.dsp')], { rel: 0 }],
    ['--non-finite report, plain render', ['--double', '--quiet', '-n', '64', '--in', 'dc', '--at', '5', 'h=0.5', '--at', '10', 'g=1', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, finite render', ['--double', '--quiet', '-n', '8', '--in', 'dc', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, sweep', ['--double', '-n', '64', '--in', 'dc', '--sweep', 'g=0,1,0.25', '--reduce', 'peak', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, --points', ['--double', '-n', '64', '--in', 'dc', '--points', d('nan_points.csv'), '--at', '20', 'h=2', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, JSON', ['--double', '-n', '64', '--in', 'dc', '--sweep', 'g=0,1', '--at', '10', 'h=0.2', '--format', 'json', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report, a runaway first', ['--double', '--quiet', '-n', '16', '--in', 'dc', '--set', 'g=1', '--fail-above', '0.1', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 1e-12, report: true }],
    ['--non-finite report refuses --nvoices', ['--nvoices', '2', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--non-finite report refuses --check', ['--check', 'reset', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--non-finite report refuses --format ir', ['--format', 'ir', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--non-finite report refuses --freqresp', ['--freqresp', '8', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--protocol impulse-test refuses --non-finite', ['--protocol', 'impulse-test', '--non-finite', 'report', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--list-params --format json', ['--list-params', '--format', 'json', d('filt.dsp')], { rel: 0, report: true }],
    ['--list-params --format json, nan_sqrt', ['--list-params', '--format', 'json', d('nan_sqrt.dsp')], { rel: 0, report: true }],
    ['--nvoices --list-params --format json', ['--nvoices', '4', '--list-params', '--format', 'json', d('synth.dsp')], { rel: 0, report: true }],
    ['-v --format json', ['-v', '--format', 'json'], { rel: 0, report: true }],
    ['--format=json --version', ['--format=json', '--version'], { rel: 0, report: true }],
    ['--repeat 0', ['--time', '--repeat', '0', d('osc.dsp')], { rel: 0, report: true }],
    ['--repeat refuses --sweep', ['--time', '--repeat', '3', '--sweep', 'gain=0.1,0.2', d('osc.dsp')], { rel: 0, report: true }],
    ['--repeat refuses --nvoices', ['--time', '--repeat', '3', '--nvoices', '2', d('synth.dsp')], { rel: 0, report: true }],
    // step 4 of the audit: --check reinit, --tolerance-db, --segment
    ['--check reinit', ['--double', '--quiet', '-n', '512', '--sr', '48000', '--check', 'reinit=44100,192000', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true }],
    ['--check reinit, single', ['--quiet', '-n', '512', '--sr', '48000', '--at', '200', 'freq=880', '--check', 'reinit=96000', d('osc.dsp')], { rel: 1e-6, abs: 1e-7, step4: true }],
    ['--check reinit, JSON', ['--double', '-n', '64', '--format', 'json', '--check', 'reinit=48000', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true }],
    ['--check reinit=0', ['--check', 'reinit=0', d('osc.dsp')], { rel: 0, step4: true }],
    ['--check reinit=x', ['--check', 'reinit=44100,x', d('osc.dsp')], { rel: 0, step4: true }],
    ['--check unknown', ['--check', 'nothing', d('osc.dsp')], { rel: 0, step4: true }],
    // --compare at the points of a sweep, --random, --change-at, rms_db
    ['--compare --sweep', [...KNOBS, '--sweep', 'pan=0,1', '--sweep', 'gain=0.2,0.8', d('knobs.dsp')], { rel: 1e-12, points: true }],
    ['--compare --sweep, within -25 dB', [...KNOBS, '--tolerance-db', '-25', '--sweep', 'pan=0,1', d('knobs.dsp')], { rel: 1e-12, points: true }],
    ['--compare --points --reduce, one output', [...KNOBS, '--compare-outputs', '1', '--points', d('knobs_points.csv'), '--reduce', 'peak', d('knobs.dsp')], { rel: 1e-12, points: true }],
    ['--compare --random --change-at', [...KNOBS, '--random', '6:2', '--change-at', '4', '--set-a', 'mute=0', d('knobs.dsp')], { rel: 1e-12, points: true }],
    ['--compare --sweep --change-at, JSON', [...KNOBS, '--format', 'json', '--sweep', 'gain=0.2,0.8', '--change-at', '4', d('knobs.dsp')], { rel: 1e-12, points: true }],
    ['--compare --sweep, a NaN of the second program', ['--double', '-n', '8', '--compare', d('nan_sqrt.dsp'), '--set-b', 'g=1', '--sweep', 'h=0.5,1', d('nan_sqrt.dsp')], { rel: 0, points: true }],
    ['--random', ['--double', '-n', '64', '--in', 'dc', '--random', '40:18446744073709551615', '--reduce', 'rms', d('filt.dsp')], { rel: 1e-9, points: true }],
    ['--random, nothing to draw', ['--random', '3', '--set', 'freq=440', '--set', 'gain=1', d('osc.dsp')], { rel: 0, points: true }],
    ['--random, no point', ['--random', '0', d('osc.dsp')], { rel: 0, points: true }],
    ['--change-at, a NaN at the change', ['--double', '--quiet', '-n', '64', '--in', 'dc', '--sweep', 'g=0,1', '--change-at', '20', d('nan_sqrt.dsp')], { rel: 0, points: true }],
    ['--change-at beyond the render', ['-n', '8', '--change-at', '8', '--sweep', 'gain=0.2,0.3', d('osc.dsp')], { rel: 0, points: true }],
    ['--tolerance-db within', ['--double', '--quiet', '-n', '64', '--compare', d('osc.dsp'), '--set-b', 'gain=0.5005', '--tolerance-db', '-60', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true, points: true }],
    ['--tolerance-db beyond', ['--double', '--quiet', '-n', '64', '--compare', d('osc.dsp'), '--set-b', 'gain=0.5006', '--tolerance-db=-60', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true, points: true }],
    ['--tolerance-db JSON', ['--double', '-n', '64', '--format', 'json', '--compare', d('osc.dsp'), '--set-b', 'gain=0.5006', '--tolerance-db', '-60', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, step4: true, points: true }],
    ['--tolerance-db identical', ['--double', '--quiet', '-n', '64', '--compare', d('osc.dsp'), '--tolerance-db', '-120', '--format', 'json', d('osc.dsp')], { rel: 0, step4: true, points: true }],
    ['--tolerance-db with --rel-tolerance', ['--compare', d('osc.dsp'), '--tolerance-db', '-60', '--rel-tolerance', '1e-3', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment', ['--double', '--quiet', '-n', '1000', '--sr', '1000', '--in', 'dc', '--segment', '0.3', d('meter.dsp')], { rel: 1e-12, abs: 1e-14, step4: true }],
    ['--segment --skip, JSON', ['--double', '-n', '100', '--skip', '30', '--sr', '1000', '--format', 'json', '--segment', '0.032', d('osc.dsp')], { rel: 1e-9, abs: 1e-14, step4: true }],
    ['--segment non-finite', ['--double', '--quiet', '-n', '64', '--sr', '1000', '--in', 'dc', '--at', '40', 'g=1', '--non-finite', 'report', '--segment', '0.016', d('nan_sqrt.dsp')], { rel: 1e-12, step4: true }],
    ['--segment non-finite, JSON', ['--double', '-n', '64', '--sr', '1000', '--in', 'dc', '--at', '40', 'g=1', '--non-finite', 'report', '--format', 'json', '--segment', '0.016', d('nan_sqrt.dsp')], { rel: 1e-12, step4: true }],
    ['--segment 0', ['--segment', '0', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment shorter than a frame', ['--sr', '1000', '--segment', '0.0001', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment refuses --sweep', ['--segment', '1', '--sweep', 'gain=0.1,0.2', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment refuses --format ir', ['--segment', '1', '--format', 'ir', d('osc.dsp')], { rel: 0, step4: true }],
    ['--segment refuses --nvoices', ['--segment', '1', '--nvoices', '2', d('synth.dsp')], { rel: 0, step4: true }],
    ['--protocol impulse-test refuses --segment', ['--protocol', 'impulse-test', '--segment', '1', d('osc.dsp')], { rel: 0, step4: true }],
    ['--timeout, an endless evaluation', ['--timeout', '1', d('endless.dsp')], { rel: 0, timeout: true }],
    ['-timeout, an endless propagation', ['-timeout', '1', d('endless_propagation.dsp')], { rel: 0, timeout: true }],
    ['--timeout, the OTHER of --compare', ['--timeout', '1', '--compare', d('endless.dsp'), d('osc.dsp')], { rel: 0, timeout: true }],
    ['--timeout, --effect', ['--timeout', '1', '--nvoices', '1', '--effect', d('endless.dsp'), d('thru.dsp')], { rel: 0, timeout: true }],
    ['--timeout, an inline effect', ['--timeout', '1', '--nvoices', '1', d('endless_effect.dsp')], { rel: 0, timeout: true }],
    ['--timeout, --eval', ['--timeout', '1', '--eval', 'process', '--eval', '_', d('endless.dsp')], { rel: 0, timeout: true }],
    ['--timeout, --svg', ['--timeout', '1', '--svg', 'never-written', d('endless.dsp')], { rel: 0, timeout: true }],
    ['--timeout not reached', ['--timeout', '100', '--double', '-n', '64', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, timeout: true }],
    ['--timeout 0', ['--timeout', '0', '--double', '-n', '64', d('osc.dsp')], { rel: 1e-12, abs: 1e-14, timeout: true }],
];

/** Whether faust-rs's probe knows the BS.1770 descriptors (from 0.9.8's later builds). */
const KNOWS_LUFS = RUST !== null && !/unknown descriptor/.test(rust(['-n', '1', '--describe', 'lufs', d('osc.dsp')]).stderr);

/** Whether faust-rs's probe knows roughness, sharpness and --describe-spl (after 0.10.0). */
const KNOWS_ROUGHNESS = RUST !== null && !/unknown descriptor/.test(rust(['-n', '1', '--describe', 'roughness', d('osc.dsp')]).stderr);

/** Whether faust-rs's probe knows pitch, clarity, --describe-pitch and --describe-every (after 0.10.0). */
const KNOWS_PITCH = RUST !== null && rust(['-n', '1', '--quiet', '--describe', 'sample-peak', '--describe-every', '1e-5', d('osc.dsp')]).status !== 2;

/** Whether faust-rs's probe knows the bands, t60, click, noise, vibrato and tremolo (after 0.10.0). */
const KNOWS_MORE = RUST !== null && !/unknown descriptor/.test(rust(['-n', '1', '--describe', 'click', d('osc.dsp')]).stderr);

/**
 * Whether faust-rs's probe renders polyphony as faustwasm does (global
 * allocation date, fade-in, block grid kept): the same faust-rs commit
 * started refusing a stop level above 0.01.
 */
const POLY_AS_FAUSTWASM =
    RUST !== null &&
    /voice stop level must be/.test(rust(['--nvoices', '1', '--voice-stop-level', '0.5', '-n', '1', d('synth.dsp')]).stderr);

/**
 * Whether faust-rs's probe keeps the grid of blocks in a mono render too, a
 * write cutting the block it falls in (faustwasm's FaustOfflineProcessor):
 * 4 frames in blocks of 4 with a write at frame 1 are one block, not two.
 */
const MONO_GRID = RUST !== null && /in 1 block\b/.test(rust(['-n', '4', '--block', '4', '--at', '1', 'gain=1', '--quiet', '--time', d('meter.dsp')]).stdout);

/** Whether faust-rs's probe has the short batch of the audit: --non-finite, --repeat, JSON lists and provenance. */
const KNOWS_REPORT = RUST !== null && rust(['--non-finite', 'report', '-n', '1', '--quiet', d('osc.dsp')]).status === 0;

/** Whether faust-rs's probe has step 4 of the audit: --check reinit, --tolerance-db, --segment. */
const KNOWS_STEP4 = RUST !== null && rust(['-n', '1', '--quiet', '--segment', '1', d('osc.dsp')]).status === 0;

/** Whether faust-rs's probe compares at the points of a sweep: --random, --change-at, rms_db (after 0.10.0). */
const KNOWS_POINTS = RUST !== null && rust(['-n', '1', '--quiet', '--random', '1', d('osc.dsp')]).status === 0;

/** Whether faust-rs's probe knows --timeout (after 0.10.0). */
const KNOWS_TIMEOUT = RUST !== null && rust(['-n', '1', '--quiet', '--timeout', '0', d('osc.dsp')]).status === 0;

/** Whether faust-rs's probe fills the `rwtable`s again at a reset (after 0.10.0). */
const REFILLS_TABLES = RUST !== null && rust(['--quiet', '-n', '400', '--in', 'white:1', '--check', 'reset', d('table.dsp')]).status === 0;

/** Whether faust-rs's probe knows --describe-outputs, --describe-tolerance and the bands LO-HI (after 0.11.0). */
const KNOWS_OUTPUTS =
    RUST !== null && rust(['-n', '441', '--describe-hop', '0.001', '--quiet', '--describe', 'loudness', '--describe-outputs', 'each', d('osc.dsp')]).status === 0;

function skipOf(args, tolerance) {
    if (!RUST) return NO_RUST;
    if (!KNOWS_OUTPUTS && tolerance.outputs) {
        return `${RUST} predates --describe-outputs, --describe-tolerance and the bands LO-HI: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!REFILLS_TABLES && tolerance.table) {
        return `${RUST} leaves the rwtables as the last render wrote them: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_POINTS && tolerance.points) {
        return `${RUST} predates --random, --change-at and rms_db: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_TIMEOUT && tolerance.timeout) {
        return `${RUST} predates --timeout: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_STEP4 && tolerance.step4) {
        return `${RUST} predates --check reinit, --tolerance-db and --segment: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_PITCH && tolerance.pitch) {
        return `${RUST} predates pitch, clarity, --describe-pitch and --describe-every: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_MORE && tolerance.more) {
        return `${RUST} predates band, t60, click, noise, vibrato and tremolo: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_REPORT && tolerance.report) {
        return `${RUST} predates --non-finite, --repeat and the provenance: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!POLY_AS_FAUSTWASM && args.includes('--nvoices') && !args.includes('--list-params')) {
        return `${RUST} predates faust-rs's faustwasm polyphony: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!MONO_GRID && tolerance.grid) {
        return `${RUST} predates faust-rs's grid of blocks in a mono render: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_LUFS && args.some((a) => /lufs|lra|true-peak|sample-peak/.test(a))) {
        return `${RUST} predates the BS.1770 descriptors: set FAUSTPROBE_RUST to a newer build`;
    }
    if (!KNOWS_ROUGHNESS && args.some((a) => /roughness|sharpness|--describe-spl/.test(a))) {
        return `${RUST} predates roughness and sharpness: set FAUSTPROBE_RUST to a newer build`;
    }
    return false;
}

for (const [name, args, tolerance] of CASES) {
    test(name, { skip: skipOf(args, tolerance) }, async () => {
        const want = rust(args);
        const got = await (tolerance.timeout ? command(args) : ts(args));
        assert.equal(got.status, want.status, `exit status\n--- faust-rs stderr\n${want.stderr}\n--- port stderr\n${got.stderr}`);
        for (const stream of ['stdout', 'stderr']) {
            const c = close(want[stream], got[stream], tolerance);
            assert.ok(c.same, `${stream}: ${c.first}`);
        }
    });
}

test('a file written by --out is read back by faust-rs --ref', { skip: RUST ? false : NO_RUST }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faustprobe-'));
    try {
        for (const ext of ['npy', 'wav', 'f64']) {
            const file = path.join(dir, `osc.${ext}`);
            const written = await ts(['--double', '-n', '1024', '--out', file, d('osc.dsp')]);
            assert.equal(written.status, 0, written.stderr);
            const checked = rust(['--double', '-n', '1024', '--quiet', '--ref', file, '--tolerance', '1e-12', d('osc.dsp')]);
            assert.equal(checked.status, 0, `${ext}: ${checked.stderr}`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
