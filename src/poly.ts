/**
 * The voice allocation of Faust's `poly-dsp.h` (`mydsp_poly`), as ported by
 * faust-rs's probe: free voices first, then the oldest releasing voice, then
 * the oldest playing one (stolen with a legato), reclamation of a releasing
 * voice whose block RMS falls under the stop level.
 */

export const FREE_VOICE = -1;
export const RELEASE_VOICE = -2;
export const LEGATO_VOICE = -3;
/** `poly-dsp.h`'s `VOICE_STOP_LEVEL`: -90 dB. */
export const DEFAULT_VOICE_STOP_LEVEL = 0.00003162;

export function midiToFreq(note: number): number {
    return 440 * Math.pow(2, (note - 69) / 12);
}

export type KeyConversion = 'freq' | 'key';
export type VelConversion = 'gain' | 'velocity';

/** The controls a note writes: `freq`/`key`, `gate`, `gain`/`vel`/`velocity`. */
export interface VoiceControlPaths {
    gate: string[];
    freq: string[];
    gain: string[];
    keyFun: KeyConversion;
    velFun: VelConversion;
}

export function extractPaths(paths: Iterable<string>): VoiceControlPaths {
    const r: VoiceControlPaths = { gate: [], freq: [], gain: [], keyFun: 'freq', velFun: 'gain' };
    for (const p of paths) {
        if (p.endsWith('/gate')) r.gate.push(p);
        else if (p.endsWith('/freq')) {
            r.keyFun = 'freq';
            r.freq.push(p);
        } else if (p.endsWith('/key')) {
            r.keyFun = 'key';
            r.freq.push(p);
        } else if (p.endsWith('/gain')) {
            r.velFun = 'gain';
            r.gain.push(p);
        } else if (p.endsWith('/vel') || p.endsWith('/velocity')) {
            r.velFun = 'velocity';
            r.gain.push(p);
        }
    }
    return r;
}

const convertKey = (f: KeyConversion, pitch: number) => (f === 'freq' ? midiToFreq(pitch) : pitch);
const convertVel = (f: VelConversion, velocity: number) => (f === 'gain' ? velocity / 127 : velocity);

export interface VoiceState {
    curNote: number;
    nextNote: number;
    nextVel: number;
    date: number;
    level: number;
}

export type VoiceWrite = { kind: 'key-on'; freq: number; gain: number } | { kind: 'key-off' };

export class PolyState {
    readonly voices: VoiceState[];

    constructor(n: number) {
        if (n <= 0) throw new Error('a polyphonic bus needs at least one voice');
        this.voices = Array.from({ length: n }, () => ({ curNote: FREE_VOICE, nextNote: -1, nextVel: -1, date: 0, level: 0 }));
    }

    private freeVoice(): { free: boolean; index: number } {
        const free = this.voices.findIndex((v) => v.curNote === FREE_VOICE);
        if (free >= 0) return { free: true, index: free };
        let release: [number, number] | null = null;
        let playing: [number, number] | null = null;
        this.voices.forEach((v, i) => {
            if (v.curNote === RELEASE_VOICE) {
                if (release === null || v.date < release[1]) release = [i, v.date];
            } else if (playing === null || v.date < playing[1]) {
                playing = [i, v.date];
            }
        });
        return { free: false, index: (release ?? playing)![0] };
    }

    private playingVoice(pitch: number): number | null {
        let best: [number, number] | null = null;
        this.voices.forEach((v, i) => {
            const matches = v.curNote === pitch || (v.curNote === LEGATO_VOICE && v.nextNote === pitch);
            if (matches && (best === null || v.date < best[1])) best = [i, v.date];
        });
        return best === null ? null : (best as [number, number])[0];
    }

    keyOn(pitch: number, velocity: number, keyFun: KeyConversion, velFun: VelConversion): [number, VoiceWrite | null] {
        const { free, index } = this.freeVoice();
        const v = this.voices[index];
        v.date += 1;
        if (free) {
            v.curNote = pitch;
            return [index, { kind: 'key-on', freq: convertKey(keyFun, pitch), gain: convertVel(velFun, velocity) }];
        }
        v.curNote = LEGATO_VOICE;
        v.nextNote = pitch;
        v.nextVel = velocity;
        return [index, null];
    }

    keyOff(pitch: number, hard: boolean): [number, VoiceWrite] | null {
        const i = this.playingVoice(pitch);
        if (i === null) return null;
        this.voices[i].curNote = hard ? FREE_VOICE : RELEASE_VOICE;
        return [i, { kind: 'key-off' }];
    }

    applyLegato(voice: number, keyFun: KeyConversion, velFun: VelConversion): VoiceWrite {
        const v = this.voices[voice];
        v.curNote = v.nextNote;
        return { kind: 'key-on', freq: convertKey(keyFun, v.nextNote), gain: convertVel(velFun, v.nextVel) };
    }

    recordLevel(voice: number, level: number, stopLevel: number): void {
        const v = this.voices[voice];
        v.level = level;
        if (v.curNote === RELEASE_VOICE && level < stopLevel) v.curNote = FREE_VOICE;
    }

    activeCount(): number {
        return this.voices.filter((v) => v.curNote !== FREE_VOICE).length;
    }
}

/** Adds a voice's block to the mix and returns its RMS over every channel. */
export function mixCheckVoice(voice: Float64Array[], out: Float64Array[]): number {
    let sumSquares = 0;
    let total = 0;
    voice.forEach((samples, ch) => {
        const o = out[ch];
        for (let i = 0; i < samples.length; i++) {
            sumSquares += samples[i] * samples[i];
            o[i] += samples[i];
        }
        total += samples.length;
    });
    return total === 0 ? 0 : Math.sqrt(sumSquares / total);
}

/** The linear fade of a legato's first half. */
export function fadeOut(buffer: Float64Array[], half: number): void {
    if (half === 0) return;
    const step = 1 / half;
    for (const ch of buffer) {
        let factor = 1;
        for (let i = 0; i < half && i < ch.length; i++) {
            ch[i] *= factor;
            factor -= step;
        }
    }
}
