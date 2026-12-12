// The linearity checks of --freqresp, beyond what faust-rs's probe does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { longShiftsFor, shiftFor } from '../dist/freqresp.js';
import { ts } from './helpers.mjs';

const d = (f) => `test/dsp/${f}`;
process.chdir(new URL('..', import.meta.url).pathname);

test('long shifts: non-round fractions of the window, longer than the short one', () => {
    assert.deepEqual(longShiftsFor(48000), [11380, 19819]);
    assert.deepEqual(longShiftsFor(4096), [971, 1691]);
    for (const n of [4, 16, 100, 1000]) for (const s of longShiftsFor(n)) assert.ok(s > shiftFor(n) && s < n / 2);
    assert.deepEqual(longShiftsFor(4), []);
});

test('a slow modulation caught at its peak is refused by the long shift', async () => {
    const r = await ts(['--sr', '48000', '-n', '48000', '--settle', '24000', '--freqresp', '4', d('slow_lfo.dsp')]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /time invariance: .* 11380 frames later/);
    assert.match(r.stderr, /a shift of 37 frames did not see it change/);
});

test('a linear filter passes the long shifts and reports them in JSON', async () => {
    const r = await ts(['--double', '-n', '4096', '--freqresp', '4:100:1000', '--format', 'json', d('filt.dsp')]);
    assert.equal(r.status, 0, r.stderr);
    const lin = JSON.parse(r.stdout).freqresp.runs[0].linearity;
    assert.deepEqual(lin.long_shifts, [971, 1691]);
    assert.ok(lin.time_invariance_long < 1e-9);
});
