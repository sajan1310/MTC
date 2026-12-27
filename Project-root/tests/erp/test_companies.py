"""My Companies (app/auth/companies.py): one super admin, signed in once, in
every company. The test database plays the company, or the provider's own
installation, depending on whether a key is stored."""

from __future__ import annotations

import json
import re
import time
from urllib.parse import parse_qs, urlsplit

import pytest

import database
from app.auth import companies

EMAIL = "erp-super-admin-test-user@example.invalid"
HERE = "https://falcon.example.com"


def _clear():
    with database.get_conn() as (_conn, cur):
        cur.execute("DELETE FROM erp.app_settings WHERE key LIKE 'companies%'")
        cur.execute("DELETE FROM erp.companies")


@pytest.fixture
def home(erp_app, monkeypatch):
    """The provider's own installation."""
    monkeypatch.setitem(erp_app.config, "BASE_URL", "https://home.example.com")
    _clear()
    yield erp_app
    _clear()


@pytest.fixture
def company(erp_app, erp_super_admin_user, monkeypatch):
    """A company's, which has the provider's key."""
    monkeypatch.setitem(erp_app.config, "BASE_URL", HERE + "/")
    _clear()
    with erp_app.app_context():
        companies.trust(companies.public_key())
    yield erp_app
    _clear()


def _pass(app, email=EMAIL, address=HERE):
    with app.app_context():
        return companies.make_pass(email, address)


def _last_sign_in():
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT status, user_email, detail FROM erp.activity_log"
            " WHERE category = 'auth' ORDER BY id DESC LIMIT 1"
        )
        return tuple(cur.fetchone())


def _refused(client, text, why):
    answer = client.get("/auth/super-admin", query_string={"pass": text})
    assert answer.headers["Location"].endswith("/auth/login?oauth_error=pass")
    assert "/auth/login" in client.get("/erp").headers["Location"], "signed in anyway"
    status, _email, detail = _last_sign_in()
    assert status == "denied"
    assert why in detail


# ── In the provider's own installation ───────────────────────────────────


def test_only_the_super_admin_has_the_page(home, erp_client, erp_admin_client):
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO erp.companies (name, address) VALUES ('F', %s)"
            " RETURNING company_id",
            (HERE,),
        )
        company_id = cur.fetchone()[0]
    for client in (erp_client, erp_admin_client):
        assert client.get("/auth/companies").status_code == 403
        assert client.post("/auth/companies").status_code == 403
        for what in ("open", "remove"):
            address = f"/auth/companies/{company_id}/{what}"
            ask = client.get if what == "open" else client.post
            assert ask(address).status_code == 403
        for page in ("/erp", "/erp/mobile"):
            assert "My Companies" not in client.get(page).text
    stranger = home.test_client()
    assert "/auth/login" in stranger.get("/auth/companies").headers["Location"]


def test_adding_opening_and_removing_a_company(home, erp_super_admin_client):
    client = erp_super_admin_client
    for page in ("/erp", "/erp/mobile"):
        assert "My Companies" in client.get(page).text
    typed = {"name": "Falcon", "address": " Falcon.example.com/erp "}
    assert client.post("/auth/companies", data=typed).status_code == 302
    client.post("/auth/companies", data={**typed, "name": "Falcon <Cycles>"})
    with database.get_conn() as (_conn, cur):
        cur.execute("SELECT company_id, name, address FROM erp.companies")
        [(company_id, name, address)] = cur.fetchall()
    assert (name, address) == ("Falcon <Cycles>", HERE)

    page = client.get("/auth/companies").text
    assert "Falcon &lt;Cycles&gt;" in page
    with home.app_context():
        assert f"super-admin.sh {EMAIL} --key {companies.public_key()}" in page

    answer = client.get(f"/auth/companies/{company_id}/open")
    assert answer.headers["Cache-Control"] == "no-store"
    to = urlsplit(answer.headers["Location"])
    assert f"{to.scheme}://{to.netloc}{to.path}" == f"{HERE}/auth/super-admin"
    said = json.loads(companies._bytes(parse_qs(to.query)["pass"][0].split(".")[0]))
    assert (said["email"], said["to"], said["home"]) == (
        EMAIL,
        HERE,
        "https://home.example.com",
    )
    assert _last_sign_in() == ("success", EMAIL, f"Falcon <Cycles>, {HERE}")

    client.post(f"/auth/companies/{company_id}/remove")
    assert "Falcon" not in client.get("/auth/companies").text
    assert client.get(f"/auth/companies/{company_id}/open").status_code == 404


@pytest.mark.parametrize(
    "name, address, says",
    [
        ("", HERE, "company&#39;s name"),
        ("F", "", "Please enter the address"),
        ("F", "javascript:alert(1)", "Please enter the address"),
        ("F", "https://you@falcon.example.com", "Please enter the address"),
        ("F", "https://falcon.example.com:port", "Please enter the address"),
        ("F", "https://home.example.com/", "the address you are at now"),
    ],
)
def test_what_cannot_be_added(home, erp_super_admin_client, name, address, says):
    answer = erp_super_admin_client.post(
        "/auth/companies", data={"name": name, "address": address}
    )
    assert answer.status_code == 400
    assert says in answer.text


# ── In a company's installation ──────────────────────────────────────────


def test_a_pass_signs_the_super_admin_in_once(company):
    text = _pass(company)
    client = company.test_client()
    client.get("/auth/super-admin", query_string={"pass": text})
    assert "Download All Data" in client.get("/erp").text
    assert _last_sign_in() == (
        "success",
        EMAIL,
        "From the provider's My Companies",
    )
    _refused(company.test_client(), text, "Used before")

    # My Companies leads back to the list this company is on.
    back = client.get("/auth/companies").headers["Location"]
    assert back == f"{HERE}/auth/companies"


def test_nobody_is_asked_for_a_password_after_a_pass(company, erp_super_admin_user):
    def set_hash(value):
        with database.get_conn() as (_conn, cur):
            cur.execute(
                "UPDATE users SET password_hash = %s WHERE user_id = %s",
                (value, erp_super_admin_user),
            )

    set_hash(None)
    try:
        client = company.test_client()
        client.get("/auth/super-admin", query_string={"pass": _pass(company)})
        page = client.get("/erp").text
    finally:
        set_hash("not-a-real-hash")
    assert re.search(r'current-user-has-password"\s+content="yes"', page)


def test_an_older_pass_does_not_work_after_a_younger_one(company):
    older, younger = _pass(company), _pass(company)
    company.test_client().get("/auth/super-admin", query_string={"pass": younger})
    _refused(company.test_client(), older, "Used before")


def test_a_pass_for_another_company(company):
    text = _pass(company, address="https://eagle.example.com")
    _refused(company.test_client(), text, "For https://eagle.example.com")


def test_a_pass_signed_by_another_installation(company, monkeypatch):
    # Which is all a company could make: it has its own SECRET_KEY.
    with monkeypatch.context() as other:
        other.setitem(company.config, "SECRET_KEY", "another installation's key")
        text = _pass(company)
    _refused(company.test_client(), text, "another key")


def test_a_pass_that_was_changed(company):
    body, signature = _pass(company).split(".")
    said = json.loads(companies._bytes(body))
    said["at"] += 1
    changed = companies._text(json.dumps(said).encode())
    _refused(company.test_client(), f"{changed}.{signature}", "another key")


@pytest.mark.parametrize("seconds", [-61, 62])
def test_a_pass_that_is_too_old_or_from_the_future(company, monkeypatch, seconds):
    now = time.time_ns()
    with monkeypatch.context() as clock:
        clock.setattr(companies.time, "time_ns", lambda: now + seconds * 10**9)
        text = _pass(company)
    _refused(company.test_client(), text, "Expired")


@pytest.mark.parametrize("text", ["", ".", "a", "a.b", "é.é", "!!!!.!!!!"])
def test_what_is_no_pass(company, text):
    _refused(company.test_client(), text, "")


def test_a_pass_for_somebody_else(company, erp_admin_user):
    text = _pass(company, email="erp-admin-test-user@example.invalid")
    _refused(company.test_client(), text, "is not the super admin here")


def test_without_a_key_no_pass_works(company):
    text = _pass(company)
    _clear()
    _refused(company.test_client(), text, "No key was stored here")


def test_what_is_no_key(erp_app):
    for key in ("", "short", "ab" * 31, "!" * 64):
        with erp_app.app_context(), pytest.raises(ValueError, match="not the key"):
            companies.trust(key)
