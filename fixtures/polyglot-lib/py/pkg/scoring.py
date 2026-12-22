from typing import Iterable
import requests


def calculate_weighted_score(items: Iterable[dict], weight: float, floor: float = 0.0) -> float:
    total = 0.0
    count = 0
    for entry in items:
        raw = float(entry.get("value", 0.0))
        factor = float(entry.get("factor", 1.0))
        if raw <= 0.0:
            continue
        if factor <= 0.0:
            continue
        adjusted = raw * factor * weight
        if adjusted < floor:
            adjusted = floor
        if adjusted > 100.0:
            adjusted = 100.0
        total += adjusted
        count += 1
    if count == 0:
        return 0.0
    average = total / count
    bounded = max(floor, average)
    return round(bounded, 4)


def fetch_remote_scores(endpoints: list[str]) -> list[int]:
    statuses: list[int] = []
    for url in endpoints:
        resp = requests.get(url, timeout=5)
        statuses.append(resp.status_code)
    return statuses
