"""The scripts for Windows computers, in the Windows PowerShell that comes with
them: app/erp/windows (a company's copies on its own PC) and the provider's
scripts/pull-backups-to-laptop.ps1. CI runs this on Windows, without the
conftest (it needs no database): the ERP and the server are stand-ins."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="needs Windows")

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "app" / "erp" / "windows"
LAPTOP = ROOT.parent / "scripts" / "pull-backups-to-laptop.ps1"

NAME = "mtc_20261227_020000.dump"
DUMP = os.urandom(300_000)
BOOK = b"PK" + os.urandom(50_000)
COMPANY = "Shiv\u2019s 'Best' & Sons [1] \u0a38\u0a3e\u0a08\u0a15\u0a32"


# CI's own shell is the newer PowerShell, whose modules this one cannot load.
_AS_ON_A_PC = {
    name: value for name, value in os.environ.items() if name.upper() != "PSMODULEPATH"
}


def _powershell(*args, **env):
    return subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", *map(str, args)],
        env={**_AS_ON_A_PC, **{name: str(value) for name, value in env.items()}},
        capture_output=True,
        text=True,
        errors="replace",
        timeout=180,
    )


class Erp:
    """Answers as app/erp/copies.py does."""

    def __init__(self):
        self.key, self.done, self.name, self.dump = "k3y", [], NAME, DUMP
        erp = self

        class Handler(BaseHTTPRequestHandler):
            def _answer(self, body, status=200, **headers):
                if not isinstance(body, bytes):
                    body = json.dumps(body).encode()
                    headers["Content-Type"] = "application/json"
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name.replace("_", "-"), value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _known(self):
                return self.headers["Authorization"] == f"Bearer {erp.key}"

            def do_GET(self):
                text = {"Content_Type": "text/plain; charset=utf-8"}
                if self.path == "/script":
                    return self._answer(erp.setup_script(), **text)
                if self.path == "/copies/collect.ps1":
                    script = (SCRIPTS / "collect.ps1").read_bytes()
                    return self._answer(script, **text)
                if not self._known():
                    return self._answer({"error": "not on the list"}, 403)
                if self.path == "/copies/newest":
                    checksum = hashlib.sha256(DUMP).hexdigest()
                    return self._answer({"name": erp.name, "sha256": checksum})
                if self.path == f"/copies/file/{erp.name}":
                    return self._answer(erp.dump)
                if self.path == "/copies/workbook":
                    checksum = hashlib.sha256(BOOK).hexdigest()
                    return self._answer(BOOK, X_Checksum=checksum)
                return self._answer({}, 404)

            def do_POST(self):
                size = int(self.headers["Content-Length"])
                body = json.loads(self.rfile.read(size))
                if self.path == "/copies/pair" and body == {"code": "c0de"}:
                    return self._answer({"key": erp.key})
                if self.path == "/copies/done" and self._known():
                    erp.done.append(body["name"])
                    return self._answer({"ok": True})
                return self._answer({}, 403)

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.address = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def setup_script(self):
        given = {
            "address": self.address,
            "code": "c0de",
            "company": COMPANY,
            "computer": 7,
        }
        packed = base64.b64encode(json.dumps(given).encode())
        return (SCRIPTS / "setup.ps1").read_bytes().replace(b"@@GIVEN@@", packed)


class Computer:
    def __init__(self, erp, home):
        self.home = home
        self.said = _powershell(
            "-Command",
            f"irm {erp.address}/script | iex",
            USERPROFILE=home,
            LOCALAPPDATA=home / "local",
        ).stdout
        (self.folder,) = home.glob("* copies")
        (self.script,) = home.rglob("collect.ps1")
        self.task = self.folder.name

    def collect(self):
        return _powershell("-File", self.script).returncode

    def files(self):
        return sorted(
            path.relative_to(self.folder).as_posix()
            for path in self.folder.rglob("*")
            if path.is_file()
        )


@pytest.fixture
def erp():
    erp = Erp()
    yield erp
    erp.server.shutdown()


@pytest.fixture
def computer(erp, tmp_path):
    computer = Computer(erp, tmp_path)
    yield computer
    name = computer.task.replace("'", "''").replace("\u2019", "\u2019\u2019")
    _powershell(
        "-Command", f"Unregister-ScheduledTask -TaskName '{name}' -Confirm:$false"
    )


FIRST = ["Data 2026-12-27.xlsx", f"For restoring/{NAME}", "Read me.txt"]


def test_one_line_sets_it_up_and_windows_goes_on_by_itself(erp, computer):
    assert "Done." in computer.said, computer.said
    assert computer.files() == FIRST
    assert (computer.folder / "For restoring" / NAME).read_bytes() == DUMP
    assert (computer.folder / FIRST[0]).read_bytes() == BOOK
    assert erp.done == [NAME]
    settings = (computer.script.parent / "settings.json").read_text("utf-8-sig")
    assert erp.key not in settings, "the key is not lying there to be read"

    # The next night's, by the task and not by hand.
    erp.name = "mtc_20261228_020000.dump"
    started = _powershell(
        "-Command",
        "Get-ScheduledTask | Where-Object { $_.Actions.Arguments -like"
        f" '*{computer.script.parent.parent.parent.parent.name}*' }} | Start-ScheduledTask",
    )
    assert started.returncode == 0, started.stderr
    until = time.time() + 90
    while len(erp.done) < 2 and time.time() < until:
        time.sleep(1)
    assert erp.done == [NAME, erp.name]
    assert f"For restoring/{erp.name}" in computer.files()


def test_what_arrives_damaged_is_not_kept(erp, computer):
    erp.name, erp.dump = "mtc_20261228_020000.dump", DUMP[:-1]
    assert computer.collect() == 1
    assert computer.files() == FIRST
    assert erp.done == [NAME], "the ERP is not told that it is here"
    erp.dump = DUMP
    assert computer.collect() == 0


def test_a_computer_off_the_list_keeps_what_it_has(erp, computer):
    erp.key = "another"
    assert computer.collect() == 1
    assert computer.files() == FIRST


def test_thirty_and_the_last_of_every_month_are_kept(erp, computer):
    dumps = computer.folder / "For restoring"
    for month in ("10", "11"):
        for day in range(1, 31):
            (dumps / f"mtc_2026{month}{day:02}_020000.dump").write_text("x")
            (computer.folder / f"Data 2026-{month}-{day:02}.xlsx").write_text("x")
    assert computer.collect() == 0
    kept = sorted(path.name for path in dumps.iterdir())
    assert len(kept) == 31
    assert kept[0] == "mtc_20261030_020000.dump"
    assert kept[1] == "mtc_20261102_020000.dump"
    assert len(list(computer.folder.glob("Data *.xlsx"))) == 31


# ── The provider's laptop ─────────────────────────────────────────────────

FAKE = r"""
import os, shutil, sys
from pathlib import Path
tool, args, server = sys.argv[1], sys.argv[2:], Path(os.environ["FAKE_SERVER"])
if tool == "pg_restore":
    bad = Path(args[-1]).read_bytes().startswith(b"BAD")
    if bad:
        print("pg_restore: error: not an archive", file=sys.stderr)
    sys.exit(bad)
if "tailscale" in " ".join(args):
    print("ssh: connect to host tailscale port 22: timed out", file=sys.stderr)
    sys.exit(255)
if tool == "ssh":
    print("\n".join(sorted(path.name for path in server.iterdir())))
else:
    shutil.copy(server / args[-2].rsplit("/", 1)[1], args[-1])
"""


def test_the_laptop_goes_on_after_a_failure(tmp_path):
    """No answer from the first address, then a file that cannot be read."""
    tools, server, laptop = (tmp_path / n for n in ("tools", "server", "laptop"))
    tools.mkdir()
    server.mkdir()
    (tools / "fake.py").write_text(FAKE)
    for tool in ("ssh", "scp", "pg_restore"):
        (tools / f"{tool}.cmd").write_text(
            f'@"{sys.executable}" "%~dp0fake.py" {tool} %*\n'
        )
    for day, data in (("25", b"good"), ("26", b"BAD"), ("27", b"good too")):
        name = f"mtc_202612{day}_020000.dump"
        (server / name).write_bytes(data)
        checksum = hashlib.sha256(data).hexdigest()
        (server / f"{name}.sha256").write_text(f"{checksum}  {name}\n")

    done = _powershell(
        "-Command",
        f"& '{LAPTOP}' -LocalDir '{laptop}' -Hosts 'x@tailscale','x@factory'",
        PATH=f"{tools}{os.pathsep}{os.environ['PATH']}",
        FAKE_SERVER=server,
    )
    assert done.returncode == 1, done.stdout + done.stderr
    assert sorted(path.name for path in laptop.glob("*.dump")) == [
        "mtc_20261225_020000.dump",
        "mtc_20261227_020000.dump",
    ]
    assert "OK via x@factory: 2 pulled, 1 rejected" in done.stdout
    assert not list(laptop.glob("*.part"))
