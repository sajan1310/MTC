"""Company Logo RPC tests, ported behavior from Apps_Script/utils.js's
saveLogo/getLogo/clearLogo.

erp.company_settings is a true singleton (always id=1, no per-test
isolation via unique names like every other module's tests use) -- each
test below is written to be correct regardless of what a previous test
left behind, rather than assuming a pristine initial state.
"""

from __future__ import annotations

import base64
import io
import json
import re
import uuid
from pathlib import Path

import pytest
from PIL import Image

import database
from app.erp.services import company_settings_service


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def test_save_then_get_logo_round_trips(erp_client, erp_admin_client):
    chunks = ["data:image/png;base64,AAAA", "BBBB", "CCCC"]
    saved = _rpc(erp_admin_client, "saveLogo", [chunks], mutation=True)
    assert saved.status_code == 200
    assert saved.get_json()["success"] is True

    fetched = _rpc(erp_client, "getLogo")
    assert fetched.status_code == 200
    body = fetched.get_json()
    assert body["success"] is True
    assert (
        body["data"] == "data:image/png;base64,AAAABBBBCCCC"
    )  # chunks rejoined, not chunked server-side


def test_save_logo_overwrites_previous_value(erp_client, erp_admin_client):
    _rpc(erp_admin_client, "saveLogo", [["first-value"]], mutation=True)
    _rpc(erp_admin_client, "saveLogo", [["second-value"]], mutation=True)

    fetched = _rpc(erp_client, "getLogo").get_json()
    assert (
        fetched["data"] == "second-value"
    )  # singleton row -- second save replaces, doesn't append


def test_save_logo_rejects_empty_chunks(erp_admin_client):
    resp = _rpc(erp_admin_client, "saveLogo", [[]], mutation=True)
    body = resp.get_json()
    assert body["success"] is False


def test_clear_logo_removes_it(erp_client, erp_admin_client):
    _rpc(erp_admin_client, "saveLogo", [["some-logo-data"]], mutation=True)
    cleared = _rpc(erp_admin_client, "clearLogo", mutation=True)
    assert cleared.get_json()["success"] is True

    fetched = _rpc(erp_client, "getLogo").get_json()
    assert fetched["success"] is True
    assert fetched["data"] is None


def test_get_logo_before_any_save_is_null_not_an_error(erp_client, erp_admin_client):
    _rpc(
        erp_admin_client, "clearLogo", mutation=True
    )  # guarantee a clean slate regardless of test order

    fetched = _rpc(erp_client, "getLogo").get_json()
    assert fetched["success"] is True
    assert fetched["data"] is None


# ── The company's details ────────────────────────────────────────────────

DETAILS = {
    "name": "Shiv & Sons Cycles",
    "legal_name": "Shiv Trading Co.",
    "address": "12, Main Road,\n  Ludhiana",
    "phone": "98000-00000",
    "email": "office@example.invalid",
    "gstin": "03aaaaa0000a1z5",
}
PNG = "data:image/png;base64," + base64.b64encode(
    company_settings_service.draw_icon(48, "X", None)
).decode("ascii")


@pytest.fixture
def settings(erp_app):
    """Puts one row of settings in place, and the old one back afterwards."""

    def run(sql, args=()):
        with erp_app.app_context(), database.get_conn() as (conn, cur):
            cur.execute(sql, args)
            rows = cur.fetchall() if cur.description else None
            conn.commit()
            return rows

    def put(**values):
        run("DELETE FROM erp.company_settings")
        if values:
            run(
                f"INSERT INTO erp.company_settings (id, {', '.join(values)}) "
                f"VALUES (1, {', '.join(['%s'] * len(values))})",
                tuple(values.values()),
            )

    before = run("SELECT * FROM erp.company_settings")
    put()
    yield put
    run("DELETE FROM erp.company_settings")
    if before:
        run(
            f"INSERT INTO erp.company_settings VALUES ({', '.join(['%s'] * len(before[0]))})",
            before[0],
        )


def test_saved_details_are_on_every_page(erp_admin_client, settings):
    saved = _rpc(erp_admin_client, "saveCompany", [DETAILS], mutation=True).get_json()
    assert saved["success"], saved
    assert saved["data"]["address"] == "12, Main Road, Ludhiana"
    assert saved["data"]["gstin"] == "03AAAAA0000A1Z5"
    assert _rpc(erp_admin_client, "getCompany").get_json()["data"] == saved["data"]

    desktop, mobile = (
        erp_admin_client.get("/erp").text,
        erp_admin_client.get("/erp/mobile").text,
    )
    for page in (desktop, mobile):
        given = re.search(r"window\.COMPANY = (\{.*?\});", page)
        assert json.loads(given[1]) == saved["data"]
    assert "<title>Shiv &amp; Sons Cycles ERP</title>" in desktop
    assert "Shiv Trading Co." in desktop
    sign_in = erp_admin_client.application.test_client().get("/auth/login").text
    assert "Shiv &amp; Sons Cycles" in sign_in

    app = erp_admin_client.get("/erp/mobile/manifest.json").get_json()
    assert app["id"] == app["start_url"] == "/erp/mobile"
    assert (app["name"], app["short_name"]) == (
        "Shiv & Sons Cycles Mobile",
        "S&S Mobile",
    )


@pytest.mark.parametrize(
    "wrong, said",
    [
        ({"name": " "}, "needs a name"),
        ({"gstin": "03AFIPS"}, "15 letters and digits"),
        ({"address": "x" * 301}, "Address can be 300"),
    ],
)
def test_what_cannot_be_saved(erp_admin_client, settings, wrong, said):
    settings(name="As it was")
    answer = _rpc(
        erp_admin_client, "saveCompany", [DETAILS | wrong], mutation=True
    ).get_json()
    assert not answer["success"]
    assert said in answer["message"]
    assert (
        _rpc(erp_admin_client, "getCompany").get_json()["data"]["name"] == "As it was"
    )


def test_only_an_admin_may_change_them(erp_client, settings):
    settings(name="As it was")
    answer = _rpc(erp_client, "saveCompany", [DETAILS], mutation=True)
    assert answer.status_code == 403
    assert _rpc(erp_client, "getCompany").get_json()["data"]["name"] == "As it was"
    assert "Company Details" not in erp_client.get("/erp").text


@pytest.mark.parametrize("method, args", [("saveLogo", [["x"]]), ("clearLogo", [])])
def test_only_an_admin_may_change_the_logo(
    erp_client, erp_admin_client, erp_super_admin_client, method, args
):
    assert _rpc(erp_client, method, args, mutation=True).status_code == 403
    assert "logo-upload-input" not in erp_client.get("/erp").text
    for allowed in (erp_admin_client, erp_super_admin_client):
        assert _rpc(allowed, method, args, mutation=True).status_code == 200
        assert "logo-upload-input" in allowed.get("/erp").text


def test_a_new_installation_names_nobody(erp_app, erp_client, settings):
    """No other company's name, address or logo may turn up in one."""
    visitor = erp_app.test_client()
    pages = [
        visitor.get("/auth/login"),
        visitor.get("/auth/signup"),
        visitor.get("/erp/offline.html"),
        visitor.get("/erp/mobile/offline.html"),
        visitor.get("/erp/manifest.json"),
        erp_client.get("/erp"),
        erp_client.get("/erp/mobile"),
    ]
    for page in pages:
        assert page.status_code == 200, page.request.path
        seen = re.sub(r"maharaja-erp-[\w-]+", "", page.text)
        assert "maharaja" not in seen.lower(), page.request.path
        assert "img/logo" not in seen, page.request.path
        assert "erp/icons/" not in seen, page.request.path
    assert pages[4].get_json()["name"] == "ERP"


def test_an_uploaded_logo_replaces_the_one_that_came_with_the_code(
    erp_app, erp_admin_client, settings
):
    visitor = erp_app.test_client()
    settings(name="First", logo_file="img/logo.webp")
    assert "/static/img/logo.webp" in visitor.get("/auth/login").text
    icons = visitor.get("/erp/manifest.json").get_json()["icons"]
    assert icons[0]["src"] == "/static/erp/icons/icon-192.png"

    _rpc(erp_admin_client, "saveLogo", [[PNG]], mutation=True)
    page = visitor.get("/auth/login").text
    assert "/static/img/logo.webp" not in page
    logo = visitor.get(re.search(r'src="(/erp/company/logo\?v=\d+)"', page)[1])
    assert logo.mimetype == "image/png"
    assert logo.headers["X-Content-Type-Options"] == "nosniff"
    icons = visitor.get("/erp/manifest.json").get_json()["icons"]
    icon = visitor.get(icons[1]["src"])
    with Image.open(io.BytesIO(icon.data)) as picture:
        assert picture.size == (512, 512)
        assert picture.getpixel((1, 1)) == (255, 255, 255)


@pytest.mark.parametrize(
    "logo",
    [
        "data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4=",
        "data:text/html;base64,PGgxPg==",
        "data:image/png;base64,not base64",
        "nonsense",
    ],
)
def test_nothing_but_a_picture_is_served_as_the_logo(erp_app, settings, logo):
    settings(name="First", logo_data_url=logo)
    visitor = erp_app.test_client()
    assert visitor.get("/erp/company/logo").status_code == 404
    assert visitor.get("/erp/company/icon-192.png").mimetype == "image/png"
    assert visitor.get("/erp/company/icon-9999.png").status_code == 404


def test_a_damaged_picture_still_gives_an_icon():
    icon = company_settings_service.draw_icon(192, "AB", b"\x89PNG and then nothing")
    assert icon.startswith(b"\x89PNG")


def test_the_sign_in_page_opens_without_a_database(erp_app, settings, monkeypatch):
    settings(name="Seen Before")
    visitor = erp_app.test_client()
    assert "Seen Before" in visitor.get("/auth/login").text

    def down(*_args, **_kwargs):
        raise ConnectionError("no database")

    with monkeypatch.context() as patch:
        patch.setattr(database, "get_conn", down)
        page = visitor.get("/auth/login")
    assert page.status_code == 200
    assert "Seen Before" in page.text


MIGRATION = Path(company_settings_service.__file__).parents[3] / (
    "migrations/erp/064_company_details.sql"
)


@pytest.mark.parametrize("in_use", [True, False])
def test_the_migration_fills_in_a_database_in_use_and_no_other(erp_app, in_use):
    with erp_app.app_context(), database.get_conn() as (conn, cur):
        try:
            cur.execute("DELETE FROM erp.company_settings")
            cur.execute("INSERT INTO erp.company_settings (logo_data_url) VALUES ('x')")
            # Only what the migration asks about, for this transaction alone.
            cur.execute("TRUNCATE erp.items, erp.po_headers, erp.production CASCADE")
            if in_use:
                cur.execute("INSERT INTO erp.items (item_name) VALUES ('Frame')")
            cur.execute(MIGRATION.read_text(encoding="utf-8"))
            cur.execute(
                "SELECT logo_data_url, name <> '', address <> '', gstin <> '' "
                "FROM erp.company_settings"
            )
            assert cur.fetchall() == [("x", in_use, in_use, in_use)]
        finally:
            conn.rollback()
