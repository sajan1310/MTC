"""scripts/monitor.py: one mail when something goes wrong, one when it is over."""

from __future__ import annotations

import importlib.util
import json
import smtplib
import threading
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

from app.erp.services import backup_mail


class Site:
    """An app that answers what it is told to, its log, and a mailbox."""

    def __init__(self, folder: Path):
        self.log = folder / "app.log"
        self.log.touch()
        self.status, self.attention = 200, None
        self.mails: list = []
        self.mail_works = True

    def requests(self, count, ms, status=200, path="/erp", minutes_ago=1.0):
        at = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
        line = {
            "timestamp": at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "event": "request_end",
            "method": "POST",
            "path": path,
            "status_code": status,
            "duration_ms": ms,
        }
        with open(self.log, "a") as log:
            log.write((json.dumps(line) + "\n") * count)


@pytest.fixture
def site(tmp_path):
    return Site(tmp_path)


@pytest.fixture
def monitor(site, tmp_path, monkeypatch):
    for name in ("MONITOR_P95_MS", "MONITOR_MAIL_TO"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("STATE_DIRECTORY", str(tmp_path))
    monkeypatch.setenv("MAIL_SERVER", "mail.example.invalid")

    path = Path(__file__).resolve().parents[1] / "scripts" / "monitor.py"
    spec = importlib.util.spec_from_file_location("monitor", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    class Health(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(site.status)
            self.end_headers()
            body = {"status": "x", "vitals": {"attention": site.attention}}
            self.wfile.write(json.dumps(body).encode())

        def log_message(self, *_):
            pass

    server = HTTPServer(("127.0.0.1", 0), Health)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setattr(
        module, "HEALTH_URL", f"http://127.0.0.1:{server.server_port}/health"
    )
    monkeypatch.setattr(module, "LOG", site.log)

    def deliver(message, **_):
        if not site.mail_works:
            raise smtplib.SMTPServerDisconnected("no internet")
        site.mails.append(message)

    monkeypatch.setattr(backup_mail, "_deliver", deliver)
    monkeypatch.setattr(backup_mail, "recipient", lambda: "owner@example.invalid")
    yield module
    server.shutdown()
    server.server_close()


def _subjects(site):
    return [mail["Subject"] for mail in site.mails]


def test_a_day_without_problems_is_silent(monitor, site, capsys):
    site.requests(500, 80)
    for _ in range(4):
        monitor.check()
    assert site.mails == []
    assert capsys.readouterr().out == ""


def test_down_is_told_once_and_so_is_its_end(monitor, site):
    monitor.check()
    site.status = 503
    monitor.check()
    assert site.mails == []  # a deploy, a restart
    for _ in range(5):
        monitor.check()
    assert _subjects(site) == ["[MTC] The app is not working"]
    # The database that knows the address is what is down.
    assert site.mails[0]["To"] == "owner@example.invalid"
    assert "cannot reach its database" in site.mails[0].get_content()
    site.status = 200
    monitor.check()
    assert len(site.mails) == 1
    for _ in range(3):
        monitor.check()
    assert _subjects(site)[1:] == ["[MTC] Over: the app is not working"]


def test_an_app_that_does_not_answer_at_all_is_down(monitor, monkeypatch):
    monkeypatch.setattr(monitor, "HEALTH_URL", "http://127.0.0.1:9/health")
    assert "does not answer" in monitor.health_problems()["down"]


def test_a_blip_between_two_good_checks_is_no_alarm(monitor, site):
    for status in (503, 200, 503, 200, 503, 200):
        site.status = status
        monitor.check()
    assert site.mails == []


def test_slow_says_what_is_slow(monitor, site):
    site.requests(90, 100)
    site.requests(10, 4200, path="/api/erp/rpc/getBillData")
    monitor.check()
    monitor.check()
    assert _subjects(site) == ["[MTC] The app is slow"]
    text = site.mails[0].get_content()
    assert "longer than 4.2 s" in text
    assert "4.2 s  POST /api/erp/rpc/getBillData (10 times)" in text


def test_what_does_not_count_as_slow(monitor, site):
    site.requests(95, 100)
    site.requests(5, 9000)  # one in twenty is allowed to be
    site.requests(50, 25_000, path="/erp/render-pdf-batch")  # is meant to take long
    site.requests(500, 9000, minutes_ago=11)  # long ago
    assert monitor.request_problems() == {}


def test_failing_requests_are_told(monitor, site):
    site.requests(90, 50)
    site.requests(10, 50, status=500, path="/api/erp/rpc/saveBill")
    monitor.check()
    monitor.check()
    assert _subjects(site) == ["[MTC] Requests are failing"]
    assert "10 of 10  POST /api/erp/rpc/saveBill" in site.mails[0].get_content()


def test_nothing_is_over_because_nobody_is_there_to_see_it(monitor, site):
    """Slow in the afternoon and quiet at night is not solved."""
    site.requests(100, 5000)
    monitor.check()
    monitor.check()
    site.log.write_text("")
    site.requests(5, 100)
    for _ in range(3):
        monitor.check()
    site.status = 503  # nor is it over because the app is down
    for _ in range(3):
        monitor.check()
    assert _subjects(site) == ["[MTC] The app is slow", "[MTC] The app is not working"]


def test_what_the_health_report_wants_attention_for(monitor, site):
    site.attention = ["backups", "breakers", "something new"]
    monitor.check()
    monitor.check()
    assert _subjects(site) == ["[MTC] No recent backup"]


def test_a_mail_that_did_not_go_out_is_tried_again(monitor, site):
    monitor.check()
    site.status, site.mail_works = 503, False
    for _ in range(3):
        monitor.check()
    site.mail_works = True
    monitor.check()
    monitor.check()
    assert _subjects(site) == ["[MTC] The app is not working"]


def test_without_mail_the_journal_says_it_once(monitor, site, monkeypatch, capsys):
    monkeypatch.delenv("MAIL_SERVER")
    site.status = 503
    for _ in range(4):
        monitor.check()
    assert site.mails == []
    assert capsys.readouterr().out.count("The app is not working") == 1
