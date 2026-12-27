"""What reaches logs/app.log: each event once, each request with its figures.

Production logged every event twice -- as JSON, and again as plain text in the
same file -- and every request three times over, and the JSON had neither the
status nor the duration of any of them. So the one question the file is opened
for, "what was slow?", could not be answered from it.
"""

from __future__ import annotations

import importlib.util
import json
import logging
import os
import time
from pathlib import Path

import pytest
from flask import Flask

import logging_config


@pytest.fixture
def clean_logging(tmp_path, monkeypatch):
    """The process's logging, put back afterwards: setup_logging replaces the
    root logger's handlers, and this session's other tests rely on theirs."""
    monkeypatch.chdir(tmp_path)
    root = logging.getLogger()
    names = ("werkzeug", "urllib3", "psycopg2")
    before = root.handlers[:], root.level
    levels = {n: logging.getLogger(n).level for n in names}
    yield tmp_path / "logs"
    for handler in root.handlers:
        if handler not in before[0]:
            handler.close()
    root.handlers, root.level = before
    for name, level in levels.items():
        logging.getLogger(name).setLevel(level)


@pytest.fixture
def production(clean_logging):
    """An app that logs as the server does, with one page that answers and
    one that fails."""
    from app import _init_logging
    from app.middleware.error_handling import (
        log_response_handler,
        request_id_middleware,
    )

    app = Flask("request-log-test")
    app.config["ENV"] = "production"
    logging_config.setup_logging(app)
    logging_config.log_errors(app)
    _init_logging(app)
    app.before_request(request_id_middleware)
    app.after_request(lambda response: log_response_handler()(response))

    @app.get("/lots/<int:lot>")
    def lot(lot):
        app.logger.info("Looking up a lot")
        return "ok"

    @app.get("/broken")
    def broken():
        raise RuntimeError("no such machine")

    return app


def _events(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def test_each_event_is_written_once_and_as_json(production, clean_logging):
    production.test_client().get("/lots/7")
    for handler in logging.getLogger().handlers:
        handler.flush()

    # json.loads fails here on the plain-text copy.
    messages = [e["message"] for e in _events(clean_logging / "app.log")]
    assert messages.count("Looking up a lot") == 1
    assert sum("/lots/7" in m for m in messages) == 1


def test_the_console_has_each_event_once(production, capfd):
    # The handler holds the stderr of the moment it was made.
    console = [
        h for h in logging.getLogger().handlers if type(h) is logging.StreamHandler
    ]
    assert len(console) == 1
    assert production.logger.handlers == []


def test_a_request_is_logged_with_its_status_duration_and_id(production, clean_logging):
    client = production.test_client()
    reply = client.get("/lots/7")
    client.get("/broken")

    events = _events(clean_logging / "app.log")
    requests = [e for e in events if e.get("event") == "request_end"]
    assert [(e["path"], e["status_code"]) for e in requests] == [
        ("/lots/7", 200),
        ("/broken", 500),
    ]
    assert all(e["duration_ms"] >= 0 and e["method"] == "GET" for e in requests)
    assert requests[0]["request_id"] == reply.headers["X-Request-ID"]


def test_everything_logged_during_a_request_carries_its_id(production, clean_logging):
    production.test_client().get("/broken")
    events = _events(clean_logging / "app.log")
    failure = next(e for e in events if e["level"] == "ERROR")
    request = next(e for e in events if e.get("event") == "request_end")

    assert "no such machine" in failure["exception"]
    assert failure["exception_type"] == "RuntimeError"
    assert failure["request_id"] == request["request_id"]
    assert _events(clean_logging / "error.log") == [failure]


def test_an_event_with_an_unusual_value_is_still_written():
    record = logging.makeLogRecord(
        {"msg": "saved", "where": Path("a"), "nothing": None}
    )
    event = json.loads(logging_config.JsonFormatter().format(record))
    assert event["where"] == "a"
    assert "nothing" not in event


# ── The daily file, shared by every worker ───────────────────────────────


def _handler(path):
    handler = logging_config.SharedTimedRotatingFileHandler(
        path, when="midnight", backupCount=3, encoding="utf-8"
    )
    handler.setFormatter(logging.Formatter("%(message)s"))
    return handler


def test_every_worker_moves_to_the_new_days_file(tmp_path):
    """Each worker has the file open for itself. The standard handler left all
    but the first writing to the previous day's."""
    log = tmp_path / "app.log"
    workers = [_handler(log) for _ in range(3)]
    for number, worker in enumerate(workers):
        worker.emit(logging.makeLogRecord({"msg": f"yesterday {number}"}))
        worker.rolloverAt = int(time.time()) - 1  # midnight has just passed

    for number, worker in enumerate(workers):
        worker.emit(logging.makeLogRecord({"msg": f"today {number}"}))
    for worker in workers:
        worker.emit(logging.makeLogRecord({"msg": "later"}))
        assert worker.rolloverAt > time.time()
        worker.close()

    assert log.read_text().split("\n")[:3] == ["today 0", "today 1", "today 2"]
    (previous,) = tmp_path.glob("app.log.????-??-??")
    assert previous.read_text().split("\n")[:3] == [
        "yesterday 0",
        "yesterday 1",
        "yesterday 2",
    ]


def test_a_log_removed_by_hand_starts_again_at_midnight(tmp_path):
    log = tmp_path / "app.log"
    worker = _handler(log)
    worker.emit(logging.makeLogRecord({"msg": "one"}))
    os.remove(log)
    worker.rolloverAt = int(time.time()) - 1
    worker.emit(logging.makeLogRecord({"msg": "two"}))
    worker.close()
    assert log.read_text() == "two\n"


# ── scripts/request_times.py ─────────────────────────────────────────────


@pytest.fixture
def request_times():
    path = Path(__file__).parents[1] / "scripts" / "request_times.py"
    spec = importlib.util.spec_from_file_location("request_times", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_times_are_added_up_per_address(request_times, tmp_path):
    log = tmp_path / "app.log"
    lines = [
        {
            "event": "request_end",
            "method": "GET",
            "path": f"/lots/{n}",
            "status_code": 500 if n == 100 else 200,
            "duration_ms": n,
        }
        for n in range(1, 101)
    ]
    lines.append({"message": "not a request"})
    log.write_text(
        "2026-09-07 10:00:00 INFO: a line from before\n"
        + "\n".join(json.dumps(line) for line in lines)
        + '\n{"event": "request_end", "meth'
    )
    assert request_times.summarise(
        request_times.requests_in(request_times.lines_of([log]))
    ) == [("GET /lots/<id>", 100, 1, 50.0, 95.0, 100.0)]


def test_it_reads_what_the_server_writes(
    request_times, production, clean_logging, monkeypatch, capsys
):
    production.test_client().get("/lots/7")
    monkeypatch.setattr("sys.argv", ["request_times.py"])
    assert request_times.main() == 0
    assert "GET /lots/<id>" in capsys.readouterr().out
