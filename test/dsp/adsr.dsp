// An ADSR of the standard library on a gate.
import("stdfaust.lib");
gate = button("gate");
process = en.adsr(0.01, 0.1, 0.6, 0.2, gate);
