"""The first visit to a new installation (app/auth/first_setup.py)."""

from __future__ import annotations

import base64
import re
import subprocess
import sys
import threading
import uuid
from pathlib import Path

import pytest

import database
from app import create_app
from app.auth import first_setup

PASSWORD = "Strong#Pass1"
PICTURE = "data:image/png;base64," + base64.b64encode(b"picture").decode()


@pytest.fixture
def new_installation(monkeypatch):
    """The test database as a new one: no administrator, no company."""
    monkeypatch.setattr(first_setup, "_done", False)
    monkeypatch.setattr(first_setup, "_logged", False)
    app = create_app("testing")
    app.config["WTF_CSRF_ENABLED"] = False
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE users SET role = 'was_' || role WHERE role IN ('admin', 'super_admin')"
        )
        cur.execute("DELETE FROM erp.company_settings")
    yield app
    with database.get_conn() as (_conn, cur):
        cur.execute("DELETE FROM erp.company_settings")
        cur.execute(
            "DELETE FROM erp.activity_log WHERE user_id IN"
            " (SELECT user_id FROM users WHERE email LIKE 'setup-%@example.com')"
        )
        cur.execute("DELETE FROM users WHERE email LIKE 'setup-%@example.com'")
        cur.execute(
            "UPDATE users SET role = substr(role, 5) WHERE role LIKE 'was\\_%admin'"
        )


def _answers(app, **changes):
    return {
        "code": first_setup.setup_code(app.config["SECRET_KEY"]),
        "company": {"name": "Falcon Cycles", "gstin": "27abcde1234f1z5"},
        "logo": PICTURE,
        "name": "Asha",
        "email": f"setup-{uuid.uuid4().hex[:8]}@example.com",
        "password": PASSWORD,
        "confirm_password": PASSWORD,
        **changes,
    }


def _stored():
    with database.get_conn() as (_conn, cur):
        cur.execute("SELECT name, gstin, logo_data_url FROM erp.company_settings")
        company = cur.fetchone()
        cur.execute("SELECT email, role FROM users WHERE email LIKE 'setup-%'")
        return company, cur.fetchall()


def test_the_sign_in_and_sign_up_pages_lead_to_the_setup(new_installation):
    client = new_installation.test_client()
    for page in ("/auth/login", "/auth/signup"):
        assert client.get(page).headers["Location"].endswith("/auth/setup")
    assert b'id="setup-form"' in client.get("/auth/setup").data


def test_one_form_makes_the_company_and_its_administrator(new_installation):
    client = new_installation.test_client()
    answers = _answers(new_installation)
    made = client.post("/auth/api/setup", json=answers)
    assert made.status_code == 201, made.get_json()
    assert _stored() == (
        ("Falcon Cycles", "27ABCDE1234F1Z5", PICTURE),
        [(answers["email"], "super_admin")],
    )

    # Signed in, as somebody who may change the details again.
    page = client.get("/erp").get_data(as_text=True)
    assert "Falcon Cycles ERP" in page and 'id="companyForm"' in page

    signed_in = new_installation.test_client().post(
        "/auth/api/login", json={"email": answers["email"], "password": PASSWORD}
    )
    assert signed_in.status_code == 200


def test_once_only(new_installation, monkeypatch):
    client = new_installation.test_client()
    first = client.post("/auth/api/setup", json=_answers(new_installation))
    assert first.status_code == 201
    # Another worker, which has not seen the administrator yet.
    monkeypatch.setattr(first_setup, "_done", False)
    stranger = new_installation.test_client()
    again = stranger.post("/auth/api/setup", json=_answers(new_installation))
    assert again.status_code == 409
    assert stranger.get("/auth/setup").headers["Location"].endswith("/auth/login")
    assert b'id="login-form"' in stranger.get("/auth/login").data
    assert len(_stored()[1]) == 1


def test_a_deactivated_administrator_still_means_it_is_not_new(new_installation):
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO users (name, email, role, deleted_at)"
            " VALUES ('Gone', 'setup-gone@example.com', 'admin', NOW())"
        )
    assert not first_setup.needed()


@pytest.mark.parametrize("code", ["", None, "AAAA-AAAA-AAAA", 7, ["x"]])
def test_nothing_without_the_code(new_installation, code):
    refused = new_installation.test_client().post(
        "/auth/api/setup", json=_answers(new_installation, code=code)
    )
    assert refused.status_code == 403
    assert refused.get_json()["step"] == 1
    assert _stored() == (None, [])


def test_the_code_is_read_as_people_type_it(new_installation):
    key = new_installation.config["SECRET_KEY"]
    code = first_setup.setup_code(key)
    assert re.fullmatch(r"([A-Z2-7]{4}-){2}[A-Z2-7]{4}", code)
    assert first_setup.is_setup_code(f" {code.lower().replace('-', ' ')} ", key)
    assert not first_setup.is_setup_code(code, key + "x")


@pytest.mark.parametrize(
    "changes, step, words",
    [
        ({"company": {"name": " "}}, 1, "needs a name"),
        ({"company": None}, 1, "needs a name"),
        ({"company": {"name": "F", "gstin": "1"}}, 1, "GSTIN"),
        ({"logo": "data:image/svg+xml;base64,AAAA"}, 1, "logo"),
        ({"email": "nobody"}, 2, "email"),
        ({"password": "weak", "confirm_password": "weak"}, 2, "8 characters"),
        ({"confirm_password": "Other#Pass1"}, 2, "do not match"),
        ({"name": ""}, 2, "required"),
    ],
)
def test_a_mistake_saves_nothing_and_names_its_step(
    new_installation, changes, step, words
):
    refused = new_installation.test_client().post(
        "/auth/api/setup", json=_answers(new_installation, **changes)
    )
    body = refused.get_json()
    assert (refused.status_code, body["step"]) == (400, step)
    assert words in body["error"]
    assert _stored() == (None, [])


def test_somebody_who_had_signed_up_already_becomes_the_administrator(
    new_installation,
):
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO users (name, email, role)"
            " VALUES ('A', 'setup-early@example.com', 'pending_approval')"
        )
    made = new_installation.test_client().post(
        "/auth/api/setup",
        json=_answers(new_installation, email="Setup-Early@example.com"),
    )
    assert made.status_code == 201
    assert _stored()[1] == [("setup-early@example.com", "super_admin")]


def test_of_two_at_once_one_wins(new_installation):
    answers = [_answers(new_installation, company={"name": n}) for n in ("One", "Two")]
    start, results = threading.Barrier(2), {}

    def send(answer):
        client = new_installation.test_client()
        start.wait()
        response = client.post("/auth/api/setup", json=answer)
        results[answer["company"]["name"]] = response.status_code

    threads = [threading.Thread(target=send, args=(answer,)) for answer in answers]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(results.values()) == [201, 409]
    company, users = _stored()
    assert results[company[0]] == 201 and len(users) == 1


def test_without_a_database_the_sign_in_page_opens(new_installation, monkeypatch):
    def down(*_args, **_kwargs):
        raise ConnectionError("no database")

    with monkeypatch.context() as patch:
        patch.setattr(database, "get_conn", down)
        assert not first_setup.needed()
    assert not first_setup._done


def test_the_log_names_the_code_once(new_installation, caplog):
    client = new_installation.test_client()
    client.get("/auth/setup")
    client.get("/auth/setup")
    code = first_setup.setup_code(new_installation.config["SECRET_KEY"])
    assert caplog.text.count(code) == 1


def test_the_link_for_the_operator():
    root = Path(__file__).resolve().parents[2]
    env = {"SECRET_KEY": "k" * 40, "BASE_URL": "https://erp.example.com/"}
    printed = subprocess.run(
        [sys.executable, "scripts/setup_link.py"],
        cwd=root,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    code = first_setup.setup_code("k" * 40)
    assert printed == f"https://erp.example.com/auth/setup#code={code}\n"
