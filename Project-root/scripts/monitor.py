"""Is the ERP up, and is it quick? Says so by mail when that changes.

    python scripts/monitor.py            # one check; the timer runs it so
    python scripts/monitor.py --test     # one mail, to see that it arrives

deploy/mtc-monitor.timer runs it every five minutes, outside the application,
so that it also works when the application does not. It looks at:

- /health: whether the app answers, and what that report wants attention for
  (backups, disk, Redis, the database's settings);
- the requests of the last ten minutes in logs/app.log: the p95 (one request in
  twenty takes longer) and how many failed.

Something has to be wrong at two checks in a row, so a restart or a deploy is
no alarm. Then one mail, and one when it is over. Without MAIL_SERVER the same
goes to the journal alone: journalctl -t mtc-monitor

MONITOR_P95_MS      how slow is too slow (2000)
MONITOR_MAIL_TO     who is told; else EMERGENCY_BACKUP_TO, else the super admins
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]

from request_times import requests_in, summarise  # noqa: E402

HEALTH_URL = "http://127.0.0.1:8000/health"
LOG = Path("logs/app.log")
# Made by systemd (StateDirectory); beside the log for a run by hand.
STATE = Path(os.environ.get("STATE_DIRECTORY", "logs")) / "monitor.json"

P95_LIMIT_MS = float(os.environ.get("MONITOR_P95_MS") or 2000)
WINDOW = timedelta(minutes=10)
ENOUGH_REQUESTS = 50  # fewer, and one slow report is a p95
FAILED_SHARE = 0.05
CHECKS_IN_A_ROW = 2
READ_AT_MOST = 20_000_000  # of the log's end

# Meant to take long: a batch of PDFs answers after 25 s and goes on.
NOT_COUNTED = ("/erp/render-pdf", "/static/", "/health", "/metrics")

ATTENTION = {
    "backups": "The newest backup is more than a day and a half old, or has no checksum.",
    "disk.backups": "The disk is almost full.",
    "copies": "A computer that keeps copies of the data has not collected one for four days. See Copies on a Computer in the app's menu.",
    "redis": "Redis does not answer. The app cannot be restarted without it.",
    "database.durability": "PostgreSQL is set so that a power cut can lose data (fsync, full_page_writes).",
}


def health_problems() -> dict[str, str]:
    try:
        with urllib.request.urlopen(HEALTH_URL, timeout=15) as reply:
            report = json.load(reply)
    except urllib.error.HTTPError as error:
        if error.code == 503:
            return {"down": "The app runs, but cannot reach its database."}
        return {"down": f"The app answers with an error ({error.code})."}
    except (OSError, ValueError) as error:
        return {"down": f"The app does not answer ({type(error).__name__})."}
    unhappy = (report.get("vitals") or {}).get("attention") or []
    return {name: ATTENTION[name] for name in unhappy if name in ATTENTION}


def _recent_lines():
    """The end of the log, from the last ten minutes on."""
    since = (datetime.now(timezone.utc) - WINDOW).isoformat(timespec="milliseconds")
    with open(LOG, "rb") as log:
        size = log.seek(0, os.SEEK_END)
        log.seek(max(0, size - READ_AT_MOST))
        for line in log:
            # Every line starts with it: {"timestamp": "2026-12-27T05:08:37.099Z"
            if line[15:38].decode("ascii", "replace") >= since[:23]:
                yield line.decode("utf-8", "replace")


def request_problems() -> dict[str, str] | None:
    """None when there were too few requests to tell, as at night."""
    try:
        seen = [r for r in requests_in(_recent_lines()) if not _long_by_nature(r[0])]
    except FileNotFoundError:
        return None
    if len(seen) < ENOUGH_REQUESTS:
        return None
    ((_, count, failed, median, p95, _),) = summarise(
        ("all", s, d) for _a, s, d in seen
    )
    rows = summarise(seen)
    found = {}
    if p95 > P95_LIMIT_MS:
        slowest = "".join(
            f"\n    {row[4] / 1000:5.1f} s  {row[0]} ({row[1]} times)"
            for row in rows[:5]
        )
        found["slow"] = (
            f"One request in twenty takes longer than {p95 / 1000:.1f} s (the limit is "
            f"{P95_LIMIT_MS / 1000:.1f} s; half take longer than {median / 1000:.1f} s). "
            f"{count} requests in ten minutes. The slowest, by their p95:{slowest}"
        )
    if failed > count * FAILED_SHARE:
        worst = sorted(rows, key=lambda row: -row[2])[:5]
        failing = "".join(f"\n    {r[2]} of {r[1]}  {r[0]}" for r in worst if r[2])
        found["errors"] = (
            f"{failed} of {count} requests in ten minutes failed (5xx):{failing}"
        )
    return found


def _long_by_nature(address: str) -> bool:
    return address.split(" ", 1)[1].startswith(NOT_COUNTED)


def compare(state, found, unknown=()) -> tuple[list[str], list[str]]:
    """What is new and what is over. `state` keeps, for each problem, how many
    checks in a row have (not) seen it and whether it has been told. Nothing is
    concluded about the `unknown` ones, which this check could not look at."""
    problems = state.setdefault("problems", {})
    new, over = [], []
    for name in {*problems, *found} - set(unknown):
        known = problems.setdefault(name, {"checks": 0, "told": False})
        known["checks"] = known["checks"] + 1 if (name in found) != known["told"] else 0
        if known["checks"] >= CHECKS_IN_A_ROW:
            (over if known["told"] else new).append(name)
        elif name not in found and not known["told"]:
            del problems[name]
    return sorted(new), sorted(over)


TITLES = {
    "down": "the app is not working",
    "slow": "the app is slow",
    "errors": "requests are failing",
    "backups": "no recent backup",
    "disk.backups": "the disk is almost full",
    "copies": "a computer no longer collects its copies",
    "redis": "Redis is down",
    "database.durability": "unsafe database settings",
}


def message(found, new, over) -> tuple[str, str]:
    subject = ", ".join(TITLES[name] for name in new)
    if not new:
        subject = "Over: " + ", ".join(TITLES[name] for name in over)
    parts = [f"{socket.gethostname()}, {datetime.now():%d %b %Y %H:%M}"]
    parts += [found[name] for name in new]
    parts += [f"Over: {TITLES[name]}." for name in over]
    still = sorted(set(found) - set(new))
    parts += [f"Also: {found[name]}" for name in still]
    if new:
        parts.append(
            "To look further, on the server:\n"
            "    sudo mtc-health\n"
            "    journalctl -u mtc -n 100\n"
            "    cd /opt/mtc/src/Project-root && "
            "sudo -u mtc /opt/mtc/venv/bin/python scripts/request_times.py"
        )
    return f"[MTC] {subject[0].upper()}{subject[1:]}", "\n\n".join(parts) + "\n"


def tell(state: dict, subject: str, body: str) -> bool:
    """True if it need not be told again."""
    print(f"{subject}\n{body}", flush=True)
    if not os.environ.get("MAIL_SERVER"):
        return True
    from app.erp.services import backup_mail

    try:
        # The address as last seen while the database could still be asked.
        to = os.environ.get("MONITOR_MAIL_TO") or state.get("to")
        backup_mail.send_note(subject, body, to=to)
        return True
    except backup_mail.BackupMailError as error:
        print(f"Not mailed, will be tried again: {error}", flush=True)
        return False


def _remember_who_to_tell(state: dict) -> None:
    """Once a day, while all is well."""
    if not os.environ.get("MAIL_SERVER") or time.time() - state.get("to_at", 0) < 86400:
        return
    from app.erp.services import backup_mail

    state["to"], state["to_at"] = backup_mail.recipient(), time.time()


def check() -> None:
    try:
        state = json.loads(STATE.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        state = {}
    found = health_problems()
    if "down" in found:
        unknown = set(TITLES) - {"down"}
    else:
        _remember_who_to_tell(state)
        requests = request_problems()
        unknown = {"slow", "errors"} if requests is None else set()
        found.update(requests or {})
    new, over = compare(state, found, unknown)
    if (new or over) and tell(state, *message(found, new, over)):
        for name in new:
            state["problems"][name] = {"checks": 0, "told": True}
        for name in over:
            del state["problems"][name]
    part = STATE.with_suffix(".part")
    part.write_text(json.dumps(state), encoding="utf-8")
    os.replace(part, STATE)


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--test", action="store_true", help="send one mail and stop")
    if parser.parse_args().test:
        if not os.environ.get("MAIL_SERVER"):
            print("MAIL_SERVER is not set: problems go to the journal only.")
            return 1
        sent = tell(
            {}, "[MTC] Test", "This is how you will be told when something is wrong.\n"
        )
        return 0 if sent else 1
    check()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
