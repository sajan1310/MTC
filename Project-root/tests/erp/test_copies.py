"""Copies of the company's data on its own computer (app/erp/copies.py). What
the computer itself does is in tests/test_windows_scripts.py."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import re
import zipfile

import pytest

import database
from app.erp import copies

NAME = "mtc_20261227_020000.dump"
DUMP = b"PGDMP" + bytes(range(256)) * 40


@pytest.fixture(autouse=True)
def backups(erp_app, tmp_path, monkeypatch):
    monkeypatch.setitem(erp_app.config, "BACKUP_DIR", str(tmp_path))
    monkeypatch.setitem(erp_app.config, "BASE_URL", "https://falcon.example.com/")
    for name in ("mtc_20261226_020000.dump", NAME):
        (tmp_path / name).write_bytes(DUMP)
        checksum = hashlib.sha256(DUMP).hexdigest()
        (tmp_path / f"{name}.sha256").write_text(f"{checksum}  {name}\n")
    (tmp_path / "mtc.env").write_text("SECRET_KEY=x")
    _run("DELETE FROM erp.copy_computers")
    yield tmp_path
    _run("DELETE FROM erp.copy_computers")


def _run(query, *values):
    with database.get_conn() as (_conn, cur):
        cur.execute(query, values)
        return cur.fetchall() if cur.description else None


def _link(client, name="Office PC"):
    """The set-up address in the page, without its host."""
    page = client.post("/copies", data={"name": name})
    assert page.status_code == 200
    return re.search(
        r">https://falcon\.example\.com(/copies/set-up/[\w-]+)<", page.text
    )[1]


def _pair(client, link):
    return client.post("/copies/pair", json={"code": link.rsplit("/", 1)[1]})


@pytest.fixture
def computer(erp_app, erp_super_admin_client):
    """Somebody's PC that has been set up: a browser without a session."""
    pc = erp_app.test_client()
    key = _pair(pc, _link(erp_super_admin_client)).get_json()["key"]
    pc.environ_base["HTTP_AUTHORIZATION"] = f"Bearer {key}"
    return pc


@pytest.mark.parametrize("path", ["/copies", "/copies/1/remove"])
def test_only_a_super_admin_adds_and_removes(
    erp_app, erp_client, erp_admin_client, path
):
    for client in (erp_client, erp_admin_client):
        assert client.post(path, data={"name": "Mine"}).status_code == 403
        assert client.get("/copies").status_code == 403
        assert "Copies on a Computer" not in client.get("/erp").text
    assert erp_app.test_client().post(path).status_code in (302, 401)
    assert _run("SELECT count(*) FROM erp.copy_computers")[0][0] == 0


def test_the_super_admin_has_it_in_both_menus(erp_super_admin_client):
    for page in ("/erp", "/erp/mobile"):
        assert 'href="/copies"' in erp_super_admin_client.get(page).text


def test_a_computer_needs_a_name(erp_super_admin_client):
    page = erp_super_admin_client.post("/copies", data={"name": "  "})
    assert page.status_code == 400
    assert "enter a name" in page.text


def test_setting_up(erp_app, erp_super_admin_client):
    link = _link(erp_super_admin_client, "<b>PC</b>")
    pc = erp_app.test_client()
    page = pc.get(link)
    assert "irm https://falcon.example.com" + link + "/script | iex" in page.text
    assert "&lt;b&gt;PC&lt;/b&gt;" in page.text
    assert page.headers["Referrer-Policy"] == "no-referrer"

    script = pc.get(link + "/script")
    assert script.mimetype == "text/plain"
    given = json.loads(base64.b64decode(re.search(r"\} '([\w+/=]+)'", script.text)[1]))
    assert given["address"] == "https://falcon.example.com"
    assert given["code"] == link.rsplit("/", 1)[1]
    assert "param(" not in pc.get("/copies/collect.ps1").text.split("\n", 1)[0]

    assert "key" in _pair(pc, link).get_json()
    again = _pair(pc, link)
    assert again.status_code == 403, "a link works once"
    assert pc.get(link).status_code == 404
    assert "used or is too old" in pc.get(link + "/script").text


def test_a_link_lasts_a_day(erp_app, erp_super_admin_client):
    link = _link(erp_super_admin_client)
    _run("UPDATE erp.copy_computers SET code_until = NOW() - INTERVAL '1 second'")
    pc = erp_app.test_client()
    assert pc.get(link).status_code == 404
    assert _pair(pc, link).status_code == 403
    assert "too old" in erp_super_admin_client.get("/copies").text


@pytest.mark.parametrize("body", [None, [], {}, {"code": None}, {"code": ["x"]}])
def test_pairing_with_nonsense(erp_app, erp_super_admin_client, body):
    _link(erp_super_admin_client)
    answer = erp_app.test_client().post("/copies/pair", json=body)
    assert answer.status_code == 403


def test_collecting(computer, erp_super_admin_client):
    newest = computer.get("/copies/newest").get_json()
    assert newest["name"] == NAME
    file = computer.get(f"/copies/file/{NAME}")
    assert file.data == DUMP
    assert hashlib.sha256(file.data).hexdigest() == newest["sha256"]

    book = computer.get("/copies/workbook")
    assert book.headers["X-Checksum"] == hashlib.sha256(book.data).hexdigest()
    names = zipfile.ZipFile(io.BytesIO(book.data)).read("xl/workbook.xml").decode()
    assert "Users" in names
    assert "Copy computers" not in names

    assert "no copy yet" in erp_super_admin_client.get("/copies").text
    assert computer.post("/copies/done", json={"name": NAME}).status_code == 200
    assert "Last copy" in erp_super_admin_client.get("/copies").text
    log = _run(
        "SELECT detail FROM erp.activity_log WHERE action = 'copies_collected'"
        " ORDER BY id DESC LIMIT 2"
    )
    assert "Office PC: mtc_" in log[1][0]


def test_the_newest_one_only_if_it_was_checked(computer, backups):
    (backups / f"{NAME}.sha256").unlink()
    assert computer.get("/copies/newest").status_code == 404


@pytest.mark.parametrize(
    "name", ["mtc.env", "..%2Fmtc.env", f"{NAME}.sha256", "mtc_20200101_000000.dump"]
)
def test_nothing_but_backups(computer, name):
    assert computer.get(f"/copies/file/{name}").status_code == 404


def test_the_key_opens_nothing_else(computer):
    for page in ("/copies", "/erp", "/auth/companies"):
        assert computer.get(page).status_code in (302, 401)
    assert computer.post("/erp/company/data").status_code in (302, 400, 401)


ADDRESSES = [
    ("GET", "/copies/newest"),
    ("GET", f"/copies/file/{NAME}"),
    ("GET", "/copies/workbook"),
    ("POST", "/copies/done"),
]


@pytest.mark.parametrize(("method", "path"), ADDRESSES)
def test_no_copies_without_a_key(
    erp_app, erp_super_admin_client, computer, method, path
):
    good = computer.environ_base["HTTP_AUTHORIZATION"]
    for sent in (
        None,
        "Bearer",
        "Bearer x",
        good + "x",
        good.replace("Bearer", "Basic"),
    ):
        headers = {"Authorization": sent} if sent else {}
        answer = erp_app.test_client().open(path, method=method, headers=headers)
        assert answer.status_code == 403, sent
    # A signed-in browser is no computer either.
    assert erp_super_admin_client.open(path, method=method).status_code == 403

    (number,) = _run("SELECT computer_id FROM erp.copy_computers")[0]
    erp_super_admin_client.post(f"/copies/{number}/remove")
    assert computer.open(path, method=method).status_code == 403, "off the list"


def test_another_site_cannot_use_a_signed_in_browser(
    erp_app, erp_super_admin_client, computer, monkeypatch
):
    """The PC has no page to take a CSRF token from, so its two addresses ask
    for none. A session must then count for nothing there, and the addresses
    where it does count must go on asking."""
    before = _run("SELECT * FROM erp.copy_computers")
    monkeypatch.setitem(erp_app.config, "WTF_CSRF_ENABLED", True)
    browser = erp_super_admin_client
    (number,) = _run("SELECT computer_id FROM erp.copy_computers")[0]

    assert browser.post("/copies", data={"name": "Theirs"}).status_code == 400
    assert browser.post(f"/copies/{number}/remove").status_code == 400
    assert browser.post("/copies/pair", json={"code": "guess"}).status_code == 403
    assert browser.post("/copies/done", json={"name": NAME}).status_code == 403
    assert _run("SELECT * FROM erp.copy_computers") == before

    assert computer.post("/copies/done", json={"name": NAME}).status_code == 200


def test_nothing_in_the_database_opens_anything(computer):
    stored = str(_run("SELECT * FROM erp.copy_computers"))
    key = computer.environ_base["HTTP_AUTHORIZATION"].split()[1]
    assert key not in stored
    assert hashlib.sha256(key.encode()).hexdigest() in stored


def test_a_computer_that_stops_is_told(erp_app, erp_super_admin_client):
    with erp_app.app_context():
        assert copies.health() == {"computers": 0, "late": 0, "ok": True}
        link = _link(erp_super_admin_client)
        assert copies.health()["computers"] == 0, "not set up yet"
        _pair(erp_app.test_client(), link)
        assert copies.health()["ok"]
        for column in ("set_up_at", "last_copy_at"):
            _run(f"UPDATE erp.copy_computers SET {column} = NOW() - INTERVAL '5 days'")
            assert copies.health() == {"computers": 1, "late": 1, "ok": False}
        assert "Is it switched on?" in erp_super_admin_client.get("/copies").text
        _run("UPDATE erp.copy_computers SET last_copy_at = NOW()")
        assert copies.health()["ok"]
