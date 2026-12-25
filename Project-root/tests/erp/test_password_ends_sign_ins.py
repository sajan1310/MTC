"""Changing a password ends the account's sign-ins on every other device.

A sign-in carries a tag of the password it was made with (User.get_id() in
app/models/user.py), both in the session and in the "Remember me" cookie. A
phone keeps only that cookie once its app has been closed, so these tests
drive real devices: each is a browser of its own, signed in through the real
sign-in form, and "closing the app" throws its session away.

Nobody may lose their sign-in for another reason, so the other half is about
who stays in: the device the password was changed on, everybody on the day of
the update, and a Google account's devices when it is given its first
password.
"""

from __future__ import annotations

import uuid

import psycopg2.extras
import pytest
from flask_login.utils import decode_cookie, encode_cookie
from werkzeug.security import generate_password_hash

import database
from app.auth.routes import generate_reset_token
from app.models.user import (
    User,
    account_id_of,
    credential_fingerprint,
    sign_in_is_current,
)

DOMAIN = "localhost.localdomain"  # matches erp_app's SERVER_NAME

OLD_PASSWORD = "0ldP@ssw0rd!2026"
NEW_PASSWORD = "N3wP@ssw0rd!2026"
NEWER_PASSWORD = "N3werP@ssw0rd!2026"


@pytest.fixture
def make_account(erp_app):
    """Accounts of their own, removed afterwards."""
    made = []

    def make(password=None):
        email = f"sign-ins-{uuid.uuid4().hex[:12]}@example.invalid"
        with erp_app.app_context(), database.get_conn() as (_conn, cur):
            cur.execute(
                "INSERT INTO users (name, email, role, password_hash) "
                "VALUES ('Sign-in Test', %s, 'admin', %s) RETURNING user_id",
                (email, generate_password_hash(password) if password else None),
            )
            made.append(cur.fetchone()[0])
        return {"id": made[-1], "email": email}

    yield make
    with erp_app.app_context(), database.get_conn() as (_conn, cur):
        cur.execute("DELETE FROM users WHERE user_id = ANY(%s)", (made,))


@pytest.fixture
def account(make_account):
    return make_account(OLD_PASSWORD)


@pytest.fixture
def google_account(make_account):
    """As Google sign-in creates it: no password."""
    return make_account()


def _row(app, account):
    with app.app_context():
        with database.get_conn(cursor_factory=psycopg2.extras.DictCursor) as (_c, cur):
            cur.execute("SELECT * FROM users WHERE user_id = %s", (account["id"],))
            return cur.fetchone()


# ── Devices ──────────────────────────────────────────────────────────────


def _sign_in(app, account, password=OLD_PASSWORD, *, remember=True):
    """A device signed in through the sign-in form."""
    device = app.test_client()
    answer = device.post(
        "/auth/api/login",
        json={"email": account["email"], "password": password, "remember": remember},
    )
    assert answer.status_code == 200, answer.get_json()
    return device


def _signed_in_before_the_update(app, account, *, session_tag=None):
    """A device with what a sign-in held before: the account's number alone,
    and in a session made with a password that password's tag beside it."""
    device = app.test_client()
    with app.test_request_context():
        cookie = encode_cookie(str(account["id"]))
    device.set_cookie("remember_token", cookie, domain=DOMAIN)
    if session_tag:
        with device.session_transaction() as sess:
            sess["_user_id"] = str(account["id"])
            sess["_fresh"] = True
            sess["cred_fp"] = session_tag
    return device


def _close_the_app(device):
    """Only what "Remember me" keeps is still there afterwards."""
    device.delete_cookie("session", domain=DOMAIN)
    return device


def _is_in(device) -> bool:
    answer = device.post("/api/erp/rpc/testConnection", json={"args": []})
    assert answer.status_code in (200, 401), answer.status_code
    return answer.status_code == 200


def _remembers(app, device):
    """The account in the device's "Remember me" cookie, or None."""
    cookie = device.get_cookie("remember_token", domain=DOMAIN)
    if cookie is None:
        return None
    with app.test_request_context():
        return account_id_of(decode_cookie(cookie.value))


# ── The two ways to get another password ─────────────────────────────────


def _change(device, current=OLD_PASSWORD, new=NEW_PASSWORD):
    answer = device.post(
        "/api/erp/rpc/changeMyPassword",
        json={"args": [current, new, new]},
        headers={"X-Mutation-Id": str(uuid.uuid4())},
    ).get_json()
    assert answer["success"] is True, answer
    return answer


def _reset(app, account, new=NEW_PASSWORD):
    with app.test_request_context():
        token = generate_reset_token(account["email"])
    answer = app.test_client().post(
        "/auth/api/reset-password",
        json={"token": token, "password": new, "confirm_password": new},
    )
    assert answer.status_code == 200, answer.get_json()


@pytest.fixture(params=["changed in the app", "reset by email"])
def another_password(request, erp_app):
    """Gives the account another password, from a device that is not one of
    the test's own."""

    def apply(account, current=OLD_PASSWORD, new=NEW_PASSWORD):
        if request.param == "changed in the app":
            _change(_sign_in(erp_app, account, current), current, new)
        else:
            _reset(erp_app, account, new)

    return apply


# ── Every other device is signed out ─────────────────────────────────────


def test_a_remembered_phone_is_signed_out(erp_app, account, another_password):
    phone = _close_the_app(_sign_in(erp_app, account))
    assert _is_in(phone), "the cookie alone must sign it in, or this proves nothing"

    another_password(account)

    assert not _is_in(phone)
    assert not _is_in(_close_the_app(phone))


def test_a_browser_that_is_open_elsewhere_is_signed_out(
    erp_app, account, another_password
):
    browser = _sign_in(erp_app, account, remember=False)
    assert _is_in(browser)

    another_password(account)

    assert not _is_in(browser)


def test_it_signs_in_again_with_the_new_password(erp_app, account, another_password):
    phone = _close_the_app(_sign_in(erp_app, account))
    another_password(account)
    assert not _is_in(phone)

    answer = phone.post(
        "/auth/api/login",
        json={"email": account["email"], "password": NEW_PASSWORD, "remember": True},
    )

    assert answer.status_code == 200
    assert _is_in(phone)
    assert _is_in(_close_the_app(phone))


def test_another_account_is_left_alone(erp_app, account, make_account):
    colleague = _close_the_app(_sign_in(erp_app, make_account(OLD_PASSWORD)))

    _change(_sign_in(erp_app, account))

    assert _is_in(colleague)


# ── The device it was changed on stays in ────────────────────────────────


def test_the_device_that_changed_it_stays_signed_in(erp_app, account):
    device = _sign_in(erp_app, account)

    answer = _change(device)

    assert answer["message"] == (
        "Password updated. Your other phones and computers will have to sign in again."
    )
    assert _is_in(device)
    assert _is_in(_close_the_app(device)), "still remembered"


def test_it_is_not_remembered_if_it_was_not_before(erp_app, account):
    device = _sign_in(erp_app, account, remember=False)

    _change(device)

    assert _is_in(device)
    assert _remembers(erp_app, device) is None
    assert not _is_in(_close_the_app(device))


def test_a_colleague_it_remembers_stays_remembered(erp_app, account, make_account):
    """A shared computer that remembers one person while another works in it:
    the second one's password is no reason to remember them instead."""
    colleague = make_account(OLD_PASSWORD)
    computer = _sign_in(erp_app, colleague)
    answer = computer.post(
        "/auth/api/login",
        json={"email": account["email"], "password": OLD_PASSWORD, "remember": False},
    )
    assert answer.status_code == 200

    _change(computer)

    assert _is_in(computer)
    assert _remembers(erp_app, computer) == str(colleague["id"])


def test_a_refused_change_ends_nothing(erp_app, account):
    phone = _close_the_app(_sign_in(erp_app, account))
    device = _sign_in(erp_app, account)

    answer = device.post(
        "/api/erp/rpc/changeMyPassword",
        json={"args": ["not the password", NEW_PASSWORD, NEW_PASSWORD]},
        headers={"X-Mutation-Id": str(uuid.uuid4())},
    ).get_json()

    assert answer["success"] is False
    assert _is_in(device)
    assert _is_in(phone)


# ── Signed in before the update ──────────────────────────────────────────


def test_the_update_signs_nobody_out(erp_app, account):
    session_tag = credential_fingerprint(_row(erp_app, account)["password_hash"])
    phone = _signed_in_before_the_update(erp_app, account)
    browser = _signed_in_before_the_update(erp_app, account, session_tag=session_tag)

    assert _is_in(phone)
    assert _is_in(browser)
    assert _is_in(_close_the_app(browser))


def test_a_phone_from_before_is_signed_out_all_the_same(
    erp_app, account, another_password
):
    phone = _signed_in_before_the_update(erp_app, account)

    another_password(account)

    assert not _is_in(phone)
    assert not _is_in(_close_the_app(phone))


def test_changing_it_on_a_device_from_before_keeps_that_one_in(erp_app, account):
    session_tag = credential_fingerprint(_row(erp_app, account)["password_hash"])
    device = _signed_in_before_the_update(erp_app, account, session_tag=session_tag)

    _change(device)

    assert _is_in(device)
    assert _is_in(_close_the_app(device))


def test_a_session_whose_password_was_changed_before_the_update_stays_out(
    erp_app, account
):
    browser = _signed_in_before_the_update(
        erp_app, account, session_tag=credential_fingerprint("an earlier hash")
    )

    assert not _is_in(browser)


# ── Accounts that came with Google ───────────────────────────────────────


def _signed_in_with_google(app, account):
    device = app.test_client()
    with app.test_request_context():
        cookie = encode_cookie(User(_row(app, account)).get_id())
    device.set_cookie("remember_token", cookie, domain=DOMAIN)
    return device


def test_a_first_password_signs_no_device_out(erp_app, google_account):
    phone = _signed_in_with_google(erp_app, google_account)
    device = _signed_in_with_google(erp_app, google_account)

    answer = _change(device, current="")

    assert answer["message"] == "Password updated."
    assert _is_in(device)
    assert _is_in(_close_the_app(device))
    assert _is_in(phone)


def test_the_next_one_does(erp_app, google_account, another_password):
    phone = _signed_in_with_google(erp_app, google_account)
    _change(
        _signed_in_with_google(erp_app, google_account), current="", new=OLD_PASSWORD
    )
    assert _is_in(phone)

    another_password(google_account)

    assert not _is_in(_close_the_app(phone))


def test_a_reset_by_email_does_at_once(erp_app, google_account):
    """Asked for from outside the app, so nothing says a device is theirs."""
    phone = _signed_in_with_google(erp_app, google_account)

    _reset(erp_app, google_account)

    assert not _is_in(phone)


def test_signing_in_with_google_works_again_in_the_same_browser(
    erp_app, account, monkeypatch
):
    """The browser still holds the session that ended. Its tag of the old
    password must not end the new sign-in as well."""
    import app as app_package

    browser = _signed_in_before_the_update(
        erp_app, account, session_tag=credential_fingerprint("an earlier hash")
    )
    assert not _is_in(browser)
    monkeypatch.setattr(
        app_package,
        "get_or_create_user",
        lambda _info: (User(_row(erp_app, account)), False),
    )

    with browser.session_transaction() as sess:
        sess["oauth_state"] = "state"
    browser.get("/auth/google/callback?state=state&code=code")

    assert _is_in(browser)
    assert _is_in(_close_the_app(browser))


# ── What a sign-in holds ─────────────────────────────────────────────────


def _user(**row):
    return User({"user_id": 7, "name": "N", "email": "e", "role": "user", **row})


def test_the_tag_is_of_the_password_and_never_the_hash():
    signed_in = _user(password_hash="the hash").get_id()

    assert signed_in == f"7.{credential_fingerprint('the hash')}"
    assert "the hash" not in signed_in
    assert account_id_of(signed_in) == "7"


@pytest.mark.parametrize("password_hash", [None, ""])
def test_an_account_without_a_password_has_no_tag(password_hash):
    assert _user(password_hash=password_hash).get_id() == "7"


def test_a_password_taken_away_in_the_database_locks_nobody_out():
    """Nothing in the app does this, but a sign-in made afterwards has no tag
    to carry, and must hold all the same."""
    row = {"password_hash": None, "password_changed_at": "2026-12-25"}

    assert sign_in_is_current(_user(**row).get_id(), row)
    assert not sign_in_is_current("7.0123456789abcdef", row)


def test_a_save_still_knows_whose_it_is(erp_app, account):
    """updated_by is the account's number, not what the sign-in holds."""
    device = _sign_in(erp_app, account)

    answer = device.post(
        "/api/erp/rpc/updateMyProfile",
        json={"args": ["Renamed", account["email"]]},
        headers={"X-Mutation-Id": str(uuid.uuid4())},
    ).get_json()

    assert answer["success"] is True, answer
    assert answer["data"]["id"] == account["id"]
