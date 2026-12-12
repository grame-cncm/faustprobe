// A lowpass whose cutoff a 0.5 Hz LFO moves: not time-invariant. After 24000 frames of
// settle at 48 kHz the LFO is at its peak, where a shift of 37 frames does not see it move.
import("stdfaust.lib");
process = fi.lowpass(2, 1000 + 500 * os.oscsin(0.5));
