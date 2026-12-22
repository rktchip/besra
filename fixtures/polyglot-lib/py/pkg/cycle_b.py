from . import cycle_a


def beta(n: int) -> int:
    if n <= 0:
        return 1
    return cycle_a.alpha(n - 1)
