// A polyphonic voice (freq, gain, gate) with an effect.
SR = fconstant(int fSamplingFreq, <math.h>);
frac(x) = x - floor(x);
freq = hslider("freq", 440, 20, 8000, 0.01);
gain = hslider("gain", 0.5, 0, 1, 0.01);
gate = button("gate");
smooth(c) = *(1 - c) : + ~ *(c);
env = gate : smooth(0.995);
phase = (+(freq / SR) : frac) ~ _;
process = sin(2 * 3.141592653589793 * phase) * gain * env;
effect = *(hslider("wet", 0.8, 0, 1, 0.01));
