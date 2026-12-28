"""An entry made offline takes effect when it was made (entry_time).

The phone keeps a return, a lot or a dispatch made with no signal and sends it
later. Stamped on arrival, 30 rims returned before the office counted the
shelf came off the counted 792 as well, and one made after a count but sent
the next day never came off at all. A stock count's own moment is covered in
test_stock_count_anchors.py.
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone

import pytest

import database

from .test_production_receipts import (
    _component,
    _item,
    _pool,
    _rpc,
    _save_lot,
    _save_process,
    _stock,
    _unique_name,
)

YESTERDAY = date.today() - timedelta(days=1)


def _iso(moment: datetime) -> str:
    """A moment as the phone sends it: ISO, in UTC, with a Z."""
    utc = moment.astimezone(timezone.utc)
    return utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _yesterday(hour: int) -> str:
    return _iso(datetime.combine(YESTERDAY, time(hour)))


def _ago(**delta) -> str:
    return _iso(datetime.now() - timedelta(**delta))


def _ok(client, method, *args):
    body = _rpc(client, method, list(args), mutation=True).get_json()
    assert body["success"] is True, body["message"]
    return body


def _count(client, name, qty, counted_at=None):
    _ok(client, "adjustStockManually", name, "", qty, "Count", counted_at)


def _return(client, name, qty, day, entered_at=None, **line):
    form = {
        "returnNumber": _unique_name("RET"),
        "returnDate": day.isoformat(),
        "vendor": "Kalsi Rims",
        "items": [{"name": name, "qty": qty, "price": 9, "reason": "Bent", **line}],
    }
    return _ok(client, "saveReturn", {**form, "enteredAt": entered_at})


def _finished(client, qty=20):
    """A finished output with `qty` in the pool: what dispatches draw on."""
    payload, process_id = _save_process(client, isFinalStage=True)
    raw = _item(client)
    _save_lot(
        client,
        process_id,
        qty=qty,
        status="Completed",
        date=(YESTERDAY - timedelta(days=1)).isoformat(),
        componentsConsumed=[_component(raw, 1)],
    )
    return payload["outputItemName"], process_id


def _count_pool(client, name, process_id, qty, at=None):
    _ok(client, "adjustWarehousePoolManually", name, process_id, "", "", qty, "Count")
    if at is not None:
        with database.get_conn() as (_conn, cur):
            cur.execute(
                "UPDATE erp.warehouse_pool_opening "
                "SET opening_date = %s::timestamptz::date, opening_at = %s::timestamptz "
                "WHERE output_item_name = %s AND counted_qty IS NOT NULL",
                (at, at, name),
            )
            assert cur.rowcount == 1


def _dispatch(client, name, qty, day, entered_at):
    return _ok(
        client,
        "saveDispatch",
        {
            "dispatchDate": day.isoformat(),
            "clientName": "Client",
            "lines": [{"productId": name, "productName": name, "qty": qty}],
            "enteredAt": entered_at,
        },
    )


def _lot_moments(row):
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT created_at, completed_at FROM erp.production WHERE id = %s",
            (row["rowIdx"],),
        )
        return tuple(m and _iso(m) for m in cur.fetchone())


# ── Returns ────────────────────────────────────────────────────────────────


def test_a_return_made_before_the_count_is_inside_it(erp_client):
    name = _item(erp_client, initial=100)
    _count(erp_client, name, 68)  # 30 already gone, 2 missing

    body = _return(erp_client, name, 30, date.today(), _ago(minutes=2))

    assert _stock(erp_client, name) == 68
    assert f'from before a count: "{name}" was recounted on' in body["message"]


def test_a_return_made_after_the_count_comes_off_it(erp_client):
    """Sent the next day it knew only its date, and passed for older than any
    count of that day."""
    name = _item(erp_client, initial=100)
    _count(erp_client, name, 98, _yesterday(9))

    body = _return(erp_client, name, 30, YESTERDAY, _yesterday(10))

    assert _stock(erp_client, name) == 68
    assert "recounted" not in body["message"]


def test_a_return_from_the_pool_is_placed_the_same_way(erp_client):
    name, process_id = _finished(erp_client)
    _count_pool(erp_client, name, process_id, 14)

    _return(erp_client, name, 5, date.today(), _ago(minutes=2), sourceType="POOL")

    assert _pool(erp_client, name) == 14


def test_an_edit_keeps_the_moment_the_return_was_written(erp_client):
    name = _item(erp_client, initial=100)
    _count(erp_client, name, 98, _yesterday(9))
    saved = _return(erp_client, name, 30, YESTERDAY, _yesterday(10))["data"]["ret"]

    _ok(
        erp_client,
        "saveReturn",
        {
            "existingReturnNumber": saved["returnNumber"],
            "returnNumber": saved["returnNumber"],
            "returnDate": YESTERDAY.isoformat(),
            "vendor": saved["vendor"],
            "items": [{"name": name, "qty": 20, "price": 9, "reason": "Bent"}],
            "expectedVersion": saved["version"],
            "enteredAt": _yesterday(8),
        },
    )

    assert _stock(erp_client, name) == 78


# ── Lots ───────────────────────────────────────────────────────────────────


def _completed_lot(client, raw, day, entered_at, **form):
    payload, process_id = _save_process(client)
    row = _save_lot(
        client,
        process_id,
        qty=10,
        status="Completed",
        date=day.isoformat(),
        componentsConsumed=[_component(raw, 20)],
        enteredAt=entered_at,
        **form,
    )
    return payload["outputItemName"], row


def test_a_lot_made_before_the_count_is_inside_it(erp_client):
    raw = _item(erp_client, initial=100)
    _count(erp_client, raw, 79)  # 20 already used, 1 missing

    made = _ago(minutes=2)
    _output, row = _completed_lot(erp_client, raw, date.today(), made)

    assert _stock(erp_client, raw) == 79
    assert _lot_moments(row) == (made, made)


def test_a_lot_made_after_the_count_comes_off_it(erp_client):
    raw = _item(erp_client, initial=100)
    _count(erp_client, raw, 99, _yesterday(9))

    output, _row = _completed_lot(erp_client, raw, YESTERDAY, _yesterday(10))

    assert _stock(erp_client, raw) == 79
    assert _pool(erp_client, output) == 10


def test_a_lot_finished_offline_is_finished_when_save_was_pressed(erp_client):
    """Entered at the desk, marked Completed on the phone before the count."""
    _payload, process_id = _save_process(erp_client)
    raw = _item(erp_client, initial=100)
    form = {
        "qty": 10,
        "date": YESTERDAY.isoformat(),
        "componentsConsumed": [_component(raw, 20)],
    }
    row = _save_lot(
        erp_client, process_id, status="Pending", enteredAt=_yesterday(8), **form
    )
    assert _lot_moments(row) == (_yesterday(8), None)
    _count(erp_client, raw, 79, _yesterday(11))

    row = _save_lot(
        erp_client,
        process_id,
        rowIdx=row["rowIdx"],
        expectedVersion=row["version"],
        status="Completed",
        enteredAt=_yesterday(10),
        **form,
    )

    assert _lot_moments(row) == (_yesterday(8), _yesterday(10))
    assert _stock(erp_client, raw) == 79


# ── Dispatches ─────────────────────────────────────────────────────────────


def test_a_dispatch_made_before_the_pools_count_is_inside_it(erp_client):
    name, process_id = _finished(erp_client)
    _count_pool(erp_client, name, process_id, 14)  # 5 already gone, 1 missing

    _dispatch(erp_client, name, 5, date.today(), _ago(minutes=2))

    assert _pool(erp_client, name) == 14


def test_a_dispatch_made_after_the_pools_count_comes_off_it(erp_client):
    name, process_id = _finished(erp_client)
    _count_pool(erp_client, name, process_id, 19, _yesterday(9))

    _dispatch(erp_client, name, 5, YESTERDAY, _yesterday(10))

    assert _pool(erp_client, name) == 14


# ── A clock to distrust ────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "entered_at",
    ["ahead", "ten days ago", "no zone", "not a time"],
)
def test_a_time_to_distrust_means_on_arrival(erp_client, entered_at):
    sent = {
        "ahead": _ago(days=-2),
        "ten days ago": _ago(days=10),
        "no zone": (datetime.now() - timedelta(minutes=2)).isoformat(),
        "not a time": "just now",
    }[entered_at]
    name = _item(erp_client, initial=100)
    _count(erp_client, name, 98)

    _return(erp_client, name, 30, date.today(), sent)

    assert _stock(erp_client, name) == 68
