"""Download All Data (app/erp/services/data_export.py): who may, and what is in
the file."""

from __future__ import annotations

import io
import re
import uuid
import zipfile
from html import unescape

import pytest

import database

ADDRESS = "/erp/company/data"


@pytest.fixture
def item(erp_app):
    name = f"=1+1 ਹੈਂਡਲ {uuid.uuid4().hex[:8]}"
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO erp.items (item_name, image) VALUES (%s, %s) RETURNING id",
            (name, "data:image/png;base64," + "A" * 50_000),
        )
        item_id = cur.fetchone()[0]
    yield name
    with database.get_conn() as (_conn, cur):
        cur.execute("DELETE FROM erp.items WHERE id = %s", (item_id,))


def _sheets(data: bytes) -> dict[str, str]:
    """Each sheet's XML by its name. Text cells are written into the sheet."""
    with zipfile.ZipFile(io.BytesIO(data)) as book:
        assert book.testzip() is None
        names = re.findall(
            r'<sheet name="([^"]+)"', book.read("xl/workbook.xml").decode()
        )
        return {
            unescape(name): unescape(
                book.read(f"xl/worksheets/sheet{number}.xml").decode()
            )
            for number, name in enumerate(names, start=1)
        }


def test_only_a_super_admin(erp_app, erp_client, erp_admin_client):
    for client in (erp_client, erp_admin_client):
        assert client.post(ADDRESS).status_code == 403
        for page in ("/erp", "/erp/mobile"):
            assert "Download All Data" not in client.get(page).text
    assert erp_app.test_client().post(ADDRESS).status_code in (302, 401)

    # And their super admin can see that somebody tried.
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT status, user_role FROM erp.activity_log"
            " WHERE action = 'download_all_data' ORDER BY logged_at DESC LIMIT 1"
        )
        assert cur.fetchone() == ("denied", "admin")


def test_the_file(erp_super_admin_client, item):
    for page in ("/erp", "/erp/mobile"):
        assert "Download All Data" in erp_super_admin_client.get(page).text
    answer = erp_super_admin_client.post(ADDRESS)
    assert answer.status_code == 200
    assert answer.headers["Cache-Control"] == "no-store"
    assert re.search(
        r"data \d{4}-\d\d-\d\d\.xlsx", answer.headers["Content-Disposition"]
    )

    sheets = _sheets(answer.data)
    assert "Items" in sheets["Contents"]
    assert "Users" in sheets["Contents"]
    assert item in sheets["Items"]
    assert "<f>" not in "".join(sheets.values()), "a name became a formula"
    assert "(picture)" in sheets["Items"]
    assert "base64" not in sheets["Items"]


def test_no_secrets_in_it(erp_super_admin_client):
    with database.get_conn() as (_conn, cur):
        # Other tests' accounts have "x".
        cur.execute("SELECT password_hash FROM users WHERE length(password_hash) > 10")
        hashes = [row[0] for row in cur.fetchall()]
    assert hashes
    sheets = _sheets(erp_super_admin_client.post(ADDRESS).data)
    everything = "".join(sheets.values())
    assert not [stored for stored in hashes if stored in everything]
    assert "Password hash" not in everything
    for left_out in ("App settings", "Bom access tokens", "Password reset tokens"):
        assert left_out not in sheets
        assert left_out not in sheets["Contents"]
