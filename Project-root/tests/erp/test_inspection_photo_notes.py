"""noteInspectionPhoto: what the tablet saw become of a photo that never
reached the server (asked 2026-12-10).

The store room took inspection photos that "did not show up". Every photo
that had reached the server was saved; the others had stopped on the tablet
-- the camera came back with none, the upload failed, Android closed the app
-- and nothing on record said so. The tablet now notes each one. The note
changes nothing; the call is the record, in the activity log with its user
and device.
"""

from __future__ import annotations

import uuid

import psycopg2.extras
import pytest

import database
from app.erp.services import inspection_service

pytestmark = pytest.mark.integration


def _rpc(client, method, args=None):
    return client.post(
        f"/api/erp/rpc/{method}",
        json={"args": args or []},
        headers={"X-Mutation-Id": str(uuid.uuid4())},
    )


def _notes(app, key) -> list[dict]:
    with app.app_context():
        with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
            _conn,
            cur,
        ):
            cur.execute(
                "SELECT status, args, detail FROM erp.activity_log "
                "WHERE action = 'noteInspectionPhoto' AND args::text LIKE %s ORDER BY id",
                (f"%{key}%",),
            )
            return [dict(r) for r in cur.fetchall()]


def _forget(app, key) -> None:
    with app.app_context():
        with database.get_conn() as (_conn, cur):
            cur.execute(
                "DELETE FROM erp.activity_log WHERE action = 'noteInspectionPhoto' "
                "AND args::text LIKE %s",
                (f"%{key}%",),
            )


@pytest.fixture
def row_key(erp_app):
    key = f"photo-note-{uuid.uuid4().hex[:8]}|20 inch|"
    yield key
    _forget(erp_app, key)


@pytest.mark.parametrize("event", sorted(inspection_service.PHOTO_NOTES))
def test_each_note_is_taken_and_lands_in_the_activity_log(
    erp_app, erp_client, row_key, event
):
    body = _rpc(erp_client, "noteInspectionPhoto", [7, row_key, event]).get_json()
    assert body["success"] is True, body["message"]
    assert body["data"] == {"event": event}

    notes = _notes(erp_app, row_key)
    assert len(notes) == 1
    assert notes[0]["status"] == "success"
    assert notes[0]["args"] == {"row_idx": 7, "item_key": row_key, "event": event}


def test_a_note_changes_nothing_on_the_lot(erp_app, erp_client, row_key):
    """No inspection is started, no lot touched: the lot needn't even exist."""
    with erp_app.app_context():
        with database.get_conn() as (_conn, cur):
            cur.execute("SELECT count(*) FROM erp.lot_inspections")
            before = cur.fetchone()[0]
    body = _rpc(
        erp_client, "noteInspectionPhoto", [987654321, row_key, "not_saved"]
    ).get_json()
    assert body["success"] is True
    with erp_app.app_context():
        with database.get_conn() as (_conn, cur):
            cur.execute("SELECT count(*) FROM erp.lot_inspections")
            assert cur.fetchone()[0] == before


@pytest.mark.parametrize(
    "args, says",
    [
        ([7, "x", "deleted_everything"], "is not something a photo note can say"),
        ([7, "x", ""], "is not something a photo note can say"),
        (["lot seven", "x", "not_saved"], "Lot not found"),
        ([7, "k" * 501, "not_saved"], "too long"),
    ],
)
def test_what_a_note_cannot_say_is_refused(erp_client, args, says):
    body = _rpc(erp_client, "noteInspectionPhoto", args).get_json()
    assert body["success"] is False
    assert says in body["message"]


def test_it_sits_under_the_inspection_permission():
    from app.erp.registry import RPC_METHODS
    from app.erp.services import roles_service

    spec = RPC_METHODS["noteInspectionPhoto"]
    assert spec.mutation is True
    assert roles_service.TAB_BY_SERVICE_MODULE[spec.module] == "inspectionTab"
