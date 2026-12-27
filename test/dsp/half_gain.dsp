// half the range of `gain` in osc.dsp: it refuses, or clamps, what osc.dsp takes
SR = fconstant(int fSamplingFreq, <math.h>);
time = (+(1) ~ _) - 1;
freq = hslider("freq", 440, 20, 20000, 0.01);
gain = hslider("gain", 0.25, 0, 0.5, 0.0001);
process = sin(6.283185307179586 * freq * time / SR) * gain;
