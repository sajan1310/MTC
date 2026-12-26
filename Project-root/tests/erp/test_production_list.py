"""The Production list without every lot's materials, and whole lots by id.

Every opening of the Production tab read every lot with all its materials:
12.8 MB by 2026-12-26, and the checklist of every inspection ever cleared
merged again to say "cleared". getProductionList sends what the list shows,
getProductionLots the lots that are opened.
"""

from __future__ import annotations

import uuid

import psycopg2.extras
import pytest

import database
from app.erp.services import inspection_service

from .lot_prefix import lot_prefix

LEFT_OUT = {"componentsConsumed", "customComponents", "sheetRemarks", "version"}
MATERIALS = [{"itemName": "Spoke", "qty": 60, "sourceType": "ITEM", "color": ""}]


def _call(client, method, *args, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    body = client.post(
        f"/api/erp/rpc/{method}", json={"args": list(args)}, headers=headers
    ).get_json()
    return body


def _data(client, method, *args, **kw):
    body = _call(client, method, *args, **kw)
    assert body["success"] is True, body["message"]
    return body["data"]


def _run(app, sql, params):
    with app.app_context(), database.get_conn() as (_conn, cur):
        cur.execute(sql, params)
        return cur.fetchone()[0] if cur.description else None


@pytest.fixture
def lot(erp_app):
    def _make(status="Pending", **more):
        return _run(
            erp_app,
            "INSERT INTO erp.production (production_date, qty, assigned_to, status, "
            "process_id, lot_number, components_consumed, custom_components, sheet_remarks) "
            "VALUES (%s, 60, 'Contractor B', %s, 'PRC-LIST', %s, %s, %s, 'as cut') RETURNING id",
            (
                more.get("date", "2026-12-20"),
                status,
                f"LOT-LIST-{uuid.uuid4().hex[:8].upper()}",
                psycopg2.extras.Json(MATERIALS),
                psycopg2.extras.Json(MATERIALS),
            ),
        )

    return _make


def test_the_list_is_the_whole_lots_less_what_only_an_opened_lot_needs(erp_client, lot):
    lot(), lot("Completed"), lot("Cancelled", date="2026-12-24")
    listed = _data(erp_client, "getProductionList")
    whole = _data(erp_client, "getProductionData")

    assert len(listed) >= 3
    for brief, full in zip(listed, whole, strict=True):
        assert LEFT_OUT.isdisjoint(brief)
        assert (brief.pop("brief"), full.pop("brief")) == (True, False)
        assert brief == {k: v for k, v in full.items() if k not in LEFT_OUT}


def test_whole_lots_by_id_are_the_ones_of_the_full_list(erp_app, erp_client, lot):
    wanted, other, deleted = lot(), lot(), lot()
    _run(
        erp_app,
        "UPDATE erp.production SET deleted_at = NOW() WHERE id = %s",
        (deleted,),
    )
    full = {r["rowIdx"]: r for r in _data(erp_client, "getProductionData")}

    got = _data(erp_client, "getProductionLots", [wanted, str(other), deleted, wanted])
    assert {r["rowIdx"] for r in got} == {wanted, other}
    assert all(r == full[r["rowIdx"]] for r in got)
    assert full[wanted]["componentsConsumed"] == MATERIALS
    assert _data(erp_client, "getProductionLots", []) == []


def test_every_lot_at_once_is_refused(erp_client):
    body = _call(erp_client, "getProductionLots", list(range(1, 502)))
    assert body["success"] is False
    assert "at most 500" in body["message"]


def test_the_mark_moves_with_every_write_to_the_lot(erp_app, erp_client, lot):
    row = lot()

    def marks():
        listed = {r["rowIdx"]: r for r in _data(erp_client, "getProductionList")}
        return listed[row]["stamp"], _data(erp_client, "getProductionLots", [row])[0]

    before, whole = marks()
    assert before and whole["stamp"] == before
    # The materials alone, which the list itself does not show.
    _run(
        erp_app,
        "UPDATE erp.production SET components_consumed = '[]' WHERE id = %s",
        (row,),
    )
    after, changed = marks()
    assert after != before and changed["stamp"] == after
    assert changed["version"] != whole["version"]


def test_the_version_a_form_saves_by_did_not_change_with_the_mark(
    erp_app, erp_client, lot
):
    """A write no form would undo moves the mark. The version must stay, or
    every form open at that moment would be refused."""
    row = lot()
    before = _data(erp_client, "getProductionLots", [row])[0]
    _run(erp_app, "UPDATE erp.production SET status = status WHERE id = %s", (row,))
    after = _data(erp_client, "getProductionLots", [row])[0]
    assert after["stamp"] != before["stamp"]
    assert after["version"] == before["version"]


def test_a_settled_inspection_is_not_merged_again(
    erp_app, erp_client, lot, monkeypatch
):
    def inspected(status):
        row = lot()
        _run(
            erp_app,
            "INSERT INTO erp.lot_inspections (production_id, status, baseline) "
            "VALUES (%s, %s, '[]')",
            (row, status),
        )
        return row

    cleared, flagged, under_way = map(inspected, ("cleared", "flagged", "in_progress"))
    merged = []
    merge = inspection_service.merge_checklist
    monkeypatch.setattr(
        inspection_service,
        "merge_checklist",
        lambda rows, *a: merged.append(rows) or merge(rows, *a),
    )
    try:
        with (
            erp_app.app_context(),
            database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
                _c,
                cur,
            ),
        ):
            rows = [
                {"id": i, "status": "In Progress"}
                for i in (cleared, flagged, under_way)
            ]
            stages = inspection_service.load_stages(cur, rows)
    finally:
        # Gone again: a cleared inspection with no clearing date, as made
        # here, is one the audit of every later test would trip on.
        _run(
            erp_app,
            "DELETE FROM erp.lot_inspections WHERE production_id = ANY(%s)",
            ([cleared, flagged, under_way],),
        )
    assert stages[cleared] == "cleared"
    assert stages[flagged] == "needs_review"
    assert stages[under_way] == "not_started"
    assert len(merged) == 1


def test_an_edit_goes_through_on_a_whole_lots_version_and_not_on_an_old_one(
    erp_client,
):
    process = _data(
        erp_client,
        "saveProcess",
        {
            "processName": f"Listing {uuid.uuid4().hex[:8]}",
            "lotPrefix": lot_prefix(),
            "outputItemName": f"Listed {uuid.uuid4().hex[:8]}",
            "sequence": 1,
            "active": True,
            "components": [],
            "colorLinks": [],
        },
        mutation=True,
    )["processId"]
    form = {
        "processId": process,
        "assignedTo": "Worker A",
        "qty": 5,
        "componentsConsumed": [
            {
                "itemName": f"Raw {uuid.uuid4().hex[:8]}",
                "qty": 5,
                "sourceType": "ITEM",
            }
        ],
    }
    row = _data(erp_client, "saveProduction", form, mutation=True)["row"]["rowIdx"]
    opened = _data(erp_client, "getProductionLots", [row])[0]
    edit = {**form, "rowIdx": row, "expectedVersion": opened["version"]}

    _data(erp_client, "saveProduction", {**edit, "remarks": "first"}, mutation=True)
    late = _call(
        erp_client, "saveProduction", {**edit, "remarks": "second"}, mutation=True
    )
    assert late["success"] is False
    assert late["data"]["recordChanged"] is True
