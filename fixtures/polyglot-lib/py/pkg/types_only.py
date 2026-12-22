from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from . import cycle_a
    from . import cycle_b


def describe_pair(left: "cycle_a.alpha", right: "cycle_b.beta") -> str:
    return f"{left}:{right}"
