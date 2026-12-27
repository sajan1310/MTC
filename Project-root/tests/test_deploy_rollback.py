"""deploy/deploy.sh puts the previous version back when a deploy fails.

The script itself, bash and git are real. The parts that need a server are
stand-ins on PATH: systemctl "starts" whatever is on the disk by noting it
down, and curl's health check passes if what was started is a good release.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(
    sys.platform == "win32" or not shutil.which("git"), reason="needs bash and git"
)

SCRIPT = Path(__file__).resolve().parents[1] / "deploy" / "deploy.sh"

STAND_INS = {
    # `sudo -u mtc cmd`, `runuser -u mtc -- cmd`
    "sudo": 'shift 2; exec "$@"',
    "runuser": 'shift 3; exec "$@"',
    "chown": "",
    "sleep": "",
    # What is running: the release, with the packages it found.
    "systemctl": """
        echo "$*" >> "$BOX/systemctl.log"
        [[ "$1" == restart ]] || exit 0
        cat "$BOX/src/Project-root/release" "$BOX/venv/packages" > "$BOX/running"
        ! grep -q will-not-start "$BOX/running"
    """,
    "curl": 'grep -q good "$BOX/running"',
}

# bin/python of the virtualenv. `python -` is the check of the runtime.
PYTHON = """#!/bin/bash
case "$1" in
    -c) exec {python} "$@" ;;
    -) cat > /dev/null; ! grep -q fails-its-check "$BOX/src/Project-root/release" ;;
    *) exec {python} "$@" ;;
esac
"""
PIP = """#!/bin/bash
[[ "$*" == *requirements.txt ]] || exit 0
cp "$BOX/src/Project-root/requirements.txt" "$BOX/venv/packages"
! grep -q cannot-be-installed "$BOX/venv/packages"
"""


class Server:
    def __init__(self, box: Path):
        self.box = box
        self.env = {
            **os.environ,
            "BOX": str(box),
            "PATH": f"{box}/bin:{os.environ['PATH']}",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@example.invalid",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@example.invalid",
        }
        (box / "bin").mkdir()
        (box / "units").mkdir()
        for name, does in STAND_INS.items():
            path = box / "bin" / name
            path.write_text(f"#!/bin/bash\n{does}\n")
            path.chmod(0o755)

        self.git("init", "-q", "-b", "main", "origin", at=box)
        self.release("good 1", requirements="flask 1")
        self.git("clone", "-q", "origin", "src", at=box)

        version = "%d.%d" % sys.version_info[:2]
        (box / "venv" / "bin").mkdir(parents=True)
        (box / "venv" / "lib" / f"python{version}" / "site-packages").mkdir(
            parents=True
        )
        for name, text in {
            "python": PYTHON.format(python=sys.executable),
            "pip": PIP,
        }.items():
            path = box / "venv" / "bin" / name
            path.write_text(text)
            path.chmod(0o755)
        (box / "venv" / "packages").write_text("flask 1\n")
        (box / "running").write_text("good 1\nflask 1\n")
        (box / "mtc.env").write_text(f"DATABASE_URL=x\nMTC_PYTHON={sys.executable}\n")

        script = SCRIPT.read_text()
        for real, here in {
            "APP_DIR=/opt/mtc\n": f"APP_DIR={box}\n",
            "ENV_FILE=/etc/mtc/mtc.env\n": f"ENV_FILE={box}/mtc.env\n",
            "UNIT_DIR=/etc/systemd/system\n": f"UNIT_DIR={box}/units\n",
            "HEALTH_SECONDS=60\n": "HEALTH_SECONDS=1\n",
            '[[ $EUID -eq 0 ]] || fail "Run with sudo."\n': "",
        }.items():
            assert script.count(real) == 1
            script = script.replace(real, here)
        (box / "deploy.sh").write_text(script)

    def git(self, *args, at=None):
        return subprocess.run(
            ["git", *args],
            cwd=at or self.box / "src",
            env=self.env,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    def release(self, name, requirements=None, migrates="", migration_fails=False):
        project = self.box / "origin" / "Project-root"
        for folder in ("app/erp", "migrations/erp", "deploy"):
            (project / folder).mkdir(parents=True, exist_ok=True)
        for unit in ("mtc-monitor.service", "mtc-monitor.timer"):
            shutil.copy(SCRIPT.parent / unit, project / "deploy" / unit)
        (project / "release").write_text(f"{name}\n")
        if requirements:
            (project / "requirements.txt").write_text(f"{requirements}\n")
        (project / "app/erp/minified.py").write_text(
            f"open({str(self.box / 'minified')!r}, 'w').write({name!r})\n"
        )
        (project / "migrations/erp/runner.py").write_text(
            (f"print('[OK] Applied {migrates}')\n" if migrates else "")
            + (f"raise SystemExit({int(migration_fails)})\n")
        )
        self.git("add", "-A", at=self.box / "origin")
        self.git("commit", "-qm", name, at=self.box / "origin")

    def deploy(self, *args):
        done = subprocess.run(
            ["bash", str(self.box / "deploy.sh"), *args],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        return done.returncode, done.stdout + done.stderr

    @property
    def running(self):
        return (self.box / "running").read_text().split("\n")[:2]

    @property
    def on_disk(self):
        return [
            (self.box / "src/Project-root/release").read_text().strip(),
            (self.box / "venv/packages").read_text().strip(),
        ]

    @property
    def restarts(self):
        log = self.box / "systemctl.log"
        return log.read_text().count("restart mtc") if log.exists() else 0


@pytest.fixture
def server(tmp_path):
    return Server(tmp_path)


def test_a_good_release_goes_live(server):
    server.release("good 2", requirements="flask 2", migrates="065_new")
    code, said = server.deploy()
    assert code == 0, said
    assert server.running == server.on_disk == ["good 2", "flask 2"]
    assert server.restarts == 1
    assert not (server.box / "venv.previous").exists()


@pytest.mark.parametrize("release", ["unhealthy 2", "will-not-start 2"])
def test_one_that_does_not_come_up_is_taken_back(server, release):
    server.release(release, requirements="flask 2")
    code, said = server.deploy()
    assert code == 1
    assert "ROLLED BACK. The previous version is running and healthy." in said
    assert server.running == server.on_disk == ["good 1", "flask 1"]
    assert (server.box / "minified").read_text() == "good 1"
    # On its branch, so that the next `git pull` still works.
    assert server.git("symbolic-ref", "--short", "HEAD") == "main"
    assert not (server.box / "venv.previous").exists()
    # systemd refuses to start what has just failed five times.
    log = (server.box / "systemctl.log").read_text().splitlines()
    assert log[-2:] == ["reset-failed mtc", "restart mtc"]

    server.release("good 3")
    code, said = server.deploy()
    assert code == 0, said
    assert server.running == ["good 3", "flask 2"]


@pytest.mark.parametrize(
    "release",
    [
        {"name": "good 2", "requirements": "cannot-be-installed"},
        {"name": "fails-its-check 2", "requirements": "flask 2"},
        {"name": "good 2", "migration_fails": True},
    ],
)
def test_a_failure_before_the_restart_leaves_no_new_code_behind(server, release):
    """gunicorn replaces its workers all day, each loading what is on disk."""
    server.release(**release)
    code, said = server.deploy()
    assert code == 1
    assert "still running the previous version" in said
    assert server.restarts == 0
    assert server.on_disk == ["good 1", "flask 1"]


@pytest.mark.parametrize("migration_fails", [False, True])
def test_not_once_the_database_has_changed(server, migration_fails):
    previous = server.git("rev-parse", "HEAD")
    server.release(
        "unhealthy 2",
        requirements="flask 2",
        migrates="065_new",
        migration_fails=migration_fails,
    )
    code, said = server.deploy()
    assert code == 1
    assert "NOT rolled back" in said
    assert "065_new" in said
    assert f"--ref {previous}" in said
    assert server.on_disk == ["unhealthy 2", "flask 2"]
    assert not (server.box / "venv.previous").exists()


def test_a_server_that_cannot_fetch_is_left_alone(server):
    shutil.move(server.box / "origin", server.box / "unplugged")
    code, said = server.deploy()
    assert code == 1
    assert "FAILED: unexpected error" in said
    assert "still running the previous version" in said
    assert server.restarts == 0


def test_a_failure_while_a_version_is_looked_up_is_told_once(server):
    code, said = server.deploy("--ref", "no-such-version")
    assert code == 1
    assert said.count("FAILED") == 1
    assert server.on_disk == ["good 1", "flask 1"]


def test_a_named_version_goes_back_to_where_it_was(server):
    server.release("unhealthy 2")
    server.git("tag", "v2", at=server.box / "origin")
    code, said = server.deploy("--ref", "v2")
    assert code == 1, said
    assert server.running == ["good 1", "flask 1"]
    assert server.git("symbolic-ref", "--short", "HEAD") == "main"


def test_a_change_made_on_the_server_survives(server):
    note = server.box / "src/Project-root/app/erp/minified.py"
    server.git("checkout", "-q", "main")
    server.git(
        "commit", "-q", "--allow-empty", "-m", "origin only", at=server.box / "origin"
    )
    (server.box / "origin/Project-root/release").write_text("unhealthy 2\n")
    server.git("commit", "-qam", "2", at=server.box / "origin")
    note.write_text(note.read_text() + "# by hand\n")
    code, said = server.deploy()
    assert code == 1
    assert server.running == ["good 1", "flask 1"]
    assert note.read_text().endswith("# by hand\n")


def test_when_the_old_version_is_not_healthy_either_it_says_so(server):
    """The disk is full, or the database is down."""
    (server.box / "bin/curl").write_text("#!/bin/bash\nexit 1\n")
    server.release("good 2")
    code, said = server.deploy()
    assert code == 1
    assert "the cause is probably not this release" in said


def test_nothing_new_means_nothing_to_go_back_to(server):
    (server.box / "bin/curl").write_text("#!/bin/bash\nexit 1\n")
    code, said = server.deploy()
    assert code == 1
    assert "no earlier version to go back to" in said
    assert server.restarts == 1


def test_the_monitor_is_turned_on_once(server):
    def turned_on():
        return (server.box / "systemctl.log").read_text().count("mtc-monitor.timer")

    server.release("unhealthy 2")
    server.deploy()
    assert list((server.box / "units").iterdir()) == []
    server.release("good 3")
    server.deploy()
    assert len(list((server.box / "units").iterdir())) == 2
    assert turned_on() == 1
    server.release("good 4")  # somebody may have turned it off since
    server.deploy()
    assert turned_on() == 1


def test_after_a_named_version_a_plain_deploy_is_the_newest_again(server):
    first = server.git("rev-parse", "HEAD")
    server.release("good 2")
    assert server.deploy()[0] == 0
    assert server.deploy("--ref", first)[0] == 0
    assert server.on_disk[0] == "good 1"
    server.release("good 3")
    code, said = server.deploy()
    assert code == 0, said
    assert server.on_disk[0] == "good 3"

    # One that fails goes back to the named version all the same.
    assert server.deploy("--ref", first)[0] == 0
    server.release("will-not-start")
    assert server.deploy()[0] == 1
    assert server.on_disk[0] == "good 1"


def test_a_version_from_before_the_monitor_can_be_named(server):
    server.git("rm", "-qr", "Project-root/deploy", at=server.box / "origin")
    server.git("commit", "-qm", "before it", at=server.box / "origin")
    code, said = server.deploy()
    assert code == 0, said
    assert "successfully" in said
    assert not list((server.box / "units").iterdir())


def test_a_version_that_never_answers_does_not_get_longer(server):
    # Each try takes its whole time, as when the workers die while starting.
    (server.box / "bin/curl").write_text(
        '#!/bin/bash\necho try >> "$BOX/tries"\n/bin/sleep 0.6; exit 1\n'
    )
    server.release("good 2", requirements="flask 2")
    code, _said = server.deploy()
    assert code == 1
    # Two waits of a second: for the new version, then for the old one.
    assert len((server.box / "tries").read_text().split()) <= 8


def test_a_dropped_connection_goes_back_too(server):
    server.release("good 2", requirements="flask 2")
    (server.box / "bin/curl").write_text('#!/bin/bash\nkill -HUP "$PPID"; exit 1\n')
    code, said = server.deploy()
    assert code == 1
    assert "FAILED: interrupted" in said
    assert server.running == ["good 1", "flask 1"]
