// Reads the first part of a soundfile, both channels, in a loop.
s = soundfile("sound[url:{'a.wav'}]", 2);
process = 0, ((+(1) : %(4096)) ~ _) : s : !, !, _, _;
