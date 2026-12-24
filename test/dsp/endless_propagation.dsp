// Evaluated at once, the calls being shared, and propagated for ever.
f(0) = _;
f(n) = _ <: f(n - 1), (_ + n : f(n - 1)) : max;
process = f(40);
