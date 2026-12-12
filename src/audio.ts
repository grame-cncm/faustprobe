/**
 * Encoding and decoding of rendered samples, on byte arrays (no file system):
 * `.npy` (frames x outputs), `.wav` (IEEE float, or PCM when read), raw
 * `.f64` / `.f32` (one channel). What `--out` writes and `--in file:` /
 * `--ref` read.
 */

export type AudioFormat = 'npy' | 'wav' | 'f64' | 'f32';

/** The format a file name's extension names, or null. */
export function formatOf(name: string): AudioFormat | null {
    const dot = name.lastIndexOf('.');
    const ext = dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
    if (ext === 'wav' || ext === 'wave') return 'wav';
    if (ext === 'npy' || ext === 'f64' || ext === 'f32') return ext;
    return null;
}

function extensionOf(name: string): string {
    const dot = name.lastIndexOf('.');
    const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
    return dot > slash ? name.slice(dot + 1).toLowerCase() : '';
}

/** Decoded channels, and the sample rate when the format records one. */
export interface DecodedAudio {
    channels: Float64Array[];
    sampleRate: number | null;
}

/** Decodes a file's bytes by its name's extension. */
export function decodeAudio(name: string, bytes: Uint8Array): DecodedAudio {
    const format = formatOf(name);
    if (format === null) {
        throw new Error(`${name}: unknown audio extension \`${extensionOf(name)}\` (expected .wav, .npy, .f64 or .f32)`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const wrap = (f: () => DecodedAudio) => {
        try {
            return f();
        } catch (e) {
            throw new Error(`${name}: ${(e as Error).message}`);
        }
    };
    switch (format) {
        case 'wav':
            return wrap(() => readWav(bytes, view));
        case 'npy':
            return wrap(() => ({ channels: readNpy(bytes, view), sampleRate: null }));
        case 'f64': {
            const n = Math.floor(bytes.length / 8);
            const out = new Float64Array(n);
            for (let i = 0; i < n; i++) out[i] = view.getFloat64(8 * i, true);
            return { channels: [out], sampleRate: null };
        }
        case 'f32': {
            const n = Math.floor(bytes.length / 4);
            const out = new Float64Array(n);
            for (let i = 0; i < n; i++) out[i] = view.getFloat32(4 * i, true);
            return { channels: [out], sampleRate: null };
        }
    }
}

const ascii = (bytes: Uint8Array, at: number, len: number) => String.fromCharCode(...bytes.subarray(at, at + len));

function readNpy(bytes: Uint8Array, view: DataView): Float64Array[] {
    if (bytes.length < 10 || bytes[0] !== 0x93 || ascii(bytes, 1, 5) !== 'NUMPY') throw new Error('not a NumPy .npy file');
    let headerLen: number;
    let headerAt: number;
    if (bytes[6] === 1) {
        headerLen = view.getUint16(8, true);
        headerAt = 10;
    } else if (bytes[6] === 2 || bytes[6] === 3) {
        if (bytes.length < 12) throw new Error('truncated .npy header');
        headerLen = view.getUint32(8, true);
        headerAt = 12;
    } else {
        throw new Error(`unsupported .npy format version ${bytes[6]}`);
    }
    if (bytes.length < headerAt + headerLen) throw new Error('truncated .npy header');
    const header = new TextDecoder().decode(bytes.subarray(headerAt, headerAt + headerLen));
    const dataAt = headerAt + headerLen;
    const field = (key: string) => {
        const at = header.indexOf(key);
        if (at < 0) throw new Error(`no ${key} in the .npy header`);
        return header.slice(at + key.length).replace(/^[: ]+/, '');
    };
    const descr = field("'descr'");
    let width: number;
    if (descr.startsWith("'<f8'")) width = 8;
    else if (descr.startsWith("'<f4'")) width = 4;
    else throw new Error(`unsupported .npy element type ${descr.split(',')[0]} (expected '<f8' or '<f4')`);
    if (field("'fortran_order'").startsWith('True')) {
        throw new Error('a Fortran-order .npy array is not supported (save it in C order)');
    }
    const shape = field("'shape'");
    if (!shape.startsWith('(')) throw new Error('malformed shape in the .npy header');
    const inside = shape.slice(1).split(')')[0];
    const dims = inside
        .split(',')
        .map((d) => d.trim())
        .filter((d) => d !== '')
        .map((d) => {
            if (!/^\d+$/.test(d)) throw new Error(`malformed shape \`(${inside})\``);
            return parseInt(d, 10);
        });
    let frames: number;
    let channels: number;
    if (dims.length === 1) [frames, channels] = [dims[0], 1];
    else if (dims.length === 2) [frames, channels] = [dims[0], dims[1]];
    else throw new Error(`a .npy array of shape (${inside}) is not frames x channels`);
    const dataLen = bytes.length - dataAt;
    if (dataLen !== frames * channels * width) {
        throw new Error(`the .npy data holds ${dataLen} bytes, its shape (${inside}) announces ${frames * channels * width}`);
    }
    const out = Array.from({ length: channels }, () => new Float64Array(frames));
    for (let f = 0; f < frames; f++) {
        for (let ch = 0; ch < channels; ch++) {
            const at = dataAt + (f * channels + ch) * width;
            out[ch][f] = width === 8 ? view.getFloat64(at, true) : view.getFloat32(at, true);
        }
    }
    return out;
}

function readWav(bytes: Uint8Array, view: DataView): DecodedAudio {
    if (bytes.length < 12 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') {
        throw new Error('not a RIFF/WAVE file');
    }
    let format = 0;
    let channels = 0;
    let bits = 0;
    let rate = 0;
    let data: [number, number] | null = null;
    let at = 12;
    const need = (end: number) => {
        if (end > bytes.length) throw new Error('truncated WAV header');
    };
    while (at + 8 <= bytes.length) {
        const id = ascii(bytes, at, 4);
        const size = view.getUint32(at + 4, true);
        const body = at + 8;
        const end = Math.min(body + size, bytes.length);
        if (id === 'fmt ') {
            need(body + 16);
            format = view.getUint16(body, true);
            channels = view.getUint16(body + 2, true);
            rate = view.getUint32(body + 4, true);
            bits = view.getUint16(body + 14, true);
            if (format === 0xfffe && end - body >= 26) format = view.getUint16(body + 24, true);
        } else if (id === 'data') {
            data = [body, end];
            break;
        }
        at += 8 + size + (size & 1);
    }
    if (data === null) throw new Error('no data chunk');
    if (channels === 0) throw new Error('no fmt chunk, or zero channels');
    const bytesPerSample = Math.floor(bits / 8);
    const frameBytes = channels * bytesPerSample;
    if (frameBytes === 0) throw new Error(`unsupported bit depth ${bits}`);
    let decode: (at: number) => number;
    if (format === 1 && bits === 8) decode = (a) => (bytes[a] - 128) / 128;
    else if (format === 1 && bits === 16) decode = (a) => view.getInt16(a, true) / 32768;
    else if (format === 1 && bits === 24)
        decode = (a) => (((bytes[a] << 8) | (bytes[a + 1] << 16) | (bytes[a + 2] << 24)) >> 8) / 8388608;
    else if (format === 1 && bits === 32) decode = (a) => view.getInt32(a, true) / 2147483648;
    else if (format === 3 && bits === 32) decode = (a) => view.getFloat32(a, true);
    else if (format === 3 && bits === 64) decode = (a) => view.getFloat64(a, true);
    else throw new Error(`unsupported WAV format ${format} at ${bits} bits`);
    const frames = Math.floor((data[1] - data[0]) / frameBytes);
    const out = Array.from({ length: channels }, () => new Float64Array(frames));
    for (let f = 0; f < frames; f++) {
        for (let ch = 0; ch < channels; ch++) out[ch][f] = decode(data[0] + f * frameBytes + ch * bytesPerSample);
    }
    return { channels: out, sampleRate: rate !== 0 ? rate : null };
}

/**
 * Checks what `--out NAME` can hold and returns its format and sample width:
 * a double-precision render is written in doubles, a raw file holds one
 * channel, and a `.f32` would drop digits of a double render.
 */
export function outputFormat(name: string, channels: number, double: boolean): { format: AudioFormat; wide: boolean } {
    const format = formatOf(name);
    if (format === null) {
        throw new Error(`${name}: unknown output extension \`${extensionOf(name)}\` (expected .npy, .wav, .f64 or .f32)`);
    }
    if (format === 'f32' && double) {
        throw new Error(`${name}: a .f32 file would drop digits of a double-precision render; use .f64, .npy or .wav`);
    }
    const raw = format === 'f64' || format === 'f32';
    if (raw && channels !== 1) {
        throw new Error(`${name}: a raw file holds one channel and the program has ${channels} outputs; use .npy or .wav`);
    }
    return { format, wide: format === 'f64' ? true : format === 'f32' ? false : double };
}

/** Encodes frames x outputs samples in a format (`wide`: doubles, else floats). */
export function encodeAudio(format: AudioFormat, channels: ArrayLike<number>[], wide: boolean, sampleRate: number): Uint8Array {
    const n = channels.length;
    const frames = n ? channels[0].length : 0;
    const bps = wide ? 8 : 4;
    let header: Uint8Array;
    if (format === 'npy') header = npyHeader(frames, n, wide);
    else if (format === 'wav') header = wavHeader(frames, n, bps, sampleRate);
    else header = new Uint8Array(0);
    const out = new Uint8Array(header.length + frames * n * bps);
    out.set(header);
    const view = new DataView(out.buffer);
    let at = header.length;
    for (let f = 0; f < frames; f++) {
        for (let ch = 0; ch < n; ch++) {
            if (wide) view.setFloat64(at, channels[ch][f], true);
            else view.setFloat32(at, channels[ch][f], true);
            at += bps;
        }
    }
    return out;
}

function npyHeader(frames: number, channels: number, wide: boolean): Uint8Array {
    let dict = `{'descr': '${wide ? '<f8' : '<f4'}', 'fortran_order': False, 'shape': (${frames}, ${channels}), }`;
    const unpadded = 10 + dict.length + 1;
    dict += ' '.repeat(Math.ceil(unpadded / 64) * 64 - unpadded) + '\n';
    const out = new Uint8Array(10 + dict.length);
    out.set([0x93, ...Array.from('NUMPY', (c) => c.charCodeAt(0)), 1, 0]);
    new DataView(out.buffer).setUint16(8, dict.length, true);
    out.set(Array.from(dict, (c) => c.charCodeAt(0)), 10);
    return out;
}

function wavHeader(frames: number, channels: number, bps: number, sampleRate: number): Uint8Array {
    const blockAlign = channels * bps;
    const dataLen = frames * blockAlign;
    const riffLen = 4 + (8 + 18) + (8 + 4) + (8 + dataLen);
    if (riffLen > 0xffffffff) throw new Error('the render is larger than a WAV file can hold (4 GiB); use .npy');
    const out = new Uint8Array(58);
    const v = new DataView(out.buffer);
    const tag = (at: number, s: string) => out.set(Array.from(s, (c) => c.charCodeAt(0)), at);
    tag(0, 'RIFF');
    v.setUint32(4, riffLen, true);
    tag(8, 'WAVEfmt ');
    v.setUint32(16, 18, true);
    v.setUint16(20, 3, true);
    v.setUint16(22, channels, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * blockAlign, true);
    v.setUint16(32, blockAlign, true);
    v.setUint16(34, bps * 8, true);
    v.setUint16(36, 0, true);
    tag(38, 'fact');
    v.setUint32(42, 4, true);
    v.setUint32(46, frames, true);
    tag(50, 'data');
    v.setUint32(54, dataLen, true);
    return out;
}
