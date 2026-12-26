"""Renaming what a process makes (its Output Item Name) changes a name and
nothing else.

The output is known by that name in more places than its own process: the
colour groups of the processes that draw it, and the lots picked from those
groups; the answers given on its Warehouse Pool rows; the cards on the plan
board. Each one left on the old name lost what was recorded there.
"""

from __future__ import annotations

import pytest

from app.erp.services.process_service import _renamed_axis_key, _renamed_axis_label

from .test_warehouse import _rpc, _save_process, _unique_name
from .test_warehouse_composite import _axis_key, _save_lot


def _read(client, method, *args):
    body = _rpc(client, method, list(args)).get_json()
    assert body["success"] is True, body["message"]
    return body["data"]


def _do(client, method, *args):
    body = _rpc(client, method, list(args), mutation=True).get_json()
    assert body["success"] is True, body["message"]
    return body


def _output(client, name, colours, qty=50, **overrides):
    """A process making `name`, with `qty` of each colour in the pool."""
    payload, process_id = _save_process(
        client, outputItemName=_unique_name(name), **overrides
    )
    for colour in colours:
        _do(
            client,
            "saveWarehousePoolOpening",
            {"processId": process_id, "qty": qty, "color": colour},
        )
    return payload["outputItemName"], process_id


def _rename(client, process_id, new_name):
    """What the Process form does: everything as it was read, one name typed."""
    process = next(
        p for p in _read(client, "getProcessData") if p["processId"] == process_id
    )
    recipe = _read(client, "getProcessComponentsData", process_id)
    links = _read(client, "getProcessColorLinksData", process_id)
    _do(
        client,
        "saveProcess",
        {
            **process,
            "outputItemName": new_name,
            "components": recipe,
            "colorLinks": links,
        },
    )
    return new_name


def _rows(client, name) -> dict:
    return {
        b["color"]: b["availableQty"]
        for b in _read(client, "getWarehousePoolData")
        if b["outputItemName"] == name
    }


def _drawing(*names):
    return [
        {
            "itemName": name,
            "qtyPerUnit": 1,
            "sourceType": "POOL",
            "colorGroup": "COMMON",
        }
        for name in names
    ]


def _entry(colour, qty, key, counts=True, **more):
    return {
        "color": colour,
        "qty": qty,
        "countsTowardTotal": counts,
        "axisKey": key,
        **more,
    }


def _fitting(client):
    """Cycles fitted from a painted frame and a painted mudguard, counted by
    the frame, dispatched by the mudguard. (name, id, {part: (name, id)})"""
    frame = _output(client, "Painted Frame", ("Red", "Blue"))
    guard = _output(client, "Painted Mudguard", ("Black", "White"))
    payload, process_id = _save_process(
        client,
        outputItemName=_unique_name("Fitted Cycle"),
        isFinalStage=True,
        primaryColorAxis=frame[0],
        dispatchDifferentiator=guard[0],
        components=_drawing(frame[0], guard[0]),
    )
    return payload["outputItemName"], process_id, {"frame": frame, "guard": guard}


@pytest.mark.parametrize("part", ["frame", "guard"])
def test_the_goods_made_from_it_stay_on_the_row_that_was_counted(erp_client, part):
    """12 Red / Black cycles made, the shelf counted at 9, then the frame or
    the mudguard renamed. The lot's group had no name any more, so its goods
    were filed as "Black / Red": the 12 came back beside the 9 counted."""
    cycle, process_id, made_from = _fitting(erp_client)
    frame, guard = made_from["frame"][0], made_from["guard"][0]
    _save_lot(
        erp_client,
        process_id,
        frame,
        [
            _entry("Red", 12, _axis_key(frame)),
            _entry("Black", 12, _axis_key(guard), counts=False),
        ],
    )
    _do(
        erp_client,
        "adjustWarehousePoolManually",
        cycle,
        process_id,
        "",
        "Red / Black",
        9,
        "counted",
    )
    assert _rows(erp_client, cycle) == {"Red / Black": 9}

    old_name, renamed_id = made_from[part]
    new_name = _rename(erp_client, renamed_id, _unique_name("Zed"))
    assert _rows(erp_client, cycle) == {"Red / Black": 9}

    # The next save of anything works the pool out again.
    _do(
        erp_client,
        "saveWarehousePoolOpening",
        {"processId": renamed_id, "qty": 1, "color": "Green"},
    )
    assert _rows(erp_client, cycle) == {"Red / Black": 9}

    keys = {_axis_key(new_name if n == old_name else n) for n in (frame, guard)}
    lot = next(
        r
        for r in _read(erp_client, "getProductionData")
        if r["processId"] == process_id
    )
    assert {e["axisKey"] for e in lot["colorBreakdown"]} == keys


@pytest.mark.parametrize("part", ["frame", "guard"])
def test_the_process_after_it_keeps_its_choices(erp_client, part):
    """Its Primary Axis fell back to the first group, and Ready to Dispatch
    went from "Fitted Cycle / Black" to one row for every colour."""
    cycle, process_id, made_from = _fitting(erp_client)
    frame, guard = made_from["frame"][0], made_from["guard"][0]
    _save_lot(
        erp_client,
        process_id,
        frame,
        [
            _entry("Red", 12, _axis_key(frame)),
            _entry("Black", 12, _axis_key(guard), counts=False),
        ],
    )

    old_name, renamed_id = made_from[part]
    new_name = _rename(erp_client, renamed_id, _unique_name("Zed"))

    groups = _read(erp_client, "getProcessColorAxes", process_id)
    named = {"frame": frame, "guard": guard, part: new_name}
    assert groups["primaryColorAxis"] == named["frame"]
    assert groups["primaryIsDefault"] is False
    assert groups["dispatchDifferentiator"] == named["guard"]
    ready = [
        r["productName"]
        for r in _read(erp_client, "getReadyToDispatchData")
        if r["productId"] == cycle
    ]
    assert ready == [f"{cycle} / Black"]


def test_a_lot_divided_over_two_groups_stays_divided(erp_client):
    cycle, process_id, made_from = _fitting(erp_client)
    frame, (guard, guard_id) = made_from["frame"][0], made_from["guard"]
    _save_lot(
        erp_client,
        process_id,
        frame,
        [
            _entry(
                "Red",
                10,
                _axis_key(frame),
                splits=[
                    {"qty": 6, "axes": {_axis_key(guard): "Black"}},
                    {"qty": 4, "axes": {_axis_key(guard): "White"}},
                ],
            ),
            _entry("Black", 6, _axis_key(guard), counts=False),
            _entry("White", 4, _axis_key(guard), counts=False),
        ],
    )
    made = {"Red / Black": 6, "Red / White": 4}
    assert _rows(erp_client, cycle) == made

    _rename(erp_client, guard_id, _unique_name("Zed"))
    assert _rows(erp_client, cycle) == made


def test_a_group_of_two_outputs_follows_whichever_is_renamed(erp_client):
    """Frame and fork come in the same colours, so they are one group, called
    after both in order of name: renaming can turn that order round."""
    frame, frame_id = _output(erp_client, "Frame, 26 inch", ("Red", "Blue"))
    fork, _ = _output(erp_client, "Fork", ("Red", "Blue"))
    guard, _ = _output(erp_client, "Mudguard", ("Black", "White"))
    both = ", ".join(sorted((frame, fork), key=str.lower))
    payload, process_id = _save_process(
        erp_client,
        primaryColorAxis=both,
        components=_drawing(frame, fork, guard),
    )
    _save_lot(
        erp_client,
        process_id,
        both,
        [
            _entry("Red", 12, _axis_key(both)),
            _entry("Black", 12, _axis_key(guard), counts=False),
        ],
    )
    assert _rows(erp_client, payload["outputItemName"]) == {"Red / Black": 12}

    renamed = _rename(erp_client, frame_id, _unique_name("Bare Frame, 26 inch"))
    groups = _read(erp_client, "getProcessColorAxes", process_id)
    assert groups["primaryColorAxis"] == f"{renamed}, {fork}"
    assert groups["primaryIsDefault"] is False
    assert _rows(erp_client, payload["outputItemName"]) == {"Red / Black": 12}


def test_a_linked_group_follows_in_its_own_order(erp_client):
    """Rims and frames paired by Process Color Links are one group, called
    after both in recipe order, not in order of name."""
    frame, frame_id = _output(erp_client, "Frame", ("Black", "White"))
    rim, rim_id = _output(erp_client, "Rim", ("Red", "Blue"))
    guard, _ = _output(erp_client, "Mudguard", ("Grey", "Kraft"))
    rims = next(
        p for p in _read(erp_client, "getProcessData") if p["processId"] == rim_id
    )
    _do(
        erp_client,
        "saveProcess",
        {
            **rims,
            "components": [],
            "colorLinks": [
                {"otherProcessId": frame_id, "myColor": a, "theirColor": b}
                for a, b in (("Red", "Black"), ("Blue", "White"))
            ],
        },
    )
    payload, process_id = _save_process(
        erp_client,
        primaryColorAxis=f"{rim}, {frame}",
        components=_drawing(rim, frame, guard),
    )
    _save_lot(
        erp_client,
        process_id,
        f"{rim}, {frame}",
        [
            _entry("Red / Black", 12, f"merged:{rim}, {frame}".lower()),
            _entry("Grey", 12, _axis_key(guard), counts=False),
        ],
    )
    made = {"Red / Black / Grey": 12}
    assert _rows(erp_client, payload["outputItemName"]) == made

    renamed = _rename(erp_client, rim_id, _unique_name("Zed Rim"))
    groups = _read(erp_client, "getProcessColorAxes", process_id)
    assert groups["primaryColorAxis"] == f"{renamed}, {frame}"
    assert groups["primaryIsDefault"] is False
    assert _rows(erp_client, payload["outputItemName"]) == made


def test_a_group_typed_on_the_recipe_keeps_its_name(erp_client):
    """Even one that is called exactly what the output was."""
    seat, seat_id = _output(erp_client, "Seat", ("Grey", "Kraft"))
    guard, _ = _output(erp_client, "Mudguard", ("Black", "White"))
    _payload, process_id = _save_process(
        erp_client,
        primaryColorAxis=seat,
        components=[
            *_drawing(guard),
            *(
                {
                    "itemName": f"Seat Cover {colour}",
                    "qtyPerUnit": 1,
                    "sourceType": "ITEM",
                    "colorGroup": colour,
                    "colorAxis": seat,
                }
                for colour in ("Tan", "Brown")
            ),
        ],
    )

    _rename(erp_client, seat_id, _unique_name("Zed"))
    groups = _read(erp_client, "getProcessColorAxes", process_id)
    assert groups["primaryColorAxis"] == seat
    assert groups["primaryIsDefault"] is False


@pytest.mark.parametrize(
    "key, old, new, expected",
    [
        ("pool:frame", "Frame", "Body", "pool:body"),
        ("pool:fork, frame", "Frame", "Body", "pool:body, fork"),
        # A comma belongs to the name when there is an output of that name.
        ("pool:fork, rim, black", "Rim, Black", "Wheel", "pool:fork, wheel"),
        ("pool:rim, black", "Rim", "Hub", "pool:rim, black"),
        # Two groups paired by a Process Color Link stand in recipe order.
        ("merged:rim, guard colour", "Rim", "Wheel", "merged:wheel, guard colour"),
        # A name typed on the recipe is not the output's to change.
        ("tag:frame", "Frame", "Body", "tag:frame"),
        ("pool:frame, something gone", "Frame", "Body", "pool:frame, something gone"),
        ("pool:Fork", "Frame", "Body", "pool:Fork"),
        ("", "Frame", "Body", ""),
        (None, "Frame", "Body", ""),
    ],
)
def test_a_groups_key_after_a_rename(key, old, new, expected):
    names = {"frame", "fork", "rim", "rim, black", "guard colour"}
    assert _renamed_axis_key(key, names, old, new) == expected


def test_a_groups_label_keeps_its_capitals():
    names = {"frame", "fork"}
    assert _renamed_axis_label("Fork, Frame", names, "FRAME", "Body") == "Body, Fork"


def test_a_row_that_is_not_stock_stays_so(erp_client):
    """Marked as a note on other goods, the row counted as stock again."""
    name, process_id = _output(erp_client, "Seat", ("Grey", "Red"), qty=30)
    _do(
        erp_client,
        "setWarehousePoolBucketCountsTowardTotal",
        name,
        process_id,
        "",
        "Grey",
        False,
    )

    def stock(of):
        return {
            b["color"]: b["countsTowardTotal"]
            for b in _read(erp_client, "getWarehousePoolData")
            if b["outputItemName"] == of
        }

    assert stock(name) == {"Grey": False, "Red": True}
    renamed = _rename(erp_client, process_id, _unique_name("Saddle"))
    assert stock(renamed) == {"Grey": False, "Red": True}

    # Renamed back over an answer left there by a process since retired.
    other, other_id = _output(erp_client, "Old Seat", ("Grey",), qty=5)
    _do(
        erp_client,
        "setWarehousePoolBucketCountsTowardTotal",
        other,
        other_id,
        "",
        "Grey",
        True,
    )
    _do(
        erp_client,
        "saveProcess",
        {
            **next(
                p
                for p in _read(erp_client, "getProcessData")
                if p["processId"] == other_id
            ),
            "active": False,
            "components": [],
            "colorLinks": [],
        },
    )
    _rename(erp_client, process_id, other)
    assert stock(other)["Grey"] is False


def test_a_plan_card_can_still_be_changed_and_dispatched(erp_client):
    """A card for goods dispatched by their output's name kept the old one:
    "Only 0.0 unit(s)" on every change, and its 4 could be planned again."""
    name, process_id = _output(erp_client, "Kit Cycle", ("",), isFinalStage=True)

    def card(product, qty, **more):
        return _rpc(
            erp_client,
            "saveDispatchPlanLine",
            [
                {
                    "planDate": "2026-08-09",
                    "clientName": "Hero Dealers",
                    "productId": product,
                    "productName": product,
                    "qty": qty,
                    "sortOrder": 0,
                    **more,
                }
            ],
            mutation=True,
        ).get_json()

    line_id = card(name, 4)["data"]["lineId"]
    renamed = _rename(erp_client, process_id, _unique_name("Kit Bike"))

    saved = next(
        r for r in _read(erp_client, "getDispatchPlans") if r["lineId"] == line_id
    )
    assert (saved["productId"], saved["productName"]) == (renamed, renamed)
    changed = card(renamed, 5, lineId=line_id)
    assert changed["success"] is True, changed["message"]
    # 50 made, 5 on the card: 46 more is one too many.
    assert card(renamed, 46)["success"] is False
    assert card(renamed, 45)["success"] is True


def test_two_groups_paired_with_each_other_stay_paired(erp_client):
    """Process Color Links between two of a process's own groups name both."""
    cycle, process_id, made_from = _fitting(erp_client)
    frame, (guard, guard_id) = made_from["frame"][0], made_from["guard"]
    process = next(
        p for p in _read(erp_client, "getProcessData") if p["processId"] == process_id
    )
    _do(
        erp_client,
        "saveProcess",
        {
            **process,
            "components": _read(erp_client, "getProcessComponentsData", process_id),
            "colorLinks": [
                {
                    "otherProcessId": process_id,
                    "myColor": "Red",
                    "theirColor": "Black",
                    "myAxisKey": _axis_key(frame),
                    "theirAxisKey": _axis_key(guard),
                }
            ],
        },
    )

    renamed = _rename(erp_client, guard_id, _unique_name("Zed"))
    (link,) = _read(erp_client, "getProcessColorLinksData", process_id)
    assert {link["myAxisKey"], link["theirAxisKey"]} == {
        _axis_key(frame),
        _axis_key(renamed),
    }


def _question(client, process_id, new_name):
    return _read(client, "getOutputRenameQuestion", process_id, new_name)["question"]


def test_a_rename_says_what_goes_with_it(erp_client):
    """On 23 December 2026 the Orbit painting process was typed over to make a
    Holiday one, and Orbit's stock, lots and recipes silently became Holiday's.
    """
    cycle, process_id, made_from = _fitting(erp_client)
    frame, frame_id = made_from["frame"]
    new = _unique_name("Holiday Frame")

    asked = _question(erp_client, frame_id, new)
    fitting = next(
        p["processName"]
        for p in _read(erp_client, "getProcessData")
        if p["processId"] == process_id
    )
    assert f'"{frame}" will be renamed to "{new}"' in asked
    assert "its Warehouse Pool stock (" in asked
    assert f"the recipe of {fitting}" in asked
    assert "add a new process" in asked
    # Asking changes nothing.
    assert _rows(erp_client, frame)
    assert not _rows(erp_client, new)


def test_a_rename_counts_the_lots_already_made(erp_client):
    name, process_id = _output(erp_client, "Plain Frame", [])
    assert _question(erp_client, process_id, "Another") == ""

    for lots in ("1 lot", "2 lots"):
        _do(
            erp_client,
            "saveProduction",
            {
                "processId": process_id,
                "productionDate": "2026-08-09",
                "qty": 5,
                "status": "Pending",
                "assignedTo": "Test Contractor",
                "componentsConsumed": [
                    {"itemName": _unique_name("Paint"), "size": "", "qty": 5}
                ],
            },
        )
        assert f"- {lots}\n" in _question(erp_client, process_id, "Another")


@pytest.mark.parametrize("change", [str.upper, str.lower, lambda n: f"  {n} "])
def test_the_same_name_in_other_capitals_is_not_asked_about(erp_client, change):
    name, process_id = _output(erp_client, "Same Frame", ["Red"])
    assert _question(erp_client, process_id, change(name)) == ""
    assert _question(erp_client, process_id, "") == ""
    assert _question(erp_client, "", "Another") == ""
