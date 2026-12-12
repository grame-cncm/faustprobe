// A sine oscillator, self-contained (no library).
SR = fconstant(int fSamplingFreq, <math.h>);
frac(x) = x - floor(x);
freq = hslider("freq", 440, 20, 8000, 0.01);
gain = hslider("gain", 0.5, 0, 1, 0.001);
phase = (+(freq / SR) : frac) ~ _;
process = sin(2 * 3.141592653589793 * phase) * gain;
