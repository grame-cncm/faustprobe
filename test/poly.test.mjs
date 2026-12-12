// Polyphony through faustwasm's FaustPolyWebAudioDsp: what this port checks
// on its own, without faust-rs (test/rust.test.mjs compares the two).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ts } from './helpers.mjs';

/** A voice whose output is its gate: a note shows where it starts and ends. */
const GATE = 'freq = hslider("freq", 440, 20, 20000, 0.01); gain = hslider("gain", 0.8, 0, 1, 0.001); process = button("gate") + 0 * (freq + gain);\n';

/** A voice that holds its key: which note a voice plays. */
const KEY = 'process = hslider("key", 0, 0, 127, 1) * button("gate");\n';

/** Render `source` with `args` into a raw `-double` file and read it back. */
async function render(source, args) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faustprobe-poly-'));
    try {
        const dsp = path.join(dir, 'voice.dsp');
        fs.writeFileSync(dsp, source);
        const out = path.join(dir, 'out.f64');
        const r = await ts(['--double', '--quiet', ...args, '--out', out, dsp]);
        assert.equal(r.status, 0, r.stderr);
        const bytes = fs.readFileSync(out);
        return new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('a note lands on its frame, inside a block', async () => {
    const out = await render(GATE, ['--nvoices', '2', '-n', '256', '--note', '60@100..201']);
    assert.equal(out[99], 0);
    assert.equal(out[100], 1);
    assert.equal(out[200], 1);
    assert.equal(out[201], 0);
});

test('a chord past the pool steals the voice allocated longest ago, not the slot used least', async () => {
    // two voices; 50 and 52 both take slot 0 and are released; the chord's
    // 60 takes slot 0, 64 slot 1, and 67 must steal 60, the oldest note
    const out = await render(KEY, [
        '--nvoices', '2', '--block', '64', '-n', '1024',
        '--note', '50@0..64', '--note', '52@128..192', '--chord', '60,64,67:100@512',
    ]);
    // after the crossfade block, the instrument holds 64 and 67
    assert.equal(out[1023], 64 + 67);
});

test('a stolen voice crossfades over the next block: out on its first half, in on its second', async () => {
    const block = 64;
    const out = await render(GATE, ['--nvoices', '1', '--block', String(block), '-n', String(3 * block), '--note', '60@0', '--note', '64@64']);
    const fade = out.subarray(2 * block);
    // the old note's gate is down for its half: silence; the new one ramps in
    for (let i = 0; i < block / 2; i++) assert.equal(fade[i], 0, `frame ${i}`);
    for (let i = 0; i < block / 2; i++) assert.equal(fade[block / 2 + i], (i + 1) / (block / 2));
});

/** A voice that passes its input through while its gate is up. */
const THRU = 'freq = hslider("freq", 440, 20, 20000, 0.01); gain = hslider("gain", 0.8, 0, 1, 0.001); process = _ * button("gate") + 0 * (freq + gain);\n';

test("a stolen voice's second half reads the second half of the block's inputs", async () => {
    // faustwasm 0.24.0: before, the incoming note read the block's first half
    // of the inputs again
    const block = 64;
    const half = block / 2;
    const args = ['--nvoices', '1', '--block', String(block), '-n', String(3 * block), '--in', 'sine:1000', '--note', '60@0'];
    const input = await render(THRU, args);
    const out = await render(THRU, [...args, '--note', '64@64']);
    const fade = out.subarray(2 * block);
    for (let i = 0; i < half; i++) assert.equal(fade[i], 0, `frame ${i}`);
    for (let i = 0; i < half; i++) {
        const want = (input[2 * block + half + i] * (i + 1)) / half;
        assert.ok(Math.abs(fade[half + i] - want) < 1e-15, `frame ${half + i}: ${fade[half + i]} vs ${want}`);
    }
});

test('the voice stop level is refused outside ]0, 0.01]', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faustprobe-poly-'));
    try {
        const dsp = path.join(dir, 'voice.dsp');
        fs.writeFileSync(dsp, GATE);
        for (const level of ['0', '0.5']) {
            const r = await ts(['--nvoices', '2', '--voice-stop-level', level, '-n', '16', dsp]);
            assert.notEqual(r.status, 0);
            assert.match(r.stderr, new RegExp(`the voice stop level must be in \\]0, 0\\.01\\] \\(up to -40 dB\\), not ${level}`));
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
