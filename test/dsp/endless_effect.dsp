// A voice that compiles, with an effect evaluated for ever.
f(0, x) = 0;
f(n, x) = max(f(n - 1, 2 * x), f(n - 1, 2 * x + 1));
process = button("gate");
effect = _ * f(60, 1);
