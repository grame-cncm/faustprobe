// A 997 Hz tone, BS.1770's reference frequency, at a level in dBFS.
SR = fconstant(int fSamplingFreq, <math.h>);
level = hslider("level", -6, -60, 0, 0.1);
frac(x) = x - floor(x);
phase = (+(997 / SR) : frac) ~ _;
process = sin(2 * 3.141592653589793 * phase) * pow(10, level / 20);
