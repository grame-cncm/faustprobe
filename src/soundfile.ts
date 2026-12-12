/**
 * The soundfile fixture of faust-rs's probe (and of the C++ impulse tests'
 * `TestMemoryReader`): a program that declares `soundfile(...)` reads a
 * structure the host must provide, else its first `compute` dereferences a
 * null pointer. Each declared part holds 2 channels of 4096 samples,
 * `sin(part + chan + 2*pi*i/4096)` at 44100 Hz. faustwasm lays the structure
 * out from the data given here (`soundfileFixtures`).
 */

const SOUND_CHAN = 2;
const SOUND_LENGTH = 4096;
const SOUND_SR = 44100;

/** The number of parts a soundfile URL names (`{'a';'b'}` is two). */
export function soundfilePartCount(url: string): number {
    const trimmed = url.trim();
    const open = trimmed.indexOf('{');
    if (open < 0) return 1;
    const close = trimmed.indexOf('}', open + 1);
    if (close < 0) return 1;
    const count = trimmed
        .slice(open + 1, close)
        .split(';')
        .filter((p) => p.trim().replace(/^'+|'+$/g, '') !== '').length;
    return Math.max(count, 1);
}

interface SoundfileItem {
    url: string;
    index: number;
}

/** The soundfile items of a JSON `ui`. */
export function soundfileItems(ui: unknown[]): SoundfileItem[] {
    const out: SoundfileItem[] = [];
    const visit = (items: any[]) => {
        for (const item of items) {
            if (item.type === 'soundfile') out.push({ url: item.url ?? '', index: item.index });
            if (Array.isArray(item.items)) visit(item.items);
        }
    };
    visit(ui as any[]);
    return out;
}

/**
 * The same fixture as faustwasm's soundfile data, for the instruments
 * faustwasm instantiates itself: each part `p` of each soundfile, by its id,
 * 2 channels of 4096 samples `sin(p + chan + 2*pi*i/4096)` at 44100 Hz.
 * faustwasm completes the structure with empty parts.
 *
 * In the program's width: faustwasm's `AudioData` is typed `Float32Array`,
 * but its loader copies sample by sample into memory of the program's width,
 * so `Float64Array` samples reach a `-double` program unrounded, as faust-rs
 * writes them.
 */
export function soundfileFixtures(
    items: SoundfileItem[],
    double: boolean
): Record<string, { sampleRate: number; audioBuffer: (Float32Array | Float64Array)[] }> {
    const out: Record<string, { sampleRate: number; audioBuffer: (Float32Array | Float64Array)[] }> = {};
    const Sample = double ? Float64Array : Float32Array;
    for (const item of items) {
        soundfilePartIds(item.url).forEach((id, part) => {
            out[id] ??= {
                sampleRate: SOUND_SR,
                audioBuffer: Array.from({ length: SOUND_CHAN }, (_, chan) => {
                    const samples = new Sample(SOUND_LENGTH);
                    for (let s = 0; s < SOUND_LENGTH; s++) samples[s] = Math.sin(part + chan + (2 * Math.PI * s) / SOUND_LENGTH);
                    return samples;
                }),
            };
        });
    }
    return out;
}

/** The part ids of a soundfile URL, as faustwasm splits them (`{'a';'b'}` gives `a`, `b`). */
function soundfilePartIds(url: string): string[] {
    return url
        .replace(/^\{|\}$/g, '')
        .split(';')
        .map((s) => (s.length <= 2 ? '' : s.substring(1, s.length - 1)).trim())
        .filter((s) => s.length > 0);
}
