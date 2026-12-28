"""Goods returned to a vendor from the Warehouse Pool (migration 062).

What a process made is kept in the Warehouse Pool. A return of it used to
name an item, came off an Items Stock that never held it (-6), and left the
pool showing all 20. A return line with sourceType 'POOL' names the bucket, as
a wastage line does (test_wastage_pool.py), and is debited in the same pass.
"""

from __future__ import annotations

from datetime import date, timedelta

import psycopg2.extras
import pytest

import database
from app.erp.services import audit_entries, audit_service, warehouse_service

from .on_file import item_on_file, take_off_file
from .test_audit import _findings, _mentioning, _tampered
from .test_wastage_pool import _bucket, _ledger, _log, _rpc, _seed, _unique_name


def _pool_line(name, qty, color="", price=40, reason="Paint run", tag=""):
    return {
        "sourceType": "POOL",
        "name": name,
        "color": color,
        "productTag": tag,
        "qty": qty,
        "price": price,
        "reason": reason,
    }


def _item_line(name, qty, price=10, **extra):
    return {
        "sourceType": "ITEM",
        "name": name,
        "size": "",
        "qty": qty,
        "unit": "Pcs",
        "price": price,
        "reason": "Defective",
        **extra,
    }


def _return(client, lines, when=None, existing=None, vendor=None, **header):
    form = {
        "returnNumber": existing or _unique_name("RET"),
        "returnDate": (when or date.today()).isoformat(),
        "vendor": vendor or _unique_name("Painter"),
        "items": lines,
        **header,
    }
    if existing:
        form["existingReturnNumber"] = existing
    return _rpc(client, "saveReturn", [form], mutation=True).get_json()


def _ok(body):
    assert body["success"] is True, body["message"]
    return body


def _record(client, number):
    rows = _rpc(client, "getReturnData").get_json()["data"]
    return next(r for r in rows if r["returnNumber"] == number)


def _number(body):
    return _ok(body)["data"]["returnNumber"]


def _stock_of(client, name):
    rows = _rpc(client, "getStockData").get_json()["data"]
    return next(r for r in rows if r["name"] == name)["currentStock"]


def _bucket_row(name):
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute(
            "SELECT consumed_qty, wasted_qty, returned_qty FROM erp.warehouse_pool "
            "WHERE output_item_name = %s",
            (name,),
        )
        return {k: float(v) for k, v in cur.fetchone().items()}


def test_goods_made_here_are_returned_from_the_pool(erp_client):
    payload, _ = _seed(erp_client, 20, "Blue-White")
    name = payload["outputItemName"]

    body = _return(erp_client, [_pool_line(name, 6, "Blue-White")])
    assert "Warning" not in _ok(body)["message"]

    assert _bucket(erp_client, name, "Blue-White")["availableQty"] == 14
    assert _bucket_row(name) == {
        "consumed_qty": 6,
        "wasted_qty": 0,
        "returned_qty": 6,
    }


def test_the_return_is_in_the_pools_ledger_with_the_vendor(erp_client):
    payload, _ = _seed(erp_client, 20, "Blue-White")
    name = payload["outputItemName"]
    number = _number(
        _return(
            erp_client,
            [
                _pool_line(name, 6, "Blue-White"),
                _pool_line(name, 1, "Blue-White", reason=""),
            ],
            vendor="Kalsi Painters",
        )
    )
    _log(erp_client, [{**_pool_line(name, 2, "Blue-White"), "reason": "Bent"}])

    rows = _ledger(erp_client, name, "Blue-White")
    assert sorted((r["type"], r["outQty"], r["remarks"]) for r in rows) == [
        ("Opening Stock", 0, ""),
        ("Return", 1, "Kalsi Painters"),
        ("Return", 6, "Kalsi Painters: Paint run"),
        ("Wastage", 2, "Bent"),
    ]
    assert {r["ref"] for r in rows if r["type"] == "Return"} == {number}
    assert rows[0]["balance"] == 11
    assert _bucket(erp_client, name, "Blue-White")["availableQty"] == 11
    assert _bucket_row(name)["wasted_qty"] == 2


def test_it_never_touches_items_stock(erp_client):
    """Even when an item of Items Master has the output's name."""
    payload, _ = _seed(erp_client, 20)
    name = payload["outputItemName"]
    _ok(
        _rpc(
            erp_client,
            "saveItem",
            [{"itemName": name, "itemInitialStock": 10}],
            mutation=True,
        ).get_json()
    )

    _ok(_return(erp_client, [_pool_line(name, 6)]))

    assert _stock_of(erp_client, name) == 10
    ledger = _rpc(erp_client, "getItemLedgerData", [name]).get_json()["data"]
    assert not [e for e in ledger["entries"] if e["kind"] == "RETURN"]
    assert all(r["balanced"] for r in ledger["reconciliation"])
    assert _bucket(erp_client, name)["availableQty"] == 14


def test_one_return_can_hold_both_kinds_of_line(erp_client):
    payload, _ = _seed(erp_client, 20, "Blue-White")
    name = payload["outputItemName"]
    paint = item_on_file(erp_client, "Paint")
    before = _stock_of(erp_client, paint)

    number = _number(
        _return(
            erp_client,
            [_item_line(paint, 2, price=100), _pool_line(name, 3, "Blue-White")],
        )
    )

    record = _record(erp_client, number)
    lines = {i["name"]: i for i in record["items"]}
    assert (lines[paint]["sourceType"], lines[paint]["color"]) == ("ITEM", "")
    pool = lines[name]
    assert (pool["sourceType"], pool["color"], pool["productTag"]) == (
        "POOL",
        "Blue-White",
        "",
    )
    assert (pool["size"], pool["unit"], pool["baseQty"]) == ("", "Pcs", 3)
    # What the vendor owes back counts both.
    assert record["totalAmount"] == 2 * 100 + 3 * 40
    assert record["totalQty"] == 5
    assert _stock_of(erp_client, paint) == before - 2
    assert _bucket(erp_client, name, "Blue-White")["availableQty"] == 17


def test_editing_and_deleting_rebuild_the_bucket(erp_client):
    payload, _ = _seed(erp_client, 50, "Blue-White")
    name = payload["outputItemName"]
    paint = item_on_file(erp_client, "Paint")

    def held():
        return _bucket(erp_client, name, "Blue-White")["availableQty"]

    number = _number(_return(erp_client, [_pool_line(name, 3, "Blue-White")]))
    assert held() == 47

    _ok(_return(erp_client, [_pool_line(name, 5, "Blue-White")], existing=number))
    assert held() == 45

    # Off the pool altogether: the bucket gets its units back.
    _ok(_return(erp_client, [_item_line(paint, 1)], existing=number))
    assert held() == 50

    _ok(_return(erp_client, [_pool_line(name, 2, "Blue-White")], existing=number))
    assert held() == 48
    _ok(_rpc(erp_client, "deleteReturn", [number], mutation=True).get_json())
    assert held() == 50

    numbers = [
        _number(_return(erp_client, [_pool_line(name, qty, "Blue-White")]))
        for qty in (4, 1)
    ]
    assert held() == 45
    body = _ok(
        _rpc(erp_client, "deleteReturnsBulk", [numbers], mutation=True).get_json()
    )
    assert body["message"] == "Deleted 2 return(s)."
    assert held() == 50


@pytest.mark.parametrize("name, color", [("", "Red"), (None, "Purple")])
def test_a_line_naming_no_bucket_is_refused(erp_client, name, color):
    payload, _ = _seed(erp_client, 50, "Blue-White")
    output = payload["outputItemName"] if name is None else _unique_name("NoSuch")
    body = _return(erp_client, [_pool_line(output, 1, color)])
    assert body["success"] is False
    assert f'"{output}" in "{color}" is not in the Warehouse Pool' in body["message"]


def test_a_sub_group_bucket_cannot_be_returned(erp_client):
    payload, process_id = _seed(erp_client, 10, "Black")
    name = payload["outputItemName"]
    for method, args in (
        (
            "saveWarehousePoolOpening",
            [{"processId": process_id, "qty": 10, "color": 'Kit Bag 24"'}],
        ),
        (
            "setWarehousePoolBucketCountsTowardTotal",
            [name, process_id, "", 'Kit Bag 24"', False],
        ),
    ):
        _ok(_rpc(erp_client, method, args, mutation=True).get_json())

    body = _return(erp_client, [_pool_line(name, 1, 'Kit Bag 24"')])
    assert body["success"] is False
    assert "Return it under the main colour instead." in body["message"]


def test_an_unknown_source_is_refused(erp_client):
    body = _return(erp_client, [{**_pool_line("Anything", 1), "sourceType": "SHED"}])
    assert body["success"] is False
    assert body["message"].endswith(
        "Each return line must come from Items Stock or the Warehouse Pool."
    )


def test_returning_more_than_the_bucket_holds_warns_and_still_saves(erp_client):
    payload, _ = _seed(erp_client, 5, "Blue-White")
    name = payload["outputItemName"]

    body = _return(erp_client, [_pool_line(name, 8, "Blue-White")])
    assert "Warning: Only 5 unit(s) of" in _ok(body)["message"]
    assert _bucket(erp_client, name, "Blue-White")["availableQty"] == -3

    # An edit is judged without its own draw: 4 of the 5 there were is fine.
    body = _return(
        erp_client, [_pool_line(name, 4, "Blue-White")], existing=_number(body)
    )
    assert "Warning" not in _ok(body)["message"]
    assert _bucket(erp_client, name, "Blue-White")["availableQty"] == 1


def test_a_return_from_before_a_recount_is_already_inside_it(erp_client):
    payload, process_id = _seed(erp_client, 20)
    name = payload["outputItemName"]
    _ok(
        _rpc(
            erp_client,
            "adjustWarehousePoolManually",
            [name, process_id, "", "", 12, "Physical recount"],
            mutation=True,
        ).get_json()
    )

    yesterday = date.today() - timedelta(days=1)
    body = _return(erp_client, [_pool_line(name, 30)], when=yesterday)
    assert (
        f"Note: This entry is dated {yesterday:%d/%m/%Y}, from before a count: "
        f'"{name}" was recounted on {date.today():%d/%m/%Y}. What left before a count '
        "is already missing from it, so the Warehouse Pool does not change."
    ) in _ok(body)["message"]
    assert "Warning" not in body["message"]
    # Once, not again for an Items Stock that has nothing to do with it.
    assert body["message"].count("Note:") == 1
    assert _bucket(erp_client, name)["availableQty"] == 12

    body = _return(erp_client, [_pool_line(name, 2)])
    assert "Note:" not in _ok(body)["message"]
    assert _bucket(erp_client, name)["availableQty"] == 10


def test_an_edit_keeps_the_moment_the_return_was_made(erp_client):
    """Returned, then counted, then its remark corrected: the return is still
    from before the count."""
    payload, process_id = _seed(erp_client, 20)
    name = payload["outputItemName"]
    number = _number(_return(erp_client, [_pool_line(name, 3)]))
    _ok(
        _rpc(
            erp_client,
            "adjustWarehousePoolManually",
            [name, process_id, "", "", 17, "Physical recount"],
            mutation=True,
        ).get_json()
    )

    body = _return(
        erp_client, [_pool_line(name, 3)], existing=number, remarks="Sent by tempo"
    )
    assert "recounted" in _ok(body)["message"]
    assert _bucket(erp_client, name)["availableQty"] == 17


def test_finished_goods_returned_are_not_reported_as_dispatched(erp_client):
    payload, _ = _seed(erp_client, 20, "Red", isFinalStage=True)
    name = payload["outputItemName"]
    _ok(_return(erp_client, [_pool_line(name, 2, "Red")]))
    _log(erp_client, [{**_pool_line(name, 1, "Red"), "reason": "Crushed"}])

    ready = _rpc(erp_client, "getReadyToDispatchData").get_json()["data"]
    row = next(r for r in ready if r["productId"] == name)
    expected = {
        "producedQty": 20,
        "dispatchedQty": 0,
        "wastedQty": 1,
        "returnedQty": 2,
        "readyQty": 17,
    }
    assert {k: row[k] for k in expected} == expected
    [colour] = row["colorBreakdown"]
    assert colour == {"color": "Red", **expected}
    assert row["availableToPlan"] == 17


def test_a_line_is_stored_under_its_buckets_own_spelling(erp_client):
    payload, _ = _seed(erp_client, 50, "Blue-White")
    name = payload["outputItemName"]
    number = _number(_return(erp_client, [_pool_line(name.upper(), 1, "blue-white")]))
    [line] = _record(erp_client, number)["items"]
    assert (line["name"], line["color"]) == (name, "Blue-White")


def test_renaming_the_output_and_the_colour_carries_the_return_along(erp_client):
    old_color, new_color = _unique_name("OldColour"), _unique_name("NewColour")
    _ok(_rpc(erp_client, "saveColor", [{"name": old_color}], mutation=True).get_json())
    payload, process_id = _seed(erp_client, 50, old_color)
    old_name, new_name = payload["outputItemName"], _unique_name("RenamedFrame")
    number = _number(_return(erp_client, [_pool_line(old_name, 3, old_color)]))

    _ok(
        _rpc(
            erp_client,
            "saveProcess",
            [dict(payload, processId=process_id, outputItemName=new_name)],
            mutation=True,
        ).get_json()
    )
    _ok(
        _rpc(
            erp_client,
            "saveColor",
            [{"name": new_color, "originalName": old_color}],
            mutation=True,
        ).get_json()
    )

    [line] = _record(erp_client, number)["items"]
    assert (line["name"], line["color"]) == (new_name, new_color)
    assert _bucket(erp_client, new_name, new_color)["availableQty"] == 47


def test_an_items_master_rename_leaves_pool_lines_alone(erp_client):
    payload, _ = _seed(erp_client, 50)
    name = payload["outputItemName"]
    _ok(_rpc(erp_client, "saveItem", [{"itemName": name}], mutation=True).get_json())
    number = _number(_return(erp_client, [_pool_line(name, 3), _item_line(name, 1)]))

    new_name = _unique_name("RenamedItem")
    _ok(
        _rpc(
            erp_client,
            "saveItem",
            [{"itemName": new_name, "originalName": name, "originalSize": ""}],
            mutation=True,
        ).get_json()
    )

    lines = _record(erp_client, number)["items"]
    assert [(i["sourceType"], i["name"]) for i in lines] == [
        ("POOL", name),
        ("ITEM", new_name),
    ]
    assert _bucket(erp_client, name)["availableQty"] == 47


def test_a_pool_line_does_not_keep_an_item_in_use(erp_client):
    """The item of the same name has no entries of its own, so it can still be
    deleted; and the reference report names no missing item."""
    payload, _ = _seed(erp_client, 50)
    name = payload["outputItemName"]
    _ok(_rpc(erp_client, "saveItem", [{"itemName": name}], mutation=True).get_json())
    _ok(_return(erp_client, [_pool_line(name, 3)]))

    _ok(_rpc(erp_client, "deleteItem", [name, ""], mutation=True).get_json())

    findings = _rpc(erp_client, "getItemIdentityDriftReport").get_json()["data"]
    assert not [f for f in findings if f["itemName"] == name]


def test_a_narration_stays_with_its_own_colour(erp_client):
    """Saved from a form that shows no narration, two colours of one frame
    each keep theirs."""
    payload, process_id = _seed(erp_client, 50, "Red")
    name = payload["outputItemName"]
    _ok(
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": process_id, "qty": 50, "color": "Black"}],
            mutation=True,
        ).get_json()
    )
    red = {**_pool_line(name, 2, "Red"), "narration": "Lot 12"}
    black = {**_pool_line(name, 2, "Black"), "narration": "Lot 15"}
    number = _number(_return(erp_client, [red, black]))

    for line in (red, black):
        del line["narration"]
    _ok(_return(erp_client, [black, red], existing=number))

    lines = _record(erp_client, number)["items"]
    assert [(i["color"], i["narration"]) for i in lines] == [
        ("Black", "Lot 15"),
        ("Red", "Lot 12"),
    ]


def test_an_app_from_before_pool_lines_cannot_edit_such_a_return(erp_client):
    """It shows the frame as an item and sends no sourceType. Saved, the
    frame would move from the pool to Items Stock."""
    payload, _ = _seed(erp_client, 50, "Red")
    name = payload["outputItemName"]
    paint = item_on_file(erp_client, "Paint")
    number = _number(
        _return(erp_client, [_item_line(paint, 1), _pool_line(name, 3, "Red")])
    )
    before = _record(erp_client, number)

    old_lines = [
        {"name": paint, "size": "", "unit": "Pcs", "qty": 1, "price": 10},
        {"name": name, "size": "", "unit": "Pcs", "qty": 3, "price": 40},
    ]
    body = _return(erp_client, old_lines, existing=number)
    assert body["success"] is False
    assert "this version of the app can't edit one" in body["message"]
    assert _record(erp_client, number) == before
    assert _bucket(erp_client, name, "Red")["availableQty"] == 47

    # A return of items only is no problem for it.
    number = _number(_return(erp_client, [_item_line(paint, 1)]))
    _ok(_return(erp_client, old_lines[:1], existing=number))


def test_the_audit_expects_the_return_in_the_pool(erp_admin_client):
    client = erp_admin_client
    payload, _ = _seed(client, 20, "Red")
    name = payload["outputItemName"]
    number = _number(_return(client, [_pool_line(name, 3, "Red")]))

    found = _findings()
    for check in ("return_not_in_pool", "return_wrong_source"):
        assert _mentioning(check, name, found) == []
    # We made it: no vendor need have billed it.
    assert _mentioning("return_item_never_billed", number, found) == []
    for check in ("ready_vs_pool", "stock_statement_mismatch", "pool_cache_drift"):
        assert _mentioning(check, name, found) == []

    [f] = _mentioning(
        "return_not_in_pool",
        name,
        _tampered(audit_entries._check_return_entries, "Return"),
    )
    assert (f["area"], f["kind"]) == ("returns", "integrity")


def test_the_audit_lists_old_returns_taken_from_the_wrong_place(erp_admin_client):
    """A return from before migration 062, of goods a process makes."""
    client = erp_admin_client
    output = item_on_file(client, "AuditFrame")
    _seed(client, 20, outputItemName=output)
    number = _number(_return(client, [_item_line(output, 6)]))
    take_off_file(output)

    [f] = _mentioning("return_wrong_source", output)
    assert number in f["title"]
    assert "takes it off Items Stock, so the pool still shows it" in f["detail"]


def test_two_returns_in_different_colours_are_not_one_entered_twice(erp_admin_client):
    client = erp_admin_client
    payload, process_id = _seed(client, 20, "Red")
    name = payload["outputItemName"]
    _ok(
        _rpc(
            client,
            "saveWarehousePoolOpening",
            [{"processId": process_id, "qty": 20, "color": "Black"}],
            mutation=True,
        ).get_json()
    )
    vendor = _unique_name("Painter")
    refs = []
    for color in ("Red", "Black"):
        body = _return(client, [_pool_line(name, 2, color)], vendor=vendor)
        refs.append(f"Return {_number(body)}")
        body = _log(client, [{**_pool_line(name, 1, color), "reason": "Bent"}])
        refs.append(f"Wastage {body['data']['wastageId']}")

    def twice():
        return [
            f
            for f in _findings("possible_duplicate_entry")
            if set(f["refs"]) & set(refs)
        ]

    assert twice() == []
    refs.append(
        f"Return {_number(_return(client, [_pool_line(name, 2, 'Red')], vendor=vendor))}"
    )
    [f] = twice()
    assert sorted(f["refs"]) == sorted([refs[0], refs[-1]])


def test_a_return_follows_its_bucket_when_the_colour_order_changes(erp_client, erp_app):
    payload, _ = _seed(erp_client, 50, "Blue-White / Black")
    name = payload["outputItemName"]
    _ok(_return(erp_client, [_pool_line(name, 3, "Blue-White / Black")]))

    with erp_app.app_context():
        with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
            _conn,
            cur,
        ):
            cur.execute(
                "UPDATE erp.warehouse_pool_opening SET color = %s "
                "WHERE output_item_name = %s",
                ("Black / Blue-White", name),
            )
            warehouse_service._recalculate_warehouse_pool(cur)

    rows = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    mine = [b for b in rows if b["outputItemName"] == name]
    assert [(b["color"], b["availableQty"]) for b in mine] == [
        ("Black / Blue-White", 47)
    ]


def test_the_audit_modules_know_the_new_findings():
    assert {
        "return_not_in_pool",
        "return_wrong_source",
    } <= audit_service._LANDING_CHECKS
