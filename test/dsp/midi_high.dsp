// A control mapped to a controller number MIDI does not have: no message
// reaches it, and it keeps the value it is given.
g = hslider("g[midi:ctrl 200]", 0.5, 0, 1, 0.01);
process = g * max(button("gate"), checkbox("on"));
