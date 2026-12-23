// Six harmonics whose pitch and level move: the vibrato is `depth` cents at `rate` Hz, the
// tremolo a gain of 1 +/- `swing` at 3 Hz.
SR = fconstant(int fSamplingFreq, <math.h>);
frac(x) = x - floor(x);
phase(f) = (+(f / SR) : frac) ~ _;
osc(f) = sin(6.283185307179586 * phase(f));
freq = hslider("freq", 220, 20, 5000, 0.01);
depth = hslider("depth", 25, 0, 100, 0.01);
rate = hslider("rate", 6, 0.1, 30, 0.01);
swing = hslider("swing", 0.2, 0, 1, 0.001);
gain = hslider("gain", 0.2, 0, 1, 0.001);
p = phase(freq * pow(2, depth * osc(rate) / 1200));
wave(k) = sin(6.283185307179586 * k * p) / k;
process = sum(k, 6, wave(k + 1)) * gain * (1 + swing * osc(3));
