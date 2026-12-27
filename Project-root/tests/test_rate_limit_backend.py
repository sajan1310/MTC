"""The rate limiter counts where the configuration says it does.

Flask-Limiter reads RATELIMIT_STORAGE_URI. This application sets, documents,
probes and reports RATELIMIT_STORAGE_URL. Nothing joined the two, so in
production Redis was checked at boot, called reachable by /health, and never
written to: every worker counted in its own memory. Measured with four
workers, 34 wrong passwords got through a limit of 10 per account, and the
count began again whenever a worker was recycled.

No test saw it, because tests run on memory:// on purpose. These ask the
limiter itself which backend it holds. None of them needs a Redis: port 1 has
nobody listening, which is also what a Redis that died looks like.
"""

from __future__ import annotations

import pytest
from limits.storage import MemoryStorage, RedisStorage

import config
from app import create_app, limiter, user_or_address_key

NOBODY_LISTENS = "redis://127.0.0.1:1/0"


@pytest.fixture
def app_with_dead_redis(monkeypatch):
    """An app that found Redis answering at boot, and has since lost it."""
    import redis

    # The limiter is one object for the whole process and remembers what the
    # last app told it, so put it back for the tests that follow.
    before = dict(vars(limiter))
    monkeypatch.setattr(config.TestingConfig, "RATELIMIT_STORAGE_URL", NOBODY_LISTENS)
    with monkeypatch.context() as at_boot:
        at_boot.setattr(redis.Redis, "ping", lambda self, **kw: True)
        flask_app = create_app("testing")
    flask_app.config.update(WTF_CSRF_ENABLED=False, SERVER_NAME="localhost.localdomain")
    yield flask_app
    vars(limiter).clear()
    vars(limiter).update(before)


def test_the_configured_backend_is_the_one_that_counts(app_with_dead_redis):
    """THE regression test. It was MemoryStorage."""
    assert isinstance(limiter.storage, RedisStorage)


def test_losing_redis_does_not_lose_the_application(app_with_dead_redis):
    client = app_with_dead_redis.test_client()
    assert client.get("/auth/login").status_code == 200
    assert isinstance(limiter.limiter.storage, MemoryStorage)


def test_the_limits_still_hold_without_redis(app_with_dead_redis):
    """Falling back must not mean letting everything through."""
    statuses = [
        app_with_dead_redis.test_client()
        .post(
            "/auth/api/login",
            json={"email": "nobody@example.invalid", "password": f"wrong-{n}"},
            environ_overrides={"REMOTE_ADDR": f"203.0.113.{n + 1}"},
        )
        .status_code
        for n in range(12)
    ]
    assert statuses == [401] * 10 + [429] * 2


def test_the_limiter_goes_back_to_redis_when_it_answers_again(
    app_with_dead_redis, monkeypatch
):
    client = app_with_dead_redis.test_client()
    client.get("/auth/login")
    assert isinstance(limiter.limiter.storage, MemoryStorage)

    # It asks again after 1 s, then 2, then 4: pretend the wait is over.
    monkeypatch.setattr(limiter, "_Limiter__last_check_backend", 0)
    monkeypatch.setattr(RedisStorage, "check", lambda self: True)
    monkeypatch.setattr(RedisStorage, "incr", lambda self, *a, **kw: 1)
    assert client.get("/auth/login").status_code == 200
    assert isinstance(limiter.limiter.storage, RedisStorage)


def test_tests_never_count_in_the_redis_of_the_environment(monkeypatch):
    monkeypatch.setenv("RATELIMIT_STORAGE_URL", NOBODY_LISTENS)
    create_app("testing")
    assert isinstance(limiter.storage, MemoryStorage)


@pytest.mark.parametrize("in_memory, says", [(True, "memory"), (False, "redis")])
def test_health_says_where_the_limits_are_counted(monkeypatch, in_memory, says):
    """It used to say only that Redis was reachable, which was true all along."""
    import redis

    from app import health

    before = dict(vars(limiter))
    monkeypatch.setattr(config.TestingConfig, "RATELIMIT_STORAGE_URL", NOBODY_LISTENS)
    monkeypatch.setattr(redis.Redis, "ping", lambda self, **kw: True)
    try:
        flask_app = create_app("testing")
        monkeypatch.setattr(limiter, "_storage_dead", in_memory)
        with flask_app.app_context():
            section = health._redis_section()
    finally:
        vars(limiter).clear()
        vars(limiter).update(before)
    assert section == {
        "configured": True,
        "reachable": True,
        "limits_counted_in": says,
    }


# ── Whose allowance ──────────────────────────────────────────────────────


def test_two_people_at_one_address_have_an_allowance_each(app):
    """Behind Tailscale everybody arrives as 127.0.0.1."""
    from flask_login import login_user

    from app.models.user import User

    keys = []
    for user_id in (7, 8):
        with app.test_request_context(
            "/erp", environ_overrides={"REMOTE_ADDR": "127.0.0.1"}
        ):
            login_user(
                User({"user_id": user_id, "name": "x", "email": "x@x", "role": "user"})
            )
            keys.append(user_or_address_key())
    assert keys == ["user:7", "user:8"]


def test_somebody_not_signed_in_is_counted_by_address(app):
    with app.test_request_context(
        "/auth/login", environ_overrides={"REMOTE_ADDR": "203.0.113.9"}
    ):
        assert user_or_address_key() == "ip:203.0.113.9"


def test_a_page_can_be_opened_more_than_fifty_times_an_hour(app):
    """The old default, 50 an hour per address, did no harm only while each
    worker kept its own count. Counted properly it shut the shop floor out."""
    client = app.test_client()
    statuses = {client.get("/auth/login").status_code for _ in range(60)}
    assert statuses == {200}


def test_a_shift_can_sign_in_at_once_from_one_address(app):
    statuses = [
        app.test_client()
        .post(
            "/auth/api/login", json={"email": f"p{n}@example.invalid", "password": "x"}
        )
        .status_code
        for n in range(31)
    ]
    assert statuses == [401] * 30 + [429]


def test_the_login_form_is_told_why(app):
    """auth.js shows `error` from a JSON body. It got the HTML page and said
    "Request failed (code 429)"."""
    client = app.test_client()
    for _ in range(11):
        response = client.post(
            "/auth/api/login",
            json={"email": "one@example.invalid", "password": "wrong"},
        )
    assert response.status_code == 429
    assert "Wait a few minutes" in response.get_json()["error"]


def test_a_limits_own_message_reaches_the_script(app):
    """The RPC limit comes with a sentence of its own; it used to be dropped."""

    @app.route("/api/limited-probe")
    @limiter.limit("1 per hour", error_message="Slow down a little.")
    def probe():
        return "ok"

    client = app.test_client()
    client.get("/api/limited-probe")
    response = client.get("/api/limited-probe")
    assert response.status_code == 429
    assert response.get_json()["message"] == "Slow down a little."


def test_a_page_navigation_still_gets_the_page(app):
    @app.route("/limited-page-probe")
    @limiter.limit("1 per hour")
    def page():
        return "ok"

    client = app.test_client()
    client.get("/limited-page-probe")
    response = client.get("/limited-page-probe")
    assert response.status_code == 429
    assert "Rate Limit Exceeded" in response.get_data(as_text=True)
