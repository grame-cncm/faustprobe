/**
 * The soundfile fixture of faust-rs's probe (and of the C++ impulse tests'
 * `TestMemoryReader`): a program that declares `soundfile(...)` reads a
 * structure the host must provide, else its first `compute` dereferences a
 * null pointer. Each declared part holds 2 channels of 4096 samples,
 * `sin(part + chan + 2*pi*i/4096)` at 44100 Hz; the other parts, up to 256,
 * 1024 zeros.
 *
 * The structure is laid out as faustwasm's `Soundfile` lays it out for the
 * WebAssembly backend: four 32-bit pointers (channel table, lengths, sample
 * rates, offsets), then channels, parts and is-double as 32-bit integers;
 * the lengths, rates and offsets are integers of the sample's width.
 */

const SOUND_CHAN = 2;
const SOUND_LENGTH = 4096;
const SOUND_SR = 44100;
const BUFFER_SIZE = 1024;
const MAX_SOUNDFILE_PARTS = 256;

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
 * Writes one fixture per soundfile of the program from byte `start` of the
 * memory, points the DSP's zones at them, and returns the first free byte.
 */
export function installSoundfiles(memory: WebAssembly.Memory, dsp: number, items: SoundfileItem[], sampleSize: number, start: number): number {
    let at = start;
    const align = () => (at = Math.ceil(at / 16) * 16);
    for (const item of items) {
        const parts = Math.min(soundfilePartCount(item.url), MAX_SOUNDFILE_PARTS);
        const total = parts * SOUND_LENGTH + (MAX_SOUNDFILE_PARTS - parts) * BUFFER_SIZE;
        align();
        const struct = at;
        at += 4 * 4 + 3 * 4;
        align();
        const lengths = at;
        at += MAX_SOUNDFILE_PARTS * sampleSize;
        const rates = at;
        at += MAX_SOUNDFILE_PARTS * sampleSize;
        const offsets = at;
        at += MAX_SOUNDFILE_PARTS * sampleSize;
        const table = at;
        at += SOUND_CHAN * 4;
        align();
        const channels: number[] = [];
        for (let c = 0; c < SOUND_CHAN; c++) {
            channels.push(at);
            at += total * sampleSize;
            align();
        }
        const have = memory.buffer.byteLength;
        if (at > have) memory.grow(Math.ceil((at - have) / 65536));
        const heap = memory.buffer;
        const i32 = new Int32Array(heap);
        const ints = sampleSize === 8 ? new BigInt64Array(heap) : i32;
        const setInt = (base: number, k: number, v: number) => {
            if (sampleSize === 8) (ints as BigInt64Array)[(base >> 3) + k] = BigInt(v);
            else (ints as Int32Array)[(base >> 2) + k] = v;
        };
        let offset = 0;
        for (let part = 0; part < MAX_SOUNDFILE_PARTS; part++) {
            const len = part < parts ? SOUND_LENGTH : BUFFER_SIZE;
            setInt(lengths, part, len);
            setInt(rates, part, SOUND_SR);
            setInt(offsets, part, offset);
            offset += len;
        }
        channels.forEach((ptr, chan) => {
            i32[(table >> 2) + chan] = ptr;
            const data = sampleSize === 8 ? new Float64Array(heap, ptr, total) : new Float32Array(heap, ptr, total);
            data.fill(0);
            for (let part = 0; part < parts; part++) {
                for (let s = 0; s < SOUND_LENGTH; s++) {
                    data[part * SOUND_LENGTH + s] = Math.sin(part + chan + (2 * Math.PI * s) / SOUND_LENGTH);
                }
            }
        });
        i32[struct >> 2] = table;
        i32[(struct >> 2) + 1] = lengths;
        i32[(struct >> 2) + 2] = rates;
        i32[(struct >> 2) + 3] = offsets;
        i32[(struct >> 2) + 4] = SOUND_CHAN;
        i32[(struct >> 2) + 5] = parts;
        i32[(struct >> 2) + 6] = sampleSize === 8 ? 1 : 0;
        i32[(dsp + item.index) >> 2] = struct;
    }
    return at;
}

/**
 * The same fixture as faustwasm's soundfile data, for the instruments
 * faustwasm instantiates itself: each part `p` of each soundfile, by its id,
 * 2 channels of 4096 samples `sin(p + chan + 2*pi*i/4096)` at 44100 Hz.
 * faustwasm completes the structure with empty parts. The samples are held
 * in single precision, as faustwasm's `AudioData` holds them.
 */
export function soundfileFixtures(items: SoundfileItem[]): Record<string, { sampleRate: number; audioBuffer: Float32Array[] }> {
    const out: Record<string, { sampleRate: number; audioBuffer: Float32Array[] }> = {};
    for (const item of items) {
        soundfilePartIds(item.url).forEach((id, part) => {
            out[id] ??= {
                sampleRate: SOUND_SR,
                audioBuffer: Array.from({ length: SOUND_CHAN }, (_, chan) =>
                    Float32Array.from({ length: SOUND_LENGTH }, (_, s) => Math.sin(part + chan + (2 * Math.PI * s) / SOUND_LENGTH))
                ),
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
