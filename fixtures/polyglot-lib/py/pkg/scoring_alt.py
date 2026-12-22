from typing import Iterable


def compute_ranked_score(records: Iterable[dict], scale: float, minimum: float = 0.0) -> float:
    acc = 0.0
    seen = 0
    for row in records:
        base = float(row.get("amount", 0.0))
        mult = float(row.get("ratio", 1.0))
        if base <= 0.0:
            continue
        if mult <= 0.0:
            continue
        scaled = base * mult * scale
        if scaled < minimum:
            scaled = minimum
        if scaled > 100.0:
            scaled = 100.0
        acc += scaled
        seen += 1
    if seen == 0:
        return 0.0
    mean = acc / seen
    clamped = max(minimum, mean)
    return round(clamped, 4)
