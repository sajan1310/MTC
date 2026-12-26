"""The colours of a lot still being made are offered to the next stage.

The Warehouse Pool has a row only for what a Completed lot made, and the
Production form took its colours from the pool. So a fitting lot could not
be logged on frames whose painting lot was still Pending: their colours
were not in its list, and the save refused them.

Now the form also gets the colours Pending and In Progress lots will bring
(warehouse_service.unfinished_pool_colors), named as the pool will name
them. The pool itself is not touched: nothing is in stock before the lot is
Completed.
"""

from __future__ import annotations

import pytest

from .test_production_receipts import _receive, _rpc, _save_process, _unique_name


def _data(client, method, *args):
    body = _rpc(client, method, list(args)).get_json()
    assert body["success"] is True, body["message"]
    return body["data"]


def _entry(color, qty, counts=True, axis="", custom=False):
    return {
        "color": color,
        "qty": qty,
        "countsTowardTotal": counts,
        "axisKey": axis,
        "isCustom": custom,
    }


def _axis(item):
    return f"pool:{item}".lower()


def _try_lot(client, process_id, entries, status="Pending", **form):
    return _rpc(
        client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "status": status,
                "colorBreakdown": entries,
                "componentsConsumed": [{"itemName": "RawMat", "qty": 1}],
                **form,
            }
        ],
        mutation=True,
    ).get_json()


def _lot(client, process_id, entries, status="Pending", **form):
    body = _try_lot(client, process_id, entries, status, **form)
    assert body["success"] is True, body["message"]
    return body["data"]["row"]


def _paint(client, process_id, colors, status="Pending", qty=10):
    """A painting lot: its colours are typed in, as a first lot's are."""
    return _lot(
        client, process_id, [_entry(c, qty, custom=True) for c in colors], status
    )


def _set_status(client, row, status):
    body = _rpc(
        client,
        "updateProductionStatus",
        [row["rowIdx"], row["qty"], status],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    return body


def _draws(*items):
    return [
        {
            "itemName": name,
            "qtyPerUnit": 1,
            "sourceType": "POOL",
            "colorGroup": "COMMON",
        }
        for name in items
    ]


def _line(item, color, qty):
    return {"itemName": item, "sourceType": "POOL", "colorGroup": color, "qty": qty}


def _frame_and_fitting(client):
    """(frame item, its painting process, fitted item, its fitting process)."""
    paint, paint_id = _save_process(client)
    frame = paint["outputItemName"]
    fit, fit_id = _save_process(
        client,
        outputItemName=_unique_name("FittedFrame"),
        components=_draws(frame),
    )
    return frame, paint_id, fit["outputItemName"], fit_id


def _offered(client, process_id):
    """The colours the form lists for a new lot: by section, and flat."""
    axes = _data(client, "getProcessColorAxes", process_id)["axes"]
    return (
        [a["colors"] for a in axes],
        _data(client, "getProcessColorGroups", process_id),
    )


def _coming(client, item):
    return {
        e["color"]: e
        for e in _data(client, "getUnfinishedPoolColors")
        if e["outputItemName"] == item
    }


def _pool_rows(client, item):
    return {
        r["color"]: r["availableQty"]
        for r in _data(client, "getWarehousePoolData")
        if r["outputItemName"] == item
    }


# ─────────────────────────────────────────────────────────────────────────
# Which colours are offered
# ─────────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("status", ["Pending", "In Progress"])
def test_the_colours_of_an_unfinished_lot_are_offered(erp_client, status):
    frame, paint_id, _fitted, fit_id = _frame_and_fitting(erp_client)
    assert _offered(erp_client, fit_id) == ([], [])

    _paint(erp_client, paint_id, ["Blue-Golden", "Red-Grey"], status)

    colors = ["Blue-Golden", "Red-Grey"]
    assert _offered(erp_client, fit_id) == ([colors], colors)
    assert _pool_rows(erp_client, frame) == {}


def test_a_colour_still_being_made_joins_the_ones_in_the_pool(erp_client):
    _frame, paint_id, _fitted, fit_id = _frame_and_fitting(erp_client)
    _paint(erp_client, paint_id, ["Blue-White", "Red-White"], "Completed")
    _paint(erp_client, paint_id, ["Purple-White", "Red-White"])

    colors = ["Blue-White", "Purple-White", "Red-White"]
    assert _offered(erp_client, fit_id) == ([colors], colors)


def test_a_cancelled_or_deleted_lot_offers_nothing(erp_client):
    frame, paint_id, _fitted, fit_id = _frame_and_fitting(erp_client)
    cancelled = _paint(erp_client, paint_id, ["Blue-White", "Red-White"])
    _set_status(erp_client, cancelled, "Cancelled")
    deleted = _paint(erp_client, paint_id, ["Pink-White", "Grey-White"])
    body = _rpc(
        erp_client, "deleteProduction", [deleted["rowIdx"]], mutation=True
    ).get_json()
    assert body["success"] is True, body["message"]

    assert _offered(erp_client, fit_id) == ([], [])
    assert _coming(erp_client, frame) == {}


def test_a_frame_and_a_mudguard_of_the_same_colours_stay_one_section(erp_client):
    """Two pool items in the same colours are one choice. A new frame colour
    on the way must not split them into two sections until it is painted."""
    frame, frame_id = _save_process(erp_client)
    guard, guard_id = _save_process(erp_client)
    for process_id in (frame_id, guard_id):
        _paint(erp_client, process_id, ["Blue", "Red"], "Completed")
    _fit, fit_id = _save_process(
        erp_client,
        components=_draws(frame["outputItemName"], guard["outputItemName"]),
    )
    assert _offered(erp_client, fit_id)[0] == [["Blue", "Red"]]

    _paint(erp_client, frame_id, ["Green"])

    assert _offered(erp_client, fit_id)[0] == [["Blue", "Green", "Red"]]


# ─────────────────────────────────────────────────────────────────────────
# Logging the next stage's lot
# ─────────────────────────────────────────────────────────────────────────


def _pool_after(client, complete_in):
    """A painting lot of 10 + 10 and a fitting lot of 6 on it, both logged
    Pending, then completed in the order given."""
    frame, paint_id, fitted, fit_id = _frame_and_fitting(client)
    paint = _paint(client, paint_id, ["Blue-Golden", "Red-Grey"])
    fit = _lot(
        client,
        fit_id,
        [_entry("Blue-Golden", 6)],
        componentsConsumed=[_line(frame, "Blue-Golden", 6)],
    )
    assert _pool_rows(client, frame) == _pool_rows(client, fitted) == {}
    messages = {}
    for name in complete_in:
        lot = {"paint": paint, "fit": fit}[name]
        messages[name] = _set_status(client, lot, "Completed")["message"]
    return _pool_rows(client, frame), _pool_rows(client, fitted), messages


def test_the_next_lot_can_be_logged_before_this_one_is_completed(erp_client):
    frames, fitted, messages = _pool_after(erp_client, ["paint", "fit"])
    assert frames == {"Blue-Golden": 4, "Red-Grey": 10}
    assert fitted == {"Blue-Golden": 6}
    assert "Warning" not in messages["fit"]


def test_completing_the_next_lot_first_warns_and_ends_the_same(erp_client):
    frames, fitted, messages = _pool_after(erp_client, ["fit", "paint"])
    assert frames == {"Blue-Golden": 4, "Red-Grey": 10}
    assert fitted == {"Blue-Golden": 6}
    assert "Warning: Only 0 unit(s)" in messages["fit"]


def test_a_colour_nobody_is_making_is_still_refused(erp_client):
    _frame, paint_id, _fitted, fit_id = _frame_and_fitting(erp_client)
    _paint(erp_client, paint_id, ["Blue-Golden", "Red-Grey"])
    body = _try_lot(erp_client, fit_id, [_entry("Pink-Purple", 5)])
    assert body["success"] is False
    assert "Pink-Purple" in body["message"]


def test_a_lot_saves_again_after_the_one_before_it_is_cancelled(erp_client):
    """Its own colours stay known to it, so it can be corrected."""
    _frame, paint_id, _fitted, fit_id = _frame_and_fitting(erp_client)
    paint = _paint(erp_client, paint_id, ["Blue-Golden", "Red-Grey"])
    fit = _lot(erp_client, fit_id, [_entry("Blue-Golden", 6)])
    _set_status(erp_client, paint, "Cancelled")

    row = _lot(erp_client, fit_id, [_entry("Blue-Golden", 4)], rowIdx=fit["rowIdx"])
    assert row["qty"] == 4


# ─────────────────────────────────────────────────────────────────────────
# What is on the way: getUnfinishedPoolColors
# ─────────────────────────────────────────────────────────────────────────


def test_each_colour_says_how_many_are_coming_and_in_which_lots(erp_client):
    frame, paint_id, *_ = _frame_and_fitting(erp_client)
    first = _paint(erp_client, paint_id, ["Blue-Golden", "Red-Grey"], qty=30)
    second = _paint(erp_client, paint_id, ["Blue-Golden"], "In Progress", qty=5)
    _paint(erp_client, paint_id, ["Blue-Golden"], "Completed", qty=100)

    coming = _coming(erp_client, frame)
    assert {c: e["qty"] for c, e in coming.items()} == {
        "Blue-Golden": 35,
        "Red-Grey": 30,
    }
    assert coming["Blue-Golden"]["lots"] == [
        {
            "lotNumber": first["lotNumber"],
            "status": "Pending",
            "assignedTo": "Worker A",
            "qty": 30,
        },
        {
            "lotNumber": second["lotNumber"],
            "status": "In Progress",
            "assignedTo": "Worker A",
            "qty": 5,
        },
    ]


def test_what_was_received_of_a_lot_is_no_longer_coming(erp_client):
    """A receipt puts its goods into the pool when they arrive."""
    frame, paint_id, _fitted, fit_id = _frame_and_fitting(erp_client)
    row = _paint(erp_client, paint_id, ["Blue-Golden", "Red-Grey"], "In Progress")
    body = _receive(
        erp_client,
        row,
        [
            {"color": "Blue-Golden", "size": "", "qty": 4},
            {"color": "Red-Grey", "size": "", "qty": 10},
        ],
    )
    assert body["success"] is True, body["message"]

    assert _pool_rows(erp_client, frame) == {"Blue-Golden": 4, "Red-Grey": 10}
    coming = _coming(erp_client, frame)
    assert {c: e["qty"] for c, e in coming.items()} == {"Blue-Golden": 6}
    colors = ["Blue-Golden", "Red-Grey"]
    assert _offered(erp_client, fit_id) == ([colors], colors)


def _frame_rim_cycle(client):
    """Frames and rims, a fitting that joins them, and a packing after it."""
    frame, frame_id = _save_process(client, outputItemName=_unique_name("Frame"))
    rim, rim_id = _save_process(client, outputItemName=_unique_name("Rim"))
    _paint(client, rim_id, ["Black", "Bcp"], "Completed")
    _paint(client, frame_id, ["Blue-White", "Red-White"], "Completed")
    names = frame["outputItemName"], rim["outputItemName"]
    fit, fit_id = _save_process(
        client,
        outputItemName=_unique_name("FittedFrame"),
        primaryColorAxis=names[0],
        components=_draws(*names),
    )
    _pack, pack_id = _save_process(client, components=_draws(fit["outputItemName"]))
    return frame_id, names, fit["outputItemName"], fit_id, pack_id


def test_a_frame_and_rim_pair_is_named_as_the_pool_will_name_it(erp_client):
    """Painting, fitting and packing, the first two still being made: the
    packing is offered "Purple-White / Black", the name the fitted frames get
    once both lots are Completed."""
    frame_id, (frame, rim), fitted, fit_id, pack_id = _frame_rim_cycle(erp_client)
    paint = _paint(erp_client, frame_id, ["Purple-White"])
    fit = _lot(
        erp_client,
        fit_id,
        [
            _entry("Purple-White", 6, axis=_axis(frame)),
            _entry("Black", 6, counts=False, axis=_axis(rim)),
        ],
        primaryColorAxis=frame,
        primaryColorAxisKey=_axis(frame),
        componentsConsumed=[_line(frame, "Purple-White", 6), _line(rim, "Black", 6)],
    )

    named = "Purple-White / Black"
    assert {c: e["qty"] for c, e in _coming(erp_client, fitted).items()} == {named: 6}
    assert _offered(erp_client, pack_id) == ([[named]], [named])
    assert _pool_rows(erp_client, fitted) == {}

    _set_status(erp_client, paint, "Completed")
    _set_status(erp_client, fit, "Completed")
    assert _pool_rows(erp_client, fitted) == {named: 6}
    assert _coming(erp_client, fitted) == {}
    assert _offered(erp_client, pack_id) == ([[named]], [named])


def test_goods_made_for_one_product_are_not_shown_as_coming(erp_client):
    """No lot can draw on them, so the form leaves them out of what is
    available too."""
    payload, process_id = _save_process(erp_client, isFinalStage=True)
    cycle = payload["outputItemName"]
    colors = [_entry("Blue-Golden", 10, custom=True)]
    _lot(erp_client, process_id, colors, productId="PRD-1", productName="Some Cycle")
    assert _coming(erp_client, cycle) == {}
    _lot(erp_client, process_id, colors)
    assert _coming(erp_client, cycle)["Blue-Golden"]["qty"] == 10


def test_a_recipe_that_draws_on_itself_does_not_hang(erp_client):
    payload, process_id = _save_process(erp_client)
    item = payload["outputItemName"]
    body = _rpc(
        erp_client,
        "saveProcess",
        [{**payload, "processId": process_id, "components": _draws(item)}],
        mutation=True,
    ).get_json()
    if not body["success"]:
        pytest.skip("a process may not draw on its own output")
    _paint(erp_client, process_id, ["Blue", "Red"])
    assert set(_coming(erp_client, item)) == {"Blue", "Red"}
    assert _offered(erp_client, process_id)[1] == ["Blue", "Red"]
