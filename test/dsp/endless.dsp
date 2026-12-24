// Evaluated for ever: 2^60 calls, no two alike.
f(0, x) = 0;
f(n, x) = max(f(n - 1, 2 * x), f(n - 1, 2 * x + 1));
process = _ * f(60, 1);
