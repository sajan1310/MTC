"""How long requests take, from the application's own log.

    python scripts/request_times.py                 # logs/app.log, today
    python scripts/request_times.py --days 7        # and the last 7 files
    python scripts/request_times.py --grep rpc/     # only these addresses

One line per address, slowest p95 first: how many requests, how many failed
(5xx), the median, the p95 and the slowest.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import math
import re
from collections import defaultdict
from pathlib import Path

# /erp/labels/4711 and /erp/labels/4712 are one address to add up.
_ID = re.compile(r"/(\d+|[0-9a-f]{8}-[0-9a-f-]{27})(?=/|$)")


def percentile(ordered: list[float], share: float) -> float:
    """The smallest value that `share` of them are at or under."""
    return ordered[max(0, math.ceil(share * len(ordered)) - 1)]


def requests_in(paths):
    """(address, status, duration in ms) of every request in these files."""
    for path in paths:
        with open(path, encoding="utf-8", errors="replace") as lines:
            for line in lines:
                try:
                    event = json.loads(line)
                    if event.get("event") != "request_end":
                        continue
                    address = f"{event['method']} {_ID.sub('/<id>', event['path'])}"
                    yield address, event["status_code"], float(event["duration_ms"])
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue  # a line from before this format, or cut short


def summarise(requests) -> list[tuple[str, int, int, float, float, float]]:
    times, failed = defaultdict(list), defaultdict(int)
    for address, status, duration in requests:
        times[address].append(duration)
        failed[address] += status >= 500
    rows = []
    for address, values in times.items():
        values.sort()
        rows.append(
            (
                address,
                len(values),
                failed[address],
                percentile(values, 0.5),
                percentile(values, 0.95),
                values[-1],
            )
        )
    return sorted(rows, key=lambda row: -row[4])


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--log", default="logs/app.log", help="today's log file")
    parser.add_argument("--days", type=int, default=0, help="earlier days to add")
    parser.add_argument("--grep", default="", help="only addresses containing this")
    parser.add_argument("--top", type=int, default=30, help="how many to list")
    args = parser.parse_args()

    today = Path(args.log)
    earlier = sorted(today.parent.glob(f"{today.name}.????-??-??"), reverse=True)
    paths = [p for p in [today, *earlier[: args.days]] if p.exists()]
    if not paths:
        print(f"No log at {today}. Run this from Project-root, on the server.")
        return 1

    everything = [r for r in requests_in(paths) if args.grep in r[0]]
    if not everything:
        print("No requests in the log yet.")
        return 0
    rows = summarise(everything)
    total = summarise(("All requests", s, d) for _a, s, d in everything)
    print(f"{'Count':>8} {'5xx':>5} {'Median':>9} {'p95':>9} {'Slowest':>9}")
    for address, count, failed, median, p95, slowest in [*total, *rows[: args.top]]:
        print(
            f"{count:>8} {failed:>5} {median:>6.0f} ms {p95:>6.0f} ms "
            f"{slowest:>6.0f} ms  {address}"
        )
    return 0


if __name__ == "__main__":
    try:
        code = main()
        sys.stdout.flush()
    except BrokenPipeError:  # `| head` has read all it wants
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        code = 0
    raise SystemExit(code)
