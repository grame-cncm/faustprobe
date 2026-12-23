/** Spectral reductions of a render: `--reduce f0|sfdr|thd`, and the FFT `--describe` uses. */

/** In-place radix-2 FFT (the length is a power of two), the same operations as faust-rs's probe. */
export function fft(re: Float64Array, im: Float64Array): void {
    const n = re.length;
    let j = 0;
    for (let i = 1; i < n; i++) {
        let bit = n >> 1;
        while (j & bit) {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if (i < j) {
            let t = re[i];
            re[i] = re[j];
            re[j] = t;
            t = im[i];
            im[i] = im[j];
            im[j] = t;
        }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const angle = (-2 * Math.PI) / len;
        const wr = Math.cos(angle);
        const wi = Math.sin(angle);
        const half = len / 2;
        for (let start = 0; start < n; start += len) {
            let cr = 1;
            let ci = 0;
            for (let k = 0; k < half; k++) {
                const ar = re[start + k];
                const ai = im[start + k];
                const br = re[start + k + half];
                const bi = im[start + k + half];
                const tr = br * cr - bi * ci;
                const ti = br * ci + bi * cr;
                re[start + k] = ar + tr;
                im[start + k] = ai + ti;
                re[start + k + half] = ar - tr;
                im[start + k + half] = ai - ti;
                const ncr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = ncr;
            }
        }
    }
}

export function nextPowerOfTwo(n: number): number {
    let p = 1;
    while (p < n) p *= 2;
    return p;
}

/** Frequency of the strongest bin (zero-padded to a power of two), DC excluded. */
export function dominantFrequency(samples: ArrayLike<number>, sampleRate: number): number {
    if (samples.length < 2) return 0;
    const n = nextPowerOfTwo(samples.length);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < samples.length; i++) re[i] = samples[i];
    fft(re, im);
    let best = 1;
    let bestMag = -Infinity;
    for (let k = 1; k < n / 2; k++) {
        const mag = re[k] * re[k] + im[k] * im[k];
        if (mag > bestMag) {
            bestMag = mag;
            best = k;
        }
    }
    return (best * sampleRate) / n;
}

/** The periodic four-term Blackman-Harris window, -92 dB. */
export function blackmanHarris(n: number): Float64Array {
    const a = [0.35875, 0.48829, 0.14128, 0.01168];
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        const x = (2 * Math.PI * i) / n;
        w[i] = a[0] - a[1] * Math.cos(x) + a[2] * Math.cos(2 * x) - a[3] * Math.cos(3 * x);
    }
    return w;
}

function magnitudes(samples: ArrayLike<number>, sampleRate: number): [Float64Array, number] {
    const n = nextPowerOfTwo(samples.length);
    const w = blackmanHarris(samples.length);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < samples.length; i++) re[i] = samples[i] * w[i];
    fft(re, im);
    const mags = new Float64Array(n / 2 + 1);
    for (let k = 0; k <= n / 2; k++) mags[k] = Math.hypot(re[k], im[k]);
    return [mags, sampleRate / n];
}

const HARMONIC_GUARD = 4;

function onGrid(k: number, f0Bin: number, bins: number): boolean {
    if (f0Bin <= 0) return false;
    const nearest = Math.max(Math.round(k / f0Bin), 0);
    const centre = nearest * f0Bin;
    return Math.abs(k - centre) <= HARMONIC_GUARD && nearest <= bins;
}

function prepare(samples: ArrayLike<number>, sampleRate: number, f0: number): [Float64Array, number, number] | null {
    if (samples.length < 8 || sampleRate <= 0) return null;
    const fundamental = f0 > 0 ? f0 : dominantFrequency(samples, sampleRate);
    if (fundamental <= 0) return null;
    const [mags, binHz] = magnitudes(samples, sampleRate);
    return [mags, binHz, fundamental / binHz];
}

function peakNear(mags: Float64Array, bin: number): number {
    const lo = Math.max(Math.round(bin) - HARMONIC_GUARD, 1);
    const hi = Math.min(Math.round(bin) + HARMONIC_GUARD, mags.length - 1);
    let peak = 0;
    for (let k = lo; k <= hi; k++) peak = Math.max(peak, mags[k]);
    return peak;
}

/** Spurious-free dynamic range, dB: the fundamental against the strongest bin off the harmonic grid. */
export function sfdrDb(samples: ArrayLike<number>, sampleRate: number, f0 = 0): number {
    const p = prepare(samples, sampleRate, f0);
    if (!p) return 0;
    const [mags, , f0Bin] = p;
    const fundamental = peakNear(mags, f0Bin);
    if (fundamental <= 0) return 0;
    let worst = 0;
    for (let k = 1; k < mags.length; k++) if (!onGrid(k, f0Bin, mags.length)) worst = Math.max(worst, mags[k]);
    if (worst <= 0) return Infinity;
    return 20 * Math.log10(fundamental / worst);
}

/** Total harmonic distortion, dB: the harmonics' energy against the fundamental. */
export function thdDb(samples: ArrayLike<number>, sampleRate: number, f0 = 0): number {
    const p = prepare(samples, sampleRate, f0);
    if (!p) return 0;
    const [mags, , f0Bin] = p;
    const fundamental = peakNear(mags, f0Bin);
    if (fundamental <= 0) return 0;
    let energy = 0;
    for (let n = 2; n * f0Bin < mags.length; n++) {
        const m = peakNear(mags, n * f0Bin);
        energy += m * m;
    }
    if (energy <= 0) return -Infinity;
    return 20 * Math.log10(Math.sqrt(energy) / fundamental);
}

/** One number per channel (`--reduce`). */
export type Reduction = 'rms' | 'peak' | 'energy' | 'dc' | 'f0' | 'sfdr' | 'thd';

export function parseReduction(name: string): Reduction {
    if (['rms', 'peak', 'energy', 'dc', 'f0', 'sfdr', 'thd'].includes(name)) return name as Reduction;
    throw new Error(`unknown reduction \`${name}\`; expected rms, peak, energy, dc, f0, sfdr or thd`);
}
