// a counter of frames shown on a bargraph, and a level read on another
gain = hslider("gain", 0.5, 0, 1, 0.001);
count = 1 : + ~ _ : hbargraph("count", 0, 1e9);
level = _ * gain : hbargraph("level", -1, 1);
process = _ <: level, (count * 0);
