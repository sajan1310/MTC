"""What rebuilding the Warehouse Pool costs, and that costing less changes
nothing.

Every save that touches the pool rebuilds all of it, one save at a time. On
2026-12-28 the production server took 3.3 s for the typical job card and up
to 12.7 s, and status changes made together waited for each other. The pool
held 2,946 rows by then: each rebuild wrote them one statement at a time, and
went through all of them again for each of 183 processes.
"""

from __future__ import annotations

from contextlib import contextmanager

import psycopg2.extras

import database
from app.erp.services import process_service, warehouse_service

from .test_warehouse_ledger import _rpc, _save_process


@contextmanager
def _database(app):
    """A cursor whose changes are all undone. Opened once the client has made
    its saves: its app context would be theirs as well."""
    with app.app_context():
        with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
            conn,
            cur,
        ):
            yield cur
            conn.rollback()


def _open(client, process_id, qty):
    body = _rpc(
        client,
        "saveWarehousePoolOpening",
        [{"processId": process_id, "qty": qty}],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]


def _stored(cur):
    cur.execute(
        "SELECT id, output_item_name, product_tag, color, available_qty "
        "FROM erp.warehouse_pool ORDER BY id"
    )
    return cur.fetchall()


class _Counting:
    """The cursor, noting each statement it runs."""

    def __init__(self, cur):
        self._cur = cur
        self.statements = []

    def execute(self, query, *args):
        text = query.decode() if isinstance(query, bytes) else query
        self.statements.append(" ".join(text.split()))
        return self._cur.execute(query, *args)

    def __getattr__(self, name):
        return getattr(self._cur, name)


def _writes(counting):
    return [
        s
        for s in counting.statements
        if s.startswith(
            ("INSERT INTO erp.warehouse_pool ", "DELETE FROM erp.warehouse_pool")
        )
    ]


def test_a_rebuild_that_changes_nothing_writes_nothing(erp_app, erp_client):
    _, process_id = _save_process(erp_client)
    _open(erp_client, process_id, 20)
    with _database(erp_app) as cur:
        before = _stored(cur)

        counting = _Counting(cur)
        warehouse_service._recalculate_warehouse_pool(counting)

        assert _writes(counting) == []
        assert _stored(cur) == before


def test_a_changed_pool_is_written_in_one_go(erp_app, erp_client):
    for qty in (5, 6, 7):
        _, process_id = _save_process(erp_client)
        _open(erp_client, process_id, qty)
    with _database(erp_app) as cur:
        cur.execute(
            "UPDATE erp.warehouse_pool_opening SET qty = 8 WHERE process_id = %s",
            (process_id,),
        )

        counting = _Counting(cur)
        warehouse_service._recalculate_warehouse_pool(counting)

        # However many rows there are: up to 1,000 to a statement.
        assert len(_stored(cur)) >= 3
        assert len(_writes(counting)) == 2


def test_the_rows_are_stored_in_the_order_they_are_worked_out(erp_app, erp_client):
    """Readers that do not sort take the rows as they come, and for a colour
    axis the first row of an item decides."""
    ids = []
    for qty in (5, 6, 7):
        _, process_id = _save_process(erp_client)
        _open(erp_client, process_id, qty)
        ids.append(process_id)
    with _database(erp_app) as cur:
        cur.execute(
            "UPDATE erp.warehouse_pool_opening SET qty = 9 WHERE process_id = %s",
            (ids[0],),
        )
        warehouse_service._recalculate_warehouse_pool(cur)

        worked_out = [
            (
                b["outputItemName"],
                b["productTag"],
                b["color"],
                b["producedQty"] - b["consumedQty"],
            )
            for b in warehouse_service._build_warehouse_pool_buckets(cur).values()
            if b["outputItemName"]
        ]
        assert [
            (
                r["output_item_name"],
                r["product_tag"],
                r["color"],
                float(r["available_qty"]),
            )
            for r in _stored(cur)
        ] == worked_out


def test_a_pool_that_was_tampered_with_is_put_right(erp_app, erp_client):
    """Compared with what is stored, not with what was last written."""
    process, process_id = _save_process(erp_client)
    _open(erp_client, process_id, 20)
    with _database(erp_app) as cur:
        cur.execute(
            "UPDATE erp.warehouse_pool SET available_qty = 999 WHERE output_item_name = %s",
            (process["outputItemName"],),
        )
        warehouse_service._recalculate_warehouse_pool(cur)

        row = next(
            r
            for r in _stored(cur)
            if r["output_item_name"] == process["outputItemName"]
        )
        assert float(row["available_qty"]) == 20


def test_axis_order_reads_only_the_rows_a_recipe_draws_on(monkeypatch):
    """Each process is handed its own items' rows, in the pool's order, and
    comes to the same axes as with the whole pool."""
    components = [
        {
            "processId": process,
            "itemName": item,
            "sourceType": "POOL",
            "colorGroup": "COMMON",
            "colorAxis": "",
        }
        for process, item in (
            ("P-1", "Frame"),
            ("P-1", "Rim"),
            ("P-2", "RIM "),
            ("P-3", "Not in the pool"),
        )
    ]
    pool = [
        {"outputItemName": item, "processId": process, "color": color}
        for item, process, color in (
            ("Rim", "P-9", "Black"),
            ("Frame", "P-8", "Red"),
            ("rim", "P-7", "Silver"),
            ("Frame", "P-8", "Blue"),
            ("Seat", "P-6", "Grey"),
        )
    ]
    monkeypatch.setattr(
        process_service, "_fetch_process_components", lambda cur: components
    )
    monkeypatch.setattr(
        process_service, "_get_all_warehouse_pool_rows_for_color_axes", lambda cur: pool
    )
    monkeypatch.setattr(process_service, "_get_all_process_color_links", lambda cur: [])

    compute = process_service._compute_color_axes_for_process
    seen = {}

    def spy(process_id, own, rows, links):
        seen[process_id] = [(r["outputItemName"], r["color"]) for r in rows]
        axes = compute(process_id, own, rows, links)
        assert axes == compute(process_id, own, pool, links)
        return axes

    monkeypatch.setattr(process_service, "_compute_color_axes_for_process", spy)
    order = process_service.get_axis_order_by_process(None)

    assert seen["P-1"] == [
        ("Frame", "Red"),
        ("Frame", "Blue"),
        ("Rim", "Black"),
        ("rim", "Silver"),
    ]
    assert seen["P-2"] == [("Rim", "Black"), ("rim", "Silver")]
    assert seen["P-3"] == []
    assert len(order["p-1"]) == 2 and len(order["p-2"]) == 1
