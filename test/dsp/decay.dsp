// An exponential decay excited by the input: an envelope to describe.
t60 = hslider("t60", 0.5, 0.01, 10, 0.01);
SR = fconstant(int fSamplingFreq, <math.h>);
c = pow(0.001, 1 / (t60 * SR));
process = + ~ *(c);
