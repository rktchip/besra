from . import cycle_b


def alpha(n: int) -> int:
    if n <= 0:
        return 0
    return cycle_b.beta(n - 1) + 1
