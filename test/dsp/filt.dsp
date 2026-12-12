// An RBJ low-pass biquad, self-contained.
SR = fconstant(int fSamplingFreq, <math.h>);
cutoff = hslider("cutoff", 1000, 20, 20000, 1);
q = hslider("q", 0.707, 0.5, 20, 0.001);
w0 = 2 * 3.141592653589793 * cutoff / SR;
alpha = sin(w0) / (2 * q);
a0 = 1 + alpha;
b0 = (1 - cos(w0)) / 2 / a0;
b1 = (1 - cos(w0)) / a0;
b2 = b0;
a1 = -2 * cos(w0) / a0;
a2 = (1 - alpha) / a0;
tf2(b0, b1, b2, a1, a2) = sub ~ (_ <: *(a1), (mem : *(a2)) :> _) : fir
with {
    sub(fb, x) = x - fb;
    fir(v) = v * b0 + v' * b1 + v'' * b2;
};
level = abs : max ~ *(0.999) : hbargraph("level", 0, 1);
process = tf2(b0, b1, b2, a1, a2) <: _, (level : *(0)) :> _;
