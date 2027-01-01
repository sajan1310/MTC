"""What a Completed lot used is kept between Stock reads (2027-01-01).

Unpacking every lot's component lines was most of a Stock read and of the
Dashboard. Each worker now keeps the lines it has read and reads again only
the lots that changed (stock_service._completed_lot_lines). These check that
the figure never outlives the lot it came from, and that it is the one the
Item Ledger's row-by-row reading gives.
"""

from __future__ import annotations

import uuid

import psycopg2.extras
import pytest

import database
from app.erp.services import stock_service


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    body = client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    ).get_json()
    assert body["success"] is True, body["message"]
    return body["data"]


def _run(app, sql, params=()):
    with app.app_context(), database.get_conn() as (_conn, cur):
        cur.execute(sql, params)
        return cur.fetchone()[0] if cur.description else None


def _line(name, qty, **more):
    return {"itemName": name, "size": "", "qty": qty, "sourceType": "ITEM", **more}


def _lot(app, components, status="Completed"):
    return _run(
        app,
        "INSERT INTO erp.production (production_date, qty, assigned_to, status, "
        "process_id, lot_number, components_consumed) "
        "VALUES (CURRENT_DATE, 10, 'Contractor K', %s, 'PRC-KEPT', %s, %s) RETURNING id",
        (
            status,
            f"LOT-KEPT-{uuid.uuid4().hex[:12].upper()}",
            psycopg2.extras.Json(components),
        ),
    )


@pytest.fixture
def seat(erp_app, erp_client):
    """An item with 100 on hand, never counted. The lots made here go
    afterwards: the pool's rebuild does not read materials like some of them,
    and every test shares the database."""
    name = f"KeptSeat-{uuid.uuid4().hex[:12]}"
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": name, "itemSize": "", "itemBaseUnit": "Pcs"}],
        mutation=True,
    )
    _run(
        erp_app,
        "UPDATE erp.stock SET initial_stock = 100 WHERE item_name = %s",
        (name,),
    )
    yield name
    _run(erp_app, "DELETE FROM erp.production WHERE process_id = 'PRC-KEPT'")


def _stock(client, name):
    rows = _rpc(client, "getStockData")
    return next(r["currentStock"] for r in rows if r["name"] == name)


def test_a_lot_changed_since_the_last_read_counts_as_it_is_now(
    erp_app, erp_client, seat
):
    lot = _lot(erp_app, [_line(seat, 10)])
    assert _stock(erp_client, seat) == 90

    for sql, left in (
        (
            "UPDATE erp.production SET components_consumed = "
            "jsonb_set(components_consumed, '{0,qty}', '25') WHERE id = %s",
            75,
        ),
        ("UPDATE erp.production SET status = 'In Progress' WHERE id = %s", 100),
        ("UPDATE erp.production SET status = 'Completed' WHERE id = %s", 75),
        ("UPDATE erp.production SET deleted_at = NOW() WHERE id = %s", 100),
        ("UPDATE erp.production SET deleted_at = NULL WHERE id = %s", 75),
        ("DELETE FROM erp.production WHERE id = %s", 100),
    ):
        _run(erp_app, sql, (lot,))
        assert _stock(erp_client, seat) == left, sql


def test_a_count_since_the_last_read_starts_the_figure_again(erp_app, erp_client, seat):
    _lot(erp_app, [_line(seat, 10)])
    assert _stock(erp_client, seat) == 90
    _rpc(erp_client, "adjustStockManually", [seat, "", 60, "Counted"], mutation=True)
    assert _stock(erp_client, seat) == 60


def test_a_change_that_was_undone_leaves_nothing_behind(erp_app, erp_client, seat):
    lot = _lot(erp_app, [_line(seat, 10)])
    with erp_app.app_context():
        with pytest.raises(RuntimeError):
            with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
                _conn,
                cur,
            ):
                cur.execute(
                    "UPDATE erp.production SET components_consumed = %s WHERE id = %s",
                    (psycopg2.extras.Json([_line(seat, 40)]), lot),
                )
                terms = stock_service._get_stock_terms(cur)
                assert terms.consumed[f"{seat.lower()}|"] == 40
                raise RuntimeError("the save failed")
    assert _stock(erp_client, seat) == 90


def test_only_the_lots_that_changed_are_read_again(erp_app, erp_client, seat):
    first, second = _lot(erp_app, [_line(seat, 1)]), _lot(erp_app, [_line(seat, 2)])
    _stock(erp_client, seat)
    before = stock_service._lot_lines_kept

    _run(erp_app, "UPDATE erp.production SET remarks = 'seen' WHERE id = %s", (second,))
    _stock(erp_client, seat)
    after = stock_service._lot_lines_kept
    assert after[first] is before[first]
    assert after[second] is not before[second]

    _stock(erp_client, seat)
    assert stock_service._lot_lines_kept is after


def test_it_is_what_the_ledger_reads_line_by_line(erp_app, erp_client, seat):
    """A lot's materials as anything may have left them: not a list, entries
    that are not lines, blank names, a quantity as text, pool goods, names in
    other capitals and with spaces around them."""
    _lot(erp_app, {"itemName": seat, "qty": 5})
    _lot(erp_app, [])
    _lot(erp_app, ["x", 3, None, {"qty": 4}, _line("  ", 4)])
    _lot(erp_app, [_line(seat, 6, sourceType="pool"), _line(f" {seat.upper()} ", 3)])
    _lot(erp_app, [_line(seat, "1.25", unit="Pcs"), _line(seat, None), _line(seat, 2)])
    assert _stock(erp_client, seat) == 100 - 3 - 1.25 - 2

    with erp_app.app_context():
        with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
            _conn,
            cur,
        ):
            anchors = stock_service._anchor_map(cur)
            folded: dict = {}
            for line in stock_service._iter_completed_production_components(cur):
                key = stock_service._stock_key(line["itemName"], line["size"])
                if key not in anchors or line["stockAt"] > anchors[key][0]:
                    folded[key] = folded.get(key, 0) + line["baseQty"]
            assert stock_service._production_consumed_map(cur) == pytest.approx(folded)
