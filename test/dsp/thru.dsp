// A voice that passes its input through while its gate is up, smoothed.
freq = hslider("freq", 440, 20, 20000, 0.01);
gain = hslider("gain", 0.8, 0, 1, 0.001);
smooth(c) = *(1 - c) : + ~ *(c);
process = _ * (button("gate") : smooth(0.99)) * gain + 0 * freq;
