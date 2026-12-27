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
from app.auth import companies, first_setup
from app.erp.services import company_settings_service

PASSWORD = "Strong#Pass1"
MIGRATION = (
    Path(__file__).resolve().parents[2] / "migrations/erp/065_one_super_admin.sql"
)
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
        [(answers["email"], "admin")],
    )

    # Signed in, as somebody who may change the details again.
    page = client.get("/erp").get_data(as_text=True)
    assert "Falcon Cycles ERP" in page
    assert 'id="companyForm"' in page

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
    assert first_setup.state() == first_setup.DONE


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
    assert _stored()[1] == [("setup-early@example.com", "admin")]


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
    assert results[company[0]] == 201
    assert len(users) == 1


def test_without_a_database_the_sign_in_page_opens(new_installation, monkeypatch):
    def down(*_args, **_kwargs):
        raise ConnectionError("no database")

    with monkeypatch.context() as patch:
        patch.setattr(database, "get_conn", down)
        assert first_setup.state() == first_setup.DONE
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


# ── The provider's own account ───────────────────────────────────────────


def _super_admin(app, email="setup-provider@example.com"):
    with app.app_context():
        return first_setup.add_super_admin(email, "Provider")


def test_with_a_super_admin_the_company_can_still_be_set_up(new_installation):
    _super_admin(new_installation)
    client = new_installation.test_client()
    sign_in = client.get("/auth/login")
    assert sign_in.status_code == 200, "the super admin has to get in"
    assert "Set up your company" in sign_in.text
    assert "The provider of this system has an account here too" in client.get(
        "/auth/setup"
    ).text.replace("\n", " ")

    made = client.post("/auth/api/setup", json=_answers(new_installation))
    assert made.status_code == 201
    assert sorted(role for _email, role in _stored()[1]) == ["admin", "super_admin"]
    afterwards = new_installation.test_client().get("/auth/login").text
    assert "Set up your company" not in afterwards


def test_without_a_super_admin_nobody_is_said_to_look_in(new_installation):
    page = new_installation.test_client().get("/auth/setup").text
    assert "provider of this system" not in page


def test_a_super_admin_who_names_the_company_ends_the_setup(new_installation):
    user = _super_admin(new_installation)
    with database.get_conn() as (_conn, cur):
        company_settings_service.store_details(cur, {"name": "F"}, user["user_id"])
    assert first_setup.state() == first_setup.DONE


def test_the_setup_cannot_take_over_the_super_admin(new_installation):
    _super_admin(new_installation)
    refused = new_installation.test_client().post(
        "/auth/api/setup",
        json=_answers(new_installation, email="Setup-Provider@example.com"),
    )
    assert (refused.status_code, refused.get_json()["step"]) == (400, 2)
    assert _stored() == (None, [("setup-provider@example.com", "super_admin")])
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT password_hash FROM users WHERE email = 'setup-provider@example.com'"
        )
        assert cur.fetchone() == (None,)


def test_whoever_signed_up_with_the_providers_address_is_out(new_installation):
    """A sign-up does not prove whose the address is."""
    taken = _answers(new_installation, email="setup-provider@example.com")
    stranger = new_installation.test_client()
    assert stranger.post("/auth/api/setup", json=taken).status_code == 201
    assert stranger.get("/erp").status_code == 200

    user = _super_admin(new_installation)
    assert (user["name"], user["password_hash"]) == ("Asha", None)
    assert "/auth/login" in stranger.get("/erp").headers["Location"]
    again = new_installation.test_client().post(
        "/auth/api/login", json={"email": taken["email"], "password": PASSWORD}
    )
    assert again.status_code == 401


def test_the_super_admin_keeps_the_password_when_it_is_done_again(new_installation):
    _super_admin(new_installation)
    with database.get_conn() as (_conn, cur):
        cur.execute("UPDATE users SET password_hash = 'h' WHERE role = 'super_admin'")
    assert _super_admin(new_installation)["password_hash"] == "h"


def test_the_companys_administrator_sees_that_one_was_added(new_installation):
    _super_admin(new_installation)
    client = new_installation.test_client()
    client.post("/auth/api/setup", json=_answers(new_installation))
    log = client.post(
        "/api/erp/rpc/getActivityLog", json={"args": [{"action": "super_admin_added"}]}
    ).get_json()
    assert log["success"]
    assert "setup-provider@example.com" in str(log["data"])
    users = client.post("/api/erp/rpc/getUsersData", json={"args": []}).get_json()
    assert "setup-provider@example.com" in str(users["data"])


def test_the_command_prints_a_link_that_sets_the_password(new_installation):
    root = Path(__file__).resolve().parents[2]
    config = new_installation.config
    with new_installation.app_context():
        key = companies.public_key()
    done = subprocess.run(
        [sys.executable, "scripts/super_admin.py", "Setup-Me@example.com", "Me"]
        + ["--key", key],
        cwd=root,
        env={
            "SECRET_KEY": config["SECRET_KEY"],
            "BASE_URL": "https://erp.example.com",
            "DATABASE_URL": "postgresql://{DB_USER}:{DB_PASS}@{DB_HOST}/{DB_NAME}".format(
                **config
            ),
        },
        capture_output=True,
        text=True,
    )
    assert done.returncode == 0, done.stderr
    link = done.stdout.strip().splitlines()[-1]
    address, token = link.rsplit("/", 1)
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "DELETE FROM erp.app_settings WHERE key = 'companies_key' RETURNING value"
        )
        assert cur.fetchone() == (key,)
    assert address == "https://erp.example.com/auth/reset-password"

    client = new_installation.test_client()
    chosen = {"token": token, "password": PASSWORD, "confirm_password": PASSWORD}
    assert client.post("/auth/api/reset-password", json=chosen).status_code == 200
    signed_in = client.post(
        "/auth/api/login", json={"email": "setup-me@example.com", "password": PASSWORD}
    )
    assert signed_in.status_code == 200
    assert "Download All Data" in client.get("/erp").text


def test_there_is_only_one_super_admin(new_installation):
    _super_admin(new_installation, "setup-first@example.com")
    with new_installation.app_context():
        with pytest.raises(first_setup.AccountRefused, match="setup-first@example.com"):
            first_setup.add_super_admin("setup-second@example.com", "Second")
    assert _stored()[1] == [("setup-first@example.com", "super_admin")]

    with new_installation.app_context():
        first_setup.add_super_admin("setup-second@example.com", "Second", replace=True)
    assert sorted(_stored()[1]) == [
        ("setup-first@example.com", "user"),
        ("setup-second@example.com", "super_admin"),
    ]


def test_a_database_with_several_is_settled_on_one(new_installation):
    with database.get_conn() as (_conn, cur):
        cur.execute("DROP INDEX users_one_super_admin")
        for n in range(3):
            cur.execute(
                "INSERT INTO users (name, email, role) VALUES ('S', %s, 'super_admin')",
                (f"setup-{n}@example.com",),
            )
        # What the deploy does with such a database: it warns, and goes on.
        cur.execute(MIGRATION.read_text())
        cur.execute("SELECT to_regclass('users_one_super_admin')")
        assert cur.fetchone() == (None,)
        assert "Several super admins" in _conn.notices[-1]
    with new_installation.app_context():
        first_setup.add_super_admin("setup-1@example.com", "S", replace=True)
    assert sorted(role for _email, role in _stored()[1]) == [
        "super_admin",
        "user",
        "user",
    ]
    with database.get_conn() as (_conn, cur):
        cur.execute("SELECT to_regclass('users_one_super_admin')")
        assert cur.fetchone() != (None,)


def test_no_address_no_account():
    root = Path(__file__).resolve().parents[2]
    done = subprocess.run(
        [sys.executable, "scripts/super_admin.py", "nobody"],
        cwd=root,
        env={"SECRET_KEY": "k" * 40},
        capture_output=True,
        text=True,
    )
    assert done.returncode == 2
    assert "your e-mail address" in done.stderr
