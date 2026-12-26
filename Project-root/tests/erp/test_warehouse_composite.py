"""Composite color engine tests, ported behavior from Apps_Script's
module_warehouse.js (_composeLotColorKey / _colorOrderKey) and
module_process.js (getAxisOrderByProcess) -- GAS e37529e / 1288076 /
20815ee.

Warehouse Pool Pass 1 credits ONE composite bucket per primary color,
pairing in every genuinely independent axis, using a canonical segment
order taken from the process's own recipe rather than colorBreakdown
array order. Kept separate from test_warehouse.py, which pins the
pre-composite single-independent-entry behavior that still holds for
lots carrying no axis keys.
"""

from __future__ import annotations

import pytest

from .test_warehouse import _rpc, _save_process


def _three_axis_setup(erp_client):
    """Downstream process consuming three upstream pool items, so its own
    recipe defines three color axes in a known order. Returns
    (down_payload, down_id, [upstream output item names]).
    """
    upstream = []
    for colors in (("Black", "Blue"), ("Red", "Green"), ("Grey", "Kraft")):
        payload, pid = _save_process(erp_client)
        for color in colors:
            _rpc(
                erp_client,
                "saveWarehousePoolOpening",
                [{"processId": pid, "qty": 50, "color": color}],
                mutation=True,
            )
        upstream.append(payload["outputItemName"])

    down_payload, down_id = _save_process(
        erp_client,
        # save_process now REFUSES a 2+-axis process with no Primary Axis
        # (it is a real choice, not something to default silently). The
        # first axis in recipe order is exactly what it used to pick on
        # its own, so naming it here keeps every assertion below testing
        # the same behaviour it always did.
        primaryColorAxis=upstream[0],
        components=[
            {
                "itemName": name,
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
            for name in upstream
        ],
    )
    return down_payload, down_id, upstream


def _axis_key(output_item_name: str) -> str:
    return f"pool:{output_item_name.lower()}"


def _save_lot(erp_client, down_id, primary_axis, color_breakdown):
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "primaryColorAxis": primary_axis,
                "status": "Completed",
                "colorBreakdown": color_breakdown,
                "componentsConsumed": [
                    {"itemName": "RawMat", "qty": 1, "sourceType": "ITEM"}
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return body


def _credited_buckets(erp_client, output_item_name) -> dict:
    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    return {
        b["color"]: b["producedQty"]
        for b in pool
        if b["outputItemName"] == output_item_name and b["producedQty"] > 0
    }


def test_composite_credit_combines_three_independent_axes(erp_client):
    """Two independent non-primary entries on DIFFERENT axes combine into
    one composite bucket. The old rule capped this at one independent
    entry and fell back to crediting each color separately.
    """
    down_payload, down_id, upstream = _three_axis_setup(erp_client)

    _save_lot(
        erp_client,
        down_id,
        upstream[0],
        [
            {
                "color": "Black",
                "qty": 10,
                "countsTowardTotal": True,
                "axisKey": _axis_key(upstream[0]),
            },
            {
                "color": "Red",
                "qty": 10,
                "countsTowardTotal": False,
                "axisKey": _axis_key(upstream[1]),
            },
            {
                "color": "Grey",
                "qty": 10,
                "countsTowardTotal": False,
                "axisKey": _axis_key(upstream[2]),
            },
        ],
    )

    credited = _credited_buckets(erp_client, down_payload["outputItemName"])
    assert len(credited) == 1, f"expected one composite bucket, got {credited}"
    color, qty = next(iter(credited.items()))
    assert set(color.split(" / ")) == {"Black", "Red", "Grey"}
    assert qty == 10


def test_composite_credit_ignores_color_breakdown_array_order(erp_client):
    """Two lots naming the same real combination in different
    colorBreakdown order must land in ONE bucket, not split stock across
    two differently-ordered ones -- what the canonical ordering in
    _compose_lot_color_key exists to prevent.
    """
    down_payload, down_id, upstream = _three_axis_setup(erp_client)

    entries = [
        {
            "color": "Black",
            "qty": 4,
            "countsTowardTotal": True,
            "axisKey": _axis_key(upstream[0]),
        },
        {
            "color": "Red",
            "qty": 4,
            "countsTowardTotal": False,
            "axisKey": _axis_key(upstream[1]),
        },
        {
            "color": "Grey",
            "qty": 4,
            "countsTowardTotal": False,
            "axisKey": _axis_key(upstream[2]),
        },
    ]
    _save_lot(erp_client, down_id, upstream[0], entries)
    # Same combination, reversed array order -- must NOT open a second bucket.
    _save_lot(erp_client, down_id, upstream[0], list(reversed(entries)))

    credited = _credited_buckets(erp_client, down_payload["outputItemName"])
    assert len(credited) == 1, f"stock split across {credited}"
    assert next(iter(credited.values())) == 8


def test_composite_credit_falls_back_when_one_axis_is_ambiguous(erp_client):
    """Two independent entries on the SAME axis give no way to tell which
    pairs with the primary, so crediting falls back to one bucket per
    entry -- the pre-composite behavior.
    """
    down_payload, down_id, upstream = _three_axis_setup(erp_client)
    shared_axis = _axis_key(upstream[1])

    _save_lot(
        erp_client,
        down_id,
        upstream[0],
        [
            {
                "color": "Black",
                "qty": 10,
                "countsTowardTotal": True,
                "axisKey": _axis_key(upstream[0]),
            },
            {
                "color": "Red",
                "qty": 6,
                "countsTowardTotal": False,
                "axisKey": shared_axis,
            },
            {
                "color": "Green",
                "qty": 4,
                "countsTowardTotal": False,
                "axisKey": shared_axis,
            },
        ],
    )

    credited = _credited_buckets(erp_client, down_payload["outputItemName"])
    assert set(credited) == {"Black", "Red", "Green"}, (
        f"expected per-entry fallback, got {credited}"
    )


def test_composite_credit_one_bucket_per_primary_color(erp_client):
    """Two primary-axis entries produce two composite buckets, each
    carrying its own qty and each paired with the single independent axis
    value that applies to the whole lot.
    """
    down_payload, down_id, upstream = _three_axis_setup(erp_client)

    _save_lot(
        erp_client,
        down_id,
        upstream[0],
        [
            {
                "color": "Black",
                "qty": 6,
                "countsTowardTotal": True,
                "axisKey": _axis_key(upstream[0]),
            },
            {
                "color": "Blue",
                "qty": 4,
                "countsTowardTotal": True,
                "axisKey": _axis_key(upstream[0]),
            },
            {
                "color": "Red",
                "qty": 10,
                "countsTowardTotal": False,
                "axisKey": _axis_key(upstream[1]),
            },
        ],
    )

    credited = _credited_buckets(erp_client, down_payload["outputItemName"])
    assert len(credited) == 2, f"expected one bucket per primary color, got {credited}"
    for color, qty in credited.items():
        segments = set(color.split(" / "))
        assert "Red" in segments, f"independent axis missing from {color}"
        assert qty == (6 if "Black" in segments else 4)


def test_chained_composite_pool_axis_is_not_truncated(erp_client):
    """A pool item that has settled into exactly ONE color, where that one
    color is ITSELF a composite inherited from upstream ("Black / Kraft"),
    must still be a valid, creditable axis two layers further downstream --
    excluding it (the pre-1288076 len(item_colors) <= 1 rule) silently
    drops the whole upstream chain history: saveProduction would reject the
    very color the parent lot was credited under as "not a configured
    color sub-group for this process", since its axis was never recognized
    at all. Ports module_process.js#_poolItemIsColorAxis (GAS 1288076).
    """
    g1_payload, g1_id = _save_process(erp_client)
    _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": g1_id, "qty": 50, "color": "Black"}],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": g1_id, "qty": 50, "color": "Blue"}],
        mutation=True,
    )

    g2_payload, g2_id = _save_process(erp_client)
    _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": g2_id, "qty": 50, "color": "Kraft"}],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": g2_id, "qty": 50, "color": "White"}],
        mutation=True,
    )

    # Parent combines G1 + G2 but has so far only ever produced ONE
    # combination -- its own bucket carries exactly one composite color.
    parent_payload, parent_id = _save_process(
        erp_client,
        # save_process now REFUSES a 2+-axis process with no Primary Axis
        # (it is a real choice, not something to default silently). The
        # first axis in recipe order is exactly what it used to pick on
        # its own, so naming it here keeps every assertion below testing
        # the same behaviour it always did.
        primaryColorAxis=g1_payload["outputItemName"],
        components=[
            {
                "itemName": g1_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
            {
                "itemName": g2_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
        ],
    )
    g1_key = _axis_key(g1_payload["outputItemName"])
    g2_key = _axis_key(g2_payload["outputItemName"])
    _save_lot(
        erp_client,
        parent_id,
        g1_payload["outputItemName"],
        [
            {"color": "Black", "qty": 20, "countsTowardTotal": True, "axisKey": g1_key},
            {
                "color": "Kraft",
                "qty": 20,
                "countsTowardTotal": False,
                "axisKey": g2_key,
            },
        ],
    )
    assert set(_credited_buckets(erp_client, parent_payload["outputItemName"])) == {
        "Black / Kraft"
    }

    # Grandchild consumes parent's output as its only POOL component, plus
    # its own tag-based Seat Color axis.
    child_payload, child_id = _save_process(
        erp_client,
        # save_process now REFUSES a 2+-axis process with no Primary Axis
        # (it is a real choice, not something to default silently). The
        # first axis in recipe order is exactly what it used to pick on
        # its own, so naming it here keeps every assertion below testing
        # the same behaviour it always did.
        primaryColorAxis=parent_payload["outputItemName"],
        components=[
            {
                "itemName": parent_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
            {
                "itemName": "SeatPartGrey",
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "Grey",
                "colorAxis": "Seat Color",
            },
            {
                "itemName": "SeatPartYellow",
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "Yellow",
                "colorAxis": "Seat Color",
            },
        ],
    )

    axes = _rpc(erp_client, "getProcessColorAxes", [child_id]).get_json()["data"][
        "axes"
    ]
    pool_axes = [a for a in axes if a["source"] == "pool"]
    assert len(pool_axes) == 1, (
        f"parent's single composite color was dropped as a non-axis: {axes}"
    )
    assert pool_axes[0]["colors"] == ["Black / Kraft"]

    # The chain actually saves: a lot combining the inherited composite
    # with the child's own axis is accepted (pre-fix this raises "not a
    # configured color sub-group" because "Black / Kraft" was never a
    # recognized color once its axis got excluded), and credits a THREE
    # -segment bucket -- the inherited history was carried forward, not
    # dropped.
    parent_key = _axis_key(parent_payload["outputItemName"])
    _save_lot(
        erp_client,
        child_id,
        parent_payload["outputItemName"],
        [
            {
                "color": "Black / Kraft",
                "qty": 5,
                "countsTowardTotal": True,
                "axisKey": parent_key,
            },
            {
                "color": "Grey",
                "qty": 5,
                "countsTowardTotal": False,
                "axisKey": "tag:seat color",
            },
        ],
    )
    assert set(_credited_buckets(erp_client, child_payload["outputItemName"])) == {
        "Black / Kraft / Grey"
    }


def test_common_color_sub_group_case_insensitive_in_components_consumed(erp_client):
    """A POOL-sourced component whose Color Sub-Group was typed as
    "common" (lowercase) rather than the app's own "COMMON" spelling is
    still the COMMON sentinel, not a real color named "common" -- a
    case-sensitive compare drops it out of componentsConsumed entirely
    (understating, or here entirely skipping, Warehouse Pool Pass 2's
    debit for it). Ports GAS e37529e's isCommonColorGroup fix, at the one
    spot (save_production's colorBreakdown-driven component filter) this
    port had not yet routed through it.
    """
    upstream_payload, upstream_id = _save_process(erp_client)
    _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": upstream_id, "qty": 50}],
        mutation=True,
    )

    down_payload, down_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": upstream_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "common",
            },
            {
                "itemName": "FramePartRed",
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "Red",
                "colorAxis": "Frame Color",
            },
            {
                "itemName": "FramePartBlue",
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "Blue",
                "colorAxis": "Frame Color",
            },
        ],
    )

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "colorBreakdown": [
                    {
                        "color": "Red",
                        "qty": 5,
                        "countsTowardTotal": True,
                        "axisKey": "tag:frame color",
                    }
                ],
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 3,
                        "sourceType": "POOL",
                        "colorGroup": "common",
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    upstream_bucket = next(
        b
        for b in pool
        if b["outputItemName"] == upstream_payload["outputItemName"] and not b["color"]
    )
    assert upstream_bucket["consumedQty"] == 3


def test_independent_axis_survives_name_collision_with_a_primary_color(erp_client):
    """A non-primary axis whose colour merely LOOKS like part of a primary
    colour must still be paired into the composite bucket when the two
    entries carry different real axis keys.

    Regression for LOT-FTD001-0012 (process PRC-1008, "Fitting Frame 14
    inch Crysta S/Rim"). That lot's frame axis included "Red-Black" and
    its rim axis was "Black". _color_names_match("Red-Black", "Black") is
    True on the hyphen-segment heuristic, so the rim entry was judged a
    mirror of the primary and dropped -- and because the test is any()
    across EVERY primary colour, that single collision stripped "/ Black"
    from all six buckets the lot credited, not just the colliding one.

    The lot therefore landed under bare frame-colour names
    ("Orange-White" rather than "Orange-White / Black"), splitting 42
    units away from the "... / Black" buckets every previous lot on that
    process had used, and driving "Pink-White" to a negative available qty
    as downstream consumption kept debiting the composite name.

    The heuristic exists for legacy entries that carry no axis identity at
    all; when both sides DO carry a real axisKey and they differ, the axes
    are structurally known to be distinct and the name must not overrule
    that. test_composite_credit_combines_three_independent_axes and
    test_warehouse.py's own single-independent-entry tests pin the
    no-axisKey path that still relies on the name comparison.
    """
    frame_payload, frame_id = _save_process(erp_client)
    for color in ("Blue-Sky Blue", "Red-Black"):
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": frame_id, "qty": 50, "color": color}],
            mutation=True,
        )

    rim_payload, rim_id = _save_process(erp_client)
    for color in ("Black", "Chrome"):
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": rim_id, "qty": 50, "color": color}],
            mutation=True,
        )

    down_payload, down_id = _save_process(
        erp_client,
        primaryColorAxis=frame_payload["outputItemName"],
        components=[
            {
                "itemName": frame_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
            {
                "itemName": rim_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
        ],
    )

    frame_key = _axis_key(frame_payload["outputItemName"])
    rim_key = _axis_key(rim_payload["outputItemName"])
    _save_lot(
        erp_client,
        down_id,
        frame_payload["outputItemName"],
        [
            # "Blue-Sky Blue" does not collide; "Red-Black" does. Pre-fix,
            # the second one alone was enough to strip the rim from BOTH.
            {
                "color": "Blue-Sky Blue",
                "qty": 7,
                "countsTowardTotal": True,
                "axisKey": frame_key,
            },
            {
                "color": "Red-Black",
                "qty": 7,
                "countsTowardTotal": True,
                "axisKey": frame_key,
            },
            {
                "color": "Black",
                "qty": 14,
                "countsTowardTotal": False,
                "axisKey": rim_key,
            },
        ],
    )

    assert _credited_buckets(erp_client, down_payload["outputItemName"]) == {
        "Blue-Sky Blue / Black": 7,
        "Red-Black / Black": 7,
    }


def test_mirror_axis_without_axis_keys_still_folds_by_name(erp_client):
    """The name heuristic is unchanged for entries carrying no axisKey --
    the legacy shape it was written for. A non-primary entry that restates
    the primary ("Blue" against "Blue-White") is still folded away rather
    than paired in, so the axisKey rule above narrows the heuristic
    without removing it.
    """
    frame_payload, frame_id = _save_process(erp_client)
    for color in ("Blue-White", "Red-White"):
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": frame_id, "qty": 50, "color": color}],
            mutation=True,
        )

    rim_payload, rim_id = _save_process(erp_client)
    for color in ("Blue", "Green"):
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": rim_id, "qty": 50, "color": color}],
            mutation=True,
        )

    down_payload, down_id = _save_process(
        erp_client,
        primaryColorAxis=frame_payload["outputItemName"],
        components=[
            {
                "itemName": frame_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
            {
                "itemName": rim_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
        ],
    )

    _save_lot(
        erp_client,
        down_id,
        frame_payload["outputItemName"],
        [
            {"color": "Blue-White", "qty": 10, "countsTowardTotal": True},
            {"color": "Blue", "qty": 10, "countsTowardTotal": False},
        ],
    )

    assert _credited_buckets(erp_client, down_payload["outputItemName"]) == {
        "Blue-White": 10
    }


def _frame_rim_mudguard_setup(erp_client):
    """A Fitting process taking a painted frame, a fitted rim and a painted
    mudguard from the pool, in that recipe order, the frame primary.
    Returns (down_payload, down_id, {"frame"|"rim"|"mudguard": item name}).
    """
    upstream = {}
    for part, colors in (
        ("frame", ("Blue-White", "Pink-White", "Red-Black")),
        ("rim", ("Black", "BCP")),
        ("mudguard", ("Blue", "Pink", "Red")),
    ):
        payload, pid = _save_process(erp_client)
        for color in colors:
            _rpc(
                erp_client,
                "saveWarehousePoolOpening",
                [{"processId": pid, "qty": 50, "color": color}],
                mutation=True,
            )
        upstream[part] = payload["outputItemName"]

    down_payload, down_id = _save_process(
        erp_client,
        primaryColorAxis=upstream["frame"],
        components=[
            {
                "itemName": upstream[part],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
            for part in ("frame", "rim", "mudguard")
        ],
    )
    return down_payload, down_id, upstream


def _fitting_lot(erp_client, down_id, upstream, frame, qty, mudguard):
    """One frame colour on a Black rim, its mudguard painted to match."""
    return _save_lot(
        erp_client,
        down_id,
        upstream["frame"],
        [
            {
                "color": frame,
                "qty": qty,
                "countsTowardTotal": True,
                "axisKey": _axis_key(upstream["frame"]),
            },
            {
                "color": "Black",
                "qty": qty,
                "countsTowardTotal": False,
                "axisKey": _axis_key(upstream["rim"]),
            },
            {
                "color": mudguard,
                "qty": qty,
                "countsTowardTotal": False,
                "axisKey": _axis_key(upstream["mudguard"]),
            },
        ],
    )


def test_single_colour_lot_keeps_a_rim_that_shares_a_word_with_its_frame(
    erp_client,
):
    """A lot of ONE frame colour is credited "frame / rim" even when the
    rim's colour is a word of the frame's.

    Regression for LOT-FTD001-0014, -0031 and -0034 (Fitting Frame 14 inch
    Crysta S/Rim): Red-Black frames on Black rims, credited bare "Red-Black"
    while every other lot on the process credited "... / Black". With one
    counting colour, "Black" names every counting colour there is, so the
    rim axis passed for a mirror and was folded away. The process's other
    lots show the rim does not follow the frame colour (Black under
    Blue-White and Pink-White too), and that now decides. The mudguard,
    which does follow it, is still folded on the very same lot.
    """
    down_payload, down_id, upstream = _frame_rim_mudguard_setup(erp_client)
    _fitting_lot(erp_client, down_id, upstream, "Blue-White", 7, "Blue")
    _fitting_lot(erp_client, down_id, upstream, "Pink-White", 5, "Pink")
    _fitting_lot(erp_client, down_id, upstream, "Red-Black", 4, "Red")

    assert _credited_buckets(erp_client, down_payload["outputItemName"]) == {
        "Blue-White / Black": 7,
        "Pink-White / Black": 5,
        "Red-Black / Black": 4,
    }

    axes = _rpc(erp_client, "getProcessColorAxes", [down_id]).get_json()["data"]
    assert axes["independentAxisKeys"] == [_axis_key(upstream["rim"])]


def test_single_colour_lot_with_nothing_else_to_go_by_keeps_the_name_rule(
    erp_client,
):
    """The history decides only once it shows the rim apart from the frame
    colour. A process whose only lot is Red-Black on Black has nothing to
    tell a rim from a matching mudguard by, so the name rule stands -- the
    same reading the Production form's preview gives (no
    independentAxisKeys yet).
    """
    down_payload, down_id, upstream = _frame_rim_mudguard_setup(erp_client)
    _fitting_lot(erp_client, down_id, upstream, "Red-Black", 4, "Red")

    assert _credited_buckets(erp_client, down_payload["outputItemName"]) == {
        "Red-Black": 4
    }
    axes = _rpc(erp_client, "getProcessColorAxes", [down_id]).get_json()["data"]
    assert axes["independentAxisKeys"] == []


def test_independent_axes_by_process_counts_every_lot_and_keeps_ties():
    """No database: the vote itself. Every lot votes, a single-colour one
    included; an axis is listed only when it misses more often than it
    names the counting colour; entries with no axisKey keep no history."""
    from app.erp.services.warehouse_service import independent_axes_by_process

    def lot(pid, primaries, others):
        return {
            "process_id": pid,
            "color_breakdown": [
                {"color": c, "qty": 1, "countsTowardTotal": True} for c in primaries
            ]
            + [
                {"color": c, "qty": 1, "countsTowardTotal": False, "axisKey": k}
                for k, c in others
            ],
        }

    rows = [
        # Rim: missed twice, named once -> independent.
        lot("PRC-A", ["Blue-White"], [("pool:rim", "Black")]),
        lot("PRC-A", ["Pink-White"], [("pool:rim", "Black")]),
        lot("PRC-A", ["Red-Black"], [("pool:rim", "Black")]),
        # Mudguard: named in every lot, the multi-colour one included.
        lot(
            "PRC-A",
            ["Blue-White", "Red-Black"],
            [("pool:mg", "Blue"), ("pool:mg", "Red")],
        ),
        lot("PRC-A", ["Pink-White"], [("pool:mg", "Pink")]),
        # A tie keeps the name rule.
        lot("PRC-B", ["Blue-White"], [("pool:rim", "Black")]),
        lot("PRC-B", ["Red-Black"], [("pool:rim", "Black")]),
        # Legacy entries carry no axis to keep a history for.
        lot("PRC-C", ["Blue-White"], [("", "Black")]),
        lot("PRC-C", ["Pink-White"], [("", "Black")]),
    ]
    assert independent_axes_by_process(rows) == {"prc-a": {"pool:rim"}}


def test_pool_consumption_resolves_token_against_hyphenated_bucket(erp_client):
    """A recipe Color Sub-Group naming part of a hyphenated colour must debit
    the real bucket, not open a phantom one.

    _resolve_composite_color_token only ever matched a WHOLE delimiter
    segment of a COMPOSITE bucket. A non-composite bucket like "Pink-White"
    carries no delimiter at all and was skipped outright, so a recipe scoped
    to "Pink" opened a debit-only bucket that no credit ever balanced --
    which is where live data grew rows such as ("Fitted Frame 16 inch Scooby
    S/Rim", "Pink", consumed 20, produced 0). The fallback now uses the same
    hyphen/slash-segment heuristic Pass 1 folds mirror axes with, so the
    credit and debit sides agree on when two names describe one colour.
    """
    upstream_payload, upstream_id = _save_process(erp_client)
    for color in ("Pink-White", "Blue-White"):
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": upstream_id, "qty": 50, "color": color}],
            mutation=True,
        )

    # Downstream carries its own tag axis (Pink/Blue) AND consumes the
    # upstream pool item scoped to the bare token "Pink" -- a hyphen segment
    # of the real "Pink-White" bucket.
    down_payload, down_id = _save_process(
        erp_client,
        primaryColorAxis="Seat Color",
        components=[
            {
                "itemName": upstream_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "Pink",
            },
            {
                "itemName": "SeatPink",
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "Pink",
                "colorAxis": "Seat Color",
            },
            {
                "itemName": "SeatBlue",
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "Blue",
                "colorAxis": "Seat Color",
            },
        ],
    )
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "primaryColorAxis": "Seat Color",
                "colorBreakdown": [
                    {
                        "color": "Pink",
                        "qty": 5,
                        "countsTowardTotal": True,
                        "axisKey": "tag:seat color",
                    }
                ],
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 5,
                        "sourceType": "POOL",
                        "colorGroup": "Pink",
                    }
                ],
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True, resp.get_json()["message"]

    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    mine = [
        b for b in pool if b["outputItemName"] == upstream_payload["outputItemName"]
    ]
    pink = next(b for b in mine if b["color"] == "Pink-White")
    assert pink["consumedQty"] == 5, "the real bucket should carry the debit"
    assert pink["availableQty"] == 45
    assert not any(b["color"] == "Pink" for b in mine), (
        "phantom bare-token bucket was opened"
    )


def test_consumption_only_bucket_is_attributed_to_its_producing_process(erp_client):
    """A bucket that only consumption ever opens must still name the process
    that produces the item.

    Pass 2 used to pass "" as the process id, and the Warehouse Pool table
    joins pool rows to processes by exact processId
    (stock.js#computeLeafRowsForProcess), so such a row matched no process
    and was never rendered -- real consumption hidden rather than shown as
    the negative balance it is. Live data held 31 of these, netting -557.
    """
    upstream_payload, upstream_id = _save_process(erp_client)
    _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": upstream_id, "qty": 10, "color": "Black"}],
        mutation=True,
    )

    # "Grey" matches no bucket on the upstream item, so Pass 2 has to open
    # one by itself -- the unresolvable case that used to go in blank.
    down_payload, down_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": upstream_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "Grey",
            }
        ],
    )
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "colorBreakdown": [
                    {"color": "Grey", "qty": 4, "countsTowardTotal": True}
                ],
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 4,
                        "sourceType": "POOL",
                        "colorGroup": "Grey",
                    }
                ],
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True, resp.get_json()["message"]

    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    grey = next(
        b
        for b in pool
        if b["outputItemName"] == upstream_payload["outputItemName"]
        and b["color"] == "Grey"
    )
    assert grey["consumedQty"] == 4
    assert grey["availableQty"] == -4
    assert grey["processId"] == upstream_id, (
        "debit-only bucket must name its producing process"
    )


def test_component_scoped_to_hyphen_segment_of_lot_colour_is_kept(erp_client):
    """A recipe row whose Color Sub-Group is a hyphen segment of the lot's
    own colour must survive save_production's colour filter.

    That filter split the lot's colours only on COLOR_COMBO_DELIMITER, so it
    recognised an axis value inside a composite ("Black" in "Pink-White /
    Black") but not a segment of a single hyphenated one: a component scoped
    to "Pink" on a lot logged as "Pink-White" was dropped, the consumption
    was never written, and Warehouse Pool Pass 2 never debited for it. When
    it was the lot's only component the save failed with "At least one
    component consumed is required for this lot" -- naming the wrong cause
    entirely.
    """
    upstream_payload, upstream_id = _save_process(erp_client)
    for color in ("Pink-White", "Blue-White"):
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": upstream_id, "qty": 50, "color": color}],
            mutation=True,
        )

    _down_payload, down_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": upstream_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "Pink",
            }
        ],
    )

    # The lot's only component is the "Pink"-scoped one, and the lot's colour
    # is "Pink-White" -- pre-fix this raised the misleading "at least one
    # component" error instead of saving.
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "colorBreakdown": [
                    {
                        "color": "Pink-White",
                        "qty": 6,
                        "countsTowardTotal": True,
                        "axisKey": _axis_key(upstream_payload["outputItemName"]),
                    }
                ],
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 6,
                        "sourceType": "POOL",
                        "colorGroup": "Pink",
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    # The component was kept...
    consumed = body["data"]["row"]["componentsConsumed"]
    assert [c["itemName"] for c in consumed] == [upstream_payload["outputItemName"]]
    assert consumed[0]["qty"] == 6

    # ...and Pass 2 debited the real upstream bucket for it.
    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    pink = next(
        b
        for b in pool
        if b["outputItemName"] == upstream_payload["outputItemName"]
        and b["color"] == "Pink-White"
    )
    assert pink["consumedQty"] == 6
    assert pink["availableQty"] == 44


def test_component_scoped_to_a_colour_the_lot_did_not_make_is_still_dropped(erp_client):
    """The widened match must not turn the colour filter into a no-op: a
    component scoped to a sub-group that shares no segment with any colour
    this lot produced is still excluded, exactly as before.
    """
    upstream_payload, upstream_id = _save_process(erp_client)
    for color in ("Pink-White", "Blue-White"):
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": upstream_id, "qty": 50, "color": color}],
            mutation=True,
        )

    _down_payload, down_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": upstream_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "Pink",
            },
            {
                "itemName": "RawMat",
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            },
        ],
    )
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "colorBreakdown": [
                    {
                        "color": "Pink-White",
                        "qty": 6,
                        "countsTowardTotal": True,
                        "axisKey": _axis_key(upstream_payload["outputItemName"]),
                    }
                ],
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 6,
                        "sourceType": "POOL",
                        "colorGroup": "Pink",
                    },
                    # "Blue" shares no segment with "Pink-White" -- must be dropped.
                    {
                        "itemName": "WrongColourPart",
                        "qty": 3,
                        "sourceType": "ITEM",
                        "colorGroup": "Blue",
                    },
                    {
                        "itemName": "RawMat",
                        "qty": 1,
                        "sourceType": "ITEM",
                        "colorGroup": "COMMON",
                    },
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    names = sorted(c["itemName"] for c in body["data"]["row"]["componentsConsumed"])
    assert names == sorted([upstream_payload["outputItemName"], "RawMat"]), (
        "a component scoped to an unproduced colour leaked through the filter"
    )


def _common_consumer(erp_client, upstream_payload, lot_colour, consume_qty):
    """Downstream process consuming the upstream pool item as COMMON, and one
    Completed lot against it. Returns the upstream item's bucket map."""
    _down_payload, down_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": upstream_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
        ],
    )
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "colorBreakdown": [
                    {
                        "color": lot_colour,
                        "qty": 1,
                        "countsTowardTotal": True,
                        "axisKey": _axis_key(upstream_payload["outputItemName"]),
                    }
                ],
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": consume_qty,
                        "sourceType": "POOL",
                        "colorGroup": "COMMON",
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    return {
        b["color"]: b
        for b in pool
        if b["outputItemName"] == upstream_payload["outputItemName"]
    }


def test_common_consumption_drains_coloured_buckets_when_there_is_no_blank_credit(
    erp_client,
):
    """A COMMON component against a colour-tracked upstream item must drain
    the real coloured buckets, not sink a blank-colour bucket that can never
    hold stock.

    "COMMON" means "consumes the item whatever colour it is", and it used to
    debit only the blank-colour bucket. But where the upstream item is
    colour-tracked, EVERY credit lands in a NAMED bucket and the blank one is
    never credited at all -- so the debit sank a bucket with nothing in it
    while the real coloured stock never drained. Live data showed this as
    ("Fitted Rim 20 inch Mega Hub Black", blank, -111) sitting alongside
    ("...", "Black", 105 available): two wrong numbers describing one real
    situation.

    Pass 3 already settles the identical shape for Dispatch, which likewise
    carries no colour of its own. This mirrors it.
    """
    upstream_payload, upstream_id = _save_process(erp_client)
    for color in ("Black", "Blue"):
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": upstream_id, "qty": 50, "color": color}],
            mutation=True,
        )

    buckets = _common_consumer(erp_client, upstream_payload, "Black", 60)

    # 60 consumed against 50 Black + 50 Blue: drained in canonical colour
    # order, so Black empties and Blue gives up the remaining 10.
    assert buckets["Black"]["availableQty"] == 0
    assert buckets["Blue"]["availableQty"] == 40
    # No blank-colour sink was opened at all.
    assert "" not in buckets or buckets[""]["availableQty"] == 0
    assert sum(b["consumedQty"] for b in buckets.values()) == 60


def test_common_consumption_beyond_all_colour_stock_stays_visible_as_negative(
    erp_client,
):
    """A genuine over-consumption must still surface as a negative rather
    than being silently absorbed -- the drain reassigns where a debit lands,
    it never discards one. The shortfall lands on the blank bucket so the
    total debited still equals the total consumed.
    """
    upstream_payload, upstream_id = _save_process(erp_client)
    for color in ("Black", "Blue"):
        _rpc(
            erp_client,
            "saveWarehousePoolOpening",
            [{"processId": upstream_id, "qty": 50, "color": color}],
            mutation=True,
        )

    buckets = _common_consumer(erp_client, upstream_payload, "Black", 120)

    assert buckets["Black"]["availableQty"] == 0
    assert buckets["Blue"]["availableQty"] == 0
    assert buckets[""]["availableQty"] == -20, "true shortfall must remain visible"
    assert sum(b["consumedQty"] for b in buckets.values()) == 120


def test_common_consumption_still_takes_a_real_blank_bucket_first(erp_client):
    """Where the upstream item genuinely has colourless stock, nothing
    changes: the blank bucket is consumed first and the coloured buckets are
    left alone. The drain is a fallback for the shortfall, not a new default.
    """
    upstream_payload, upstream_id = _save_process(erp_client)
    # Colourless opening balance -- allowed because this process has no known
    # colours yet, so the blank bucket carries real stock.
    _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": upstream_id, "qty": 30}],
        mutation=True,
    )

    _down_payload, down_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": upstream_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
        ],
    )
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "status": "Completed",
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 12,
                        "sourceType": "POOL",
                        "colorGroup": "COMMON",
                    }
                ],
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True, resp.get_json()["message"]

    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    blank = next(
        b
        for b in pool
        if b["outputItemName"] == upstream_payload["outputItemName"] and not b["color"]
    )
    assert blank["consumedQty"] == 12
    assert blank["availableQty"] == 18


# ── The warning a deleted lot gives ───────────────────────────────────────
# A fitted frame is in the pool as "Blue-White / Black". The warning looked
# for the lot's plain colours: it reported rows that do not exist and never
# the one the next stage had used.


def _two_fitting_lots(erp_client):
    """Lots of 7 Blue-White and 5 Pink-White, all on Black rims.
    Returns (fitted frame's item name, [rowIdx of each lot])."""
    down_payload, down_id, upstream = _frame_rim_mudguard_setup(erp_client)
    lots = [
        _fitting_lot(erp_client, down_id, upstream, "Blue-White", 7, "Blue"),
        _fitting_lot(erp_client, down_id, upstream, "Pink-White", 5, "Pink"),
    ]
    fitted = down_payload["outputItemName"]
    assert set(_credited_buckets(erp_client, fitted)) == {
        "Blue-White / Black",
        "Pink-White / Black",
    }
    return fitted, [lot["data"]["row"]["rowIdx"] for lot in lots]


def _pack(erp_client, fitted, color, qty):
    """A lot of the next stage, using `qty` fitted frames of one colour."""
    _payload, pack_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": fitted,
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
        ],
    )
    lot = {
        "processId": pack_id,
        "assignedTo": "Worker A",
        "status": "Completed",
        "colorBreakdown": [{"color": color, "qty": qty}],
        "componentsConsumed": [
            {
                "itemName": fitted,
                "qty": qty,
                "sourceType": "POOL",
                "colorGroup": color,
            }
        ],
    }
    body = _rpc(erp_client, "saveProduction", [lot], mutation=True).get_json()
    assert body["success"] is True, body["message"]


def test_deleting_a_lot_the_next_stage_used_names_the_row_left_short(erp_client):
    fitted, [blue, _pink] = _two_fitting_lots(erp_client)
    _pack(erp_client, fitted, "Blue-White / Black", 7)

    body = _rpc(erp_client, "deleteProduction", [blue], mutation=True).get_json()

    assert body["success"] is True
    assert f'negative for "{fitted}" (Blue-White / Black): -7.00 ' in body["message"]


def test_deleting_a_lot_nothing_has_used_gives_no_warning(erp_client):
    """Rows of other items already below zero are not this lot's doing."""
    other_payload, _other_id = _save_process(erp_client)
    _pack(erp_client, other_payload["outputItemName"], "Blue-White / Black", 3)
    _fitted, [blue, _pink] = _two_fitting_lots(erp_client)

    body = _rpc(erp_client, "deleteProduction", [blue], mutation=True).get_json()

    assert body["success"] is True
    assert "Warning" not in body["message"]


def test_deleting_several_lots_warns_once_for_all_of_them(erp_client):
    fitted, rows = _two_fitting_lots(erp_client)
    _pack(erp_client, fitted, "Blue-White / Black", 7)
    _pack(erp_client, fitted, "Pink-White / Black", 2)

    body = _rpc(erp_client, "deleteProductionBulk", [rows], mutation=True).get_json()

    assert body["success"] is True
    assert body["message"].count("Warning") == 1
    assert (
        f'negative for "{fitted}" (Blue-White / Black): -7.00, '
        f'"{fitted}" (Pink-White / Black): -2.00 '
    ) in body["message"]


# ── Kits never name a combination ─────────────────────────────────────────


def _packing_setup(erp_client):
    """A process packing painted frames on fitted rims, with a kit bag and a
    small kit in the carton. Returns (item it makes, process id,
    {"frame"|"rim"|"kits": axis key})."""
    names = {}
    for part, colors in (("frame", ("Black", "Blue")), ("rim", ("BCP", "Grey"))):
        payload, pid = _save_process(erp_client)
        for color in colors:
            _rpc(
                erp_client,
                "saveWarehousePoolOpening",
                [{"processId": pid, "qty": 50, "color": color}],
                mutation=True,
            )
        names[part] = payload["outputItemName"]
    down_payload, down_id = _save_process(
        erp_client,
        primaryColorAxis=names["frame"],
        components=[
            *(
                {
                    "itemName": name,
                    "qtyPerUnit": 1,
                    "sourceType": "POOL",
                    "colorGroup": "COMMON",
                }
                for name in names.values()
            ),
            *(
                {
                    "itemName": f"{kit} box",
                    "qtyPerUnit": 1,
                    "sourceType": "ITEM",
                    "colorGroup": kit,
                    "colorAxis": "Kits",
                }
                for kit in ('Kit Bag 24"', 'Small Kit 24"')
            ),
        ],
    )
    keys = {part: _axis_key(name) for part, name in names.items()}
    return down_payload["outputItemName"], down_id, {**keys, "kits": "tag:kits"}


def _noted(color, qty, axis_key):
    return {
        "color": color,
        "qty": qty,
        "countsTowardTotal": False,
        "axisKey": axis_key,
    }


def test_a_kit_ticked_alone_does_not_name_the_cycles_row(erp_client):
    """A packed cycle is "Blue / BCP": frame and rim. With one kit ticked, the
    kit's name was joined on and those cycles sat in a row of their own."""
    made, process_id, axis = _packing_setup(erp_client)
    _save_lot(
        erp_client,
        process_id,
        axis["frame"].removeprefix("pool:"),
        [
            {
                "color": "Blue",
                "qty": 10,
                "countsTowardTotal": True,
                "axisKey": axis["frame"],
            },
            _noted("BCP", 10, axis["rim"]),
            _noted('Kit Bag 24"', 10, axis["kits"]),
        ],
    )

    assert _credited_buckets(erp_client, made) == {"Blue / BCP": 10, 'Kit Bag 24"': 10}


def test_kits_stay_out_of_the_names_of_a_divided_lot(erp_client):
    made, process_id, axis = _packing_setup(erp_client)
    _save_lot(
        erp_client,
        process_id,
        axis["frame"].removeprefix("pool:"),
        [
            {
                "color": "Blue",
                "qty": 10,
                "countsTowardTotal": True,
                "axisKey": axis["frame"],
                "splits": [
                    {"qty": 6, "axes": {axis["rim"]: "BCP"}},
                    {"qty": 4, "axes": {axis["rim"]: "Grey"}},
                ],
            },
            _noted("BCP", 6, axis["rim"]),
            _noted("Grey", 4, axis["rim"]),
            _noted('Kit Bag 24"', 10, axis["kits"]),
            _noted('Small Kit 24"', 10, axis["kits"]),
        ],
    )

    assert _credited_buckets(erp_client, made) == {
        "Blue / BCP": 6,
        "Blue / Grey": 4,
        'Kit Bag 24"': 10,
        'Small Kit 24"': 10,
    }
    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    counted = sum(
        b["producedQty"]
        for b in pool
        if b["outputItemName"] == made and b["countsTowardTotal"]
    )
    assert counted == 10


def test_the_form_is_told_which_mudguard_a_frame_normally_takes(erp_client):
    """Blue-White names a Blue mudguard and a White one. The form is told the
    one this process's lots keep, by majority, so it ticks that one alone; a
    frame only one mudguard names, and one with no history, are left out.
    """
    _payload, down_id, upstream = _frame_rim_mudguard_setup(erp_client)
    mudguard_id = next(
        p["processId"]
        for p in _rpc(erp_client, "getProcessData", []).get_json()["data"]
        if p["outputItemName"] == upstream["mudguard"]
    )
    _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": mudguard_id, "qty": 50, "color": "White"}],
        mutation=True,
    )
    for mudguard in ("White", "Blue", "White"):
        _fitting_lot(erp_client, down_id, upstream, "Blue-White", 2, mudguard)

    axes = _rpc(erp_client, "getProcessColorAxes", [down_id]).get_json()["data"]
    assert axes["usualPartners"][_axis_key(upstream["mudguard"])]["blue-white"] == (
        "White"
    )
    assert "red-black" not in axes["usualPartners"][_axis_key(upstream["mudguard"])]


def _partner_axes(mudguards=("Purple", "Wine")):
    frame = {"key": "pool:frame", "colors": ["Purple-Wine"]}
    mudguard = {"key": "pool:Mudguard 16", "colors": list(mudguards)}
    return frame, [frame, mudguard]


def _partner_lot(mudguard, frame="Purple-Wine", key="pool:mudguard 16"):
    return [
        {"color": frame, "qty": 5, "countsTowardTotal": True},
        *(
            {"color": m, "qty": 5, "countsTowardTotal": False, "axisKey": key}
            for m in mudguard
        ),
    ]


def test_usual_partner_is_the_majority_of_the_last_twenty_lots(monkeypatch):
    """No database. A few recent slips do not turn it, lots that kept both
    say nothing, and only the newest twenty that kept one are asked."""
    from app.erp.services import process_service

    monkeypatch.setattr(
        process_service, "_get_lots_with_colors", lambda *_a: pytest.fail("not needed")
    )
    frame, axes = _partner_axes()
    lots = (
        [_partner_lot(["Purple"])] * 4
        + [_partner_lot(["Purple", "Wine"])] * 30
        + [_partner_lot(["Wine"])] * 16
        + [_partner_lot(["Purple"])] * 50
    )
    assert process_service.usual_partners(None, axes, frame, lots) == {
        "pool:mudguard 16": {"purple-wine": "Wine"}
    }


def test_usual_partner_looks_at_the_same_part_elsewhere(monkeypatch):
    """A process that never made the frame goes by other processes' lots of
    the same part, whatever its size -- not by their rims."""
    from app.erp.services import process_service

    elsewhere = [
        _partner_lot(["Wine"], "Purple-Wine / BCP", "pool:20 inch mudguard"),
        _partner_lot(["Purple"], key="pool:fitted rim 20"),
        _partner_lot(["Purple"], key="pool:fitted rim 20"),
    ]
    monkeypatch.setattr(process_service, "_get_lots_with_colors", lambda *_a: elsewhere)
    frame, axes = _partner_axes()
    assert process_service.usual_partners(None, axes, frame, []) == {
        "pool:mudguard 16": {"purple-wine": "Wine"}
    }
    monkeypatch.setattr(process_service, "_get_lots_with_colors", lambda *_a: [])
    assert process_service.usual_partners(None, axes, frame, []) == {}


def test_usual_partner_asks_no_other_process_about_a_colour_of_the_same_name(
    monkeypatch,
):
    """A Purple-Wine mudguard speaks for itself on a process without history.
    Its own lots still come first: Metallic Purple frames take a Purple
    mudguard whatever else the pool lists."""
    from app.erp.services import process_service

    monkeypatch.setattr(
        process_service,
        "_get_lots_with_colors",
        lambda _cur, colors: pytest.fail("not needed") if colors else [],
    )
    frame, axes = _partner_axes(("Purple", "Purple-Wine", "Wine"))
    assert process_service.usual_partners(None, axes, frame, []) == {}
    assert process_service.usual_partners(
        None, axes, frame, [_partner_lot(["Purple"])]
    ) == {"pool:mudguard 16": {"purple-wine": "Purple"}}
