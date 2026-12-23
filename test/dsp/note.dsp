// A note asked by its MIDI key, played `cents` away from it, on two outputs whose balance
// is `pan`.
SR = fconstant(int fSamplingFreq, <math.h>);
frac(x) = x - floor(x);
key = hslider("key", 69, 0, 127, 1);
cents = hslider("cents", -31, -1200, 1200, 1);
pan = hslider("pan", 0.25, 0, 1, 0.25);
freq = 440 * pow(2, (key - 69) / 12 + cents / 1200);
phase = (+(freq / SR) : frac) ~ _;
wave(k) = sin(6.283185307179586 * k * phase) / k;
process = 0.25 * (wave(1) + wave(2) + wave(3)) <: *(1 - pan), *(pan);
