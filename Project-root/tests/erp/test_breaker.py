"""Circuit breakers (breaker.py), and that the systems which can go silent
are behind one."""

from __future__ import annotations

import smtplib
import threading

import psycopg2
import pytest
import requests

import breaker
import database
from app.auth import routes


class Down(Exception):
    pass


class Refused(Down):
    pass


@pytest.fixture
def clock(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(breaker.time, "monotonic", lambda: now[0])
    return now


@pytest.fixture
def line(monkeypatch, clock):
    monkeypatch.setattr(breaker, "ALL", {})
    return breaker.Breaker("line", failures=3, wait=10, on=Down, ignore=Refused)


def _call(line, error=None):
    with line.guard():
        if error:
            raise error


def _fail(line, times):
    for _ in range(times):
        down = Down()
        with pytest.raises(Down):
            _call(line, down)


def test_it_opens_after_failures_in_a_row_and_not_before(line):
    _fail(line, 2)
    _call(line)  # an answer in between starts the count again
    _fail(line, 2)
    assert line.state == "closed"
    _fail(line, 1)
    assert line.state == "open"
    with pytest.raises(breaker.Open):
        _call(line)


def test_one_call_finds_out_and_the_others_do_not_wait_for_it(line, clock):
    _fail(line, 3)
    clock[0] += 10
    with line.guard():
        assert line.state == "half-open"
        with pytest.raises(breaker.Open):
            _call(line)
    assert line.state == "closed"
    _call(line)


def test_a_failed_try_starts_the_wait_again(line, clock):
    _fail(line, 3)
    clock[0] += 10
    _fail(line, 1)
    clock[0] += 9
    with pytest.raises(breaker.Open):
        _call(line)
    clock[0] += 1
    _call(line)
    assert line.state == "closed"


def test_an_answer_that_is_an_error_is_an_answer(line):
    for error in (Refused(), ValueError()) * 3:
        with pytest.raises(type(error)):
            _call(line, error)
    assert line.state == "closed"


def test_a_late_failure_does_not_put_off_the_next_try(line, clock):
    """A call that was already waiting when the breaker opened."""
    late = line.guard()
    late.__enter__()
    _fail(line, 3)
    clock[0] += 9
    assert not late.__exit__(Down, Down(), None)  # not swallowed
    clock[0] += 1
    _call(line)


def test_a_thread_that_is_stopped_does_not_leave_it_half_open(line, clock):
    _fail(line, 3)
    clock[0] += 10
    stopped = SystemExit()
    with pytest.raises(SystemExit):
        _call(line, stopped)
    assert line.state == "open"


# ── The database ─────────────────────────────────────────────────────────


@pytest.fixture
def dead_database(erp_client, monkeypatch):
    """A signed-in browser whose server cannot reach Postgres."""

    class _Dead:
        minconn = 1
        asked = 0

        def getconn(self):
            self.asked += 1
            raise psycopg2.OperationalError("connection to server failed")

    dead = _Dead()
    alive = database.db_pool
    monkeypatch.setattr(database, "db_pool", dead)
    database._CONNECTING.reset()
    yield erp_client, dead, alive
    database._CONNECTING.reset()


def test_a_dead_database_is_not_waited_for_by_every_request(dead_database):
    client, dead, _ = dead_database
    replies = [
        client.post("/api/erp/rpc/testConnection", json={"args": []}) for _ in range(9)
    ]
    # Never 401: the browser would tell everybody to sign in again.
    assert {reply.status_code for reply in replies} == {503}
    assert "database" in replies[0].get_json()["message"].lower()
    assert dead.asked == 3


def test_it_is_used_again_as_soon_as_it_is_back(dead_database, monkeypatch, clock):
    client, _, alive = dead_database
    for _ in range(6):
        client.post("/api/erp/rpc/testConnection", json={"args": []})
    assert database._CONNECTING.state == "open"
    monkeypatch.setattr(database, "db_pool", alive)
    clock[0] += 1
    reply = client.post("/api/erp/rpc/testConnection", json={"args": []})
    assert reply.status_code == 200
    assert database._CONNECTING.state == "closed"


def test_a_failing_query_says_nothing_about_the_server(erp_app):
    def ask():
        with database.get_conn() as (_conn, cur):
            cur.execute("SELECT nothing FROM nowhere")

    database._CONNECTING.reset()
    with erp_app.app_context():
        for _ in range(6):
            with pytest.raises(psycopg2.Error):
                ask()
    assert database._CONNECTING.state == "closed"


# ── Google and mail ──────────────────────────────────────────────────────


def test_google_is_given_up_on_after_three(monkeypatch):
    routes._GOOGLE.reset()
    asked = []

    def _unreachable(url, timeout):
        asked.append(timeout)
        raise requests.exceptions.ConnectTimeout(url)

    try:
        for _ in range(5):
            # Always what the callback answers with "could not reach Google".
            with pytest.raises(requests.exceptions.ConnectionError):
                routes._ask_google(_unreachable, "https://google.invalid")
        assert asked == [routes._HTTP_TIMEOUT] * 3
    finally:
        routes._GOOGLE.reset()


def test_a_sign_in_google_refuses_is_not_an_outage():
    routes._GOOGLE.reset()
    refused = requests.Response()
    refused.status_code = 400
    for _ in range(5):
        assert routes._ask_google(lambda timeout: refused) is refused
    assert routes._GOOGLE.state == "closed"


@pytest.mark.parametrize(
    "error, tries",
    [
        (TimeoutError("no answer"), 3),
        (smtplib.SMTPServerDisconnected("gone"), 3),
        (smtplib.SMTPRecipientsRefused({}), 5),
    ],
)
def test_mail_is_given_up_on_only_when_the_relay_is_down(
    erp_app, monkeypatch, error, tries
):
    routes._MAIL_RELAY.reset()
    tried = []

    class _Relay:
        def __init__(self, _mail):
            tried.append(1)

        def __enter__(self):
            raise error

        def __exit__(self, *_):
            return False

    monkeypatch.setattr(routes, "_TimeoutConnection", _Relay)
    try:
        for _ in range(5):
            assert routes._deliver(erp_app, "a@example.invalid", object()) is False
        assert len(tried) == tries
    finally:
        routes._MAIL_RELAY.reset()


def test_many_threads_let_one_through(line, clock):
    _fail(line, 3)
    clock[0] += 10
    inside, done, passed = threading.Event(), threading.Event(), []

    def _first():
        with line.guard():
            inside.set()
            done.wait(5)
            passed.append(1)

    first = threading.Thread(target=_first)
    first.start()
    inside.wait(5)
    for _ in range(20):
        with pytest.raises(breaker.Open):
            _call(line)
    done.set()
    first.join()
    assert passed == [1]
    assert line.state == "closed"
