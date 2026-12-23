"""A lot that names only the first part of a colour -- "Blue-White" for frames
filed under "Blue-White / Black".

Reported 2026-12-23: LOT-PKG006-0010 packed 40 "Fitted Frame 16 inch Rider
S/Rim" and was missing from the ledger of every "... / Black" row, which still
showed the 40 frames in stock. The lot had been entered under the four bare
colours. Two July lots recorded no rim and filed their frames under those
names, so the checklist offers them for good; the rows had been empty for
weeks, and the pool took the 40 out of them anyway, to about -9 each.

The other half of these tests is what must NOT move. A draw charged to a row
the lot never named is the complaint of 2026-10-06 all over again (see
test_warehouse.py), so anything less than certain stays where the lot put it.
"""

from __future__ import annotations

from datetime import date, timedelta

import pytest

import database
from app.erp.services import warehouse_service

from .test_warehouse import (
    _available_by_color,
    _count_colour,
    _finished_available,
    _open_colour,
    _rpc,
    _save_process,
    _save_sub_group_lot,
    _set_status,
    _uc,
)
from .test_warehouse_composite import (
    _axis_key,
    _fitting_lot,
    _frame_rim_mudguard_setup,
    _save_lot,
)
from .test_warehouse_ledger import _ledger
from .test_wastage_pool import _log, _pool_line

BARE = "Blue-White"
BLACK_RIM = "Blue-White / Black"
BCP_RIM = "Blue-White / BCP"


def _packing(client, frame, recipe_color="COMMON"):
    """A process that packs `frame`."""
    _, pack_id = _save_process(
        client,
        components=[
            {
                "itemName": frame,
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": recipe_color,
            }
        ],
    )
    return pack_id


def _frames_and_packing(client, recipe_color="COMMON"):
    """(frame item, its process, the process that packs it)."""
    frame_payload, frame_id = _save_process(client)
    frame = frame_payload["outputItemName"]
    return frame, frame_id, _packing(client, frame, recipe_color)


def _pack(
    client,
    pack_id,
    frame,
    qty,
    color=BARE,
    drawn_as=None,
    when=None,
    status="Completed",
    remarks="",
    edits=None,
):
    """A packing lot of `qty` cycles in `color`, its frames drawn under that
    name -- or under `drawn_as`, where the recipe has a name of its own.
    `edits` is the row of the lot to change instead of adding one."""
    form = {
        "processId": pack_id,
        "assignedTo": "Worker A",
        "status": status,
        "remarks": remarks,
        "qty": qty,
        "colorBreakdown": [{"color": color, "qty": qty, "countsTowardTotal": True}],
        "componentsConsumed": [
            {
                "itemName": frame,
                "qty": qty,
                "sourceType": "POOL",
                "colorGroup": drawn_as or color,
            }
        ],
    }
    if when is not None:
        form["date"] = when.isoformat()
    if edits is not None:
        form["rowIdx"] = edits["rowIdx"]
    body = _rpc(client, "saveProduction", [form], mutation=True).get_json()
    assert body["success"] is True, body["message"]
    return body


def _draws(client, frame, color) -> list:
    """(lot, quantity) for each lot that took frames out of one colour row."""
    return [
        (line["ref"], line["outQty"])
        for line in _ledger(client, frame, color)
        if line["type"] == "Production Consumption"
    ]


# --- The frames are where the longer name says ------------------------------


def test_a_lot_naming_a_used_up_colour_is_in_the_ledger_of_the_frames_it_packed(
    erp_client,
):
    """The report, from its fitting lots on: the first recorded no rim and
    filed 5 frames under the bare colour, 4 of them packed since; the next
    recorded a Black rim. Then 10 are packed under the bare colour."""
    fitted, fit_id, upstream = _frame_rim_mudguard_setup(erp_client)
    frame = fitted["outputItemName"]
    pack_id = _packing(erp_client, frame)
    no_rim = {
        "color": BARE,
        "qty": 5,
        "countsTowardTotal": True,
        "axisKey": _axis_key(upstream["frame"]),
    }
    _save_lot(erp_client, fit_id, upstream["frame"], [no_rim])
    _pack(erp_client, pack_id, frame, 4)
    _fitting_lot(erp_client, fit_id, upstream, BARE, 10, "Blue")
    assert _available_by_color(erp_client, frame) == {BARE: 1, BLACK_RIM: 10}

    body = _pack(erp_client, pack_id, frame, 10, remarks="For Sunday")

    lot = body["data"]["lotNumber"]
    assert _available_by_color(erp_client, frame) == {BARE: 1, BLACK_RIM: 0}
    assert _draws(erp_client, frame, BLACK_RIM) == [(lot, 10)]
    assert lot not in [ref for ref, _qty in _draws(erp_client, frame, BARE)]
    # Nothing went short, so the save has nothing to warn about -- and the
    # ledger says why a lot that reads "Blue-White" is on this row.
    assert "Warning" not in body["message"]
    line = _ledger(erp_client, frame, BLACK_RIM)[0]
    assert line["balance"] == 0
    assert line["remarks"].startswith("For Sunday -- ")
    assert f'"{BARE}"' in line["remarks"]


def test_clearing_the_used_up_row_by_hand_leaves_the_lot_where_it_belongs(erp_client):
    """What was done about the report before it was made: the bare rows were
    counted at 0. Which row the lot used is judged by what they held when it
    was packed, so the count must not send it back to them -- or, by freezing
    it there, lose it."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 10)
    lot = _pack(erp_client, pack_id, frame, 10)["data"]["lotNumber"]

    _count_colour(erp_client, frame, frame_id, BARE, 0)

    assert _available_by_color(erp_client, frame) == {BARE: 0, BLACK_RIM: 0}
    assert _draws(erp_client, frame, BLACK_RIM) == [(lot, 10)]

    # Counting the row it did use changes nothing either: the lot is history
    # behind that count, on the same row.
    _count_colour(erp_client, frame, frame_id, BLACK_RIM, 3)
    assert _available_by_color(erp_client, frame) == {BARE: 0, BLACK_RIM: 3}
    assert _draws(erp_client, frame, BLACK_RIM) == [(lot, 10)]


def test_packing_completed_before_its_fitting_lot_settles_once_that_is(erp_client):
    """The clicks come in either order. Until the frames are on the books the
    lot stays on the row it named; once they are, it moves by itself."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    body = _pack(erp_client, pack_id, frame, 10)
    assert "Warning" in body["message"]
    assert _available_by_color(erp_client, frame) == {BARE: -9}

    _open_colour(erp_client, frame_id, BLACK_RIM, 10)

    assert _available_by_color(erp_client, frame) == {BARE: 1, BLACK_RIM: 0}


def test_a_lot_finished_after_its_date_can_use_frames_made_in_between(erp_client):
    """Lots are entered ahead and marked Completed when the work is done, so a
    lot dated Tuesday can hold frames made on Wednesday."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    row = _pack(erp_client, pack_id, frame, 10, status="Pending")["data"]["row"]
    # Dated, and entered, two days ago; finished now.
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.production SET production_date = production_date - 2, "
            "created_at = created_at - interval '2 days' WHERE id = %s",
            (row["rowIdx"],),
        )
    _open_colour(erp_client, frame_id, BLACK_RIM, 10, date.today() - timedelta(days=1))

    _set_status(erp_client, row, "Completed")

    assert _available_by_color(erp_client, frame) == {BARE: 1, BLACK_RIM: 0}


def test_a_second_rim_with_nothing_left_does_not_stand_in_the_way(erp_client):
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BCP_RIM, 5)
    _pack(erp_client, pack_id, frame, 5, color=BCP_RIM)
    _open_colour(erp_client, frame_id, BLACK_RIM, 10)

    _pack(erp_client, pack_id, frame, 10)

    assert _available_by_color(erp_client, frame) == {
        BARE: 1,
        BCP_RIM: 0,
        BLACK_RIM: 0,
    }


def test_no_bare_row_is_opened_when_one_rim_is_in_stock(erp_client):
    """A recipe can name the frame colour alone, though no frame was ever filed
    under it. With two rims known that matches neither row outright, so it
    opened one of its own, at -10 -- which the next lot was then offered as a
    colour."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client, recipe_color=BARE)
    _open_colour(erp_client, frame_id, BCP_RIM, 5)
    _pack(erp_client, pack_id, frame, 5, color=BCP_RIM)
    _open_colour(erp_client, frame_id, BLACK_RIM, 10)

    _pack(erp_client, pack_id, frame, 10, color=BLACK_RIM, drawn_as=BARE)

    assert _available_by_color(erp_client, frame) == {BCP_RIM: 0, BLACK_RIM: 0}


def test_a_count_before_the_lot_is_where_both_rows_start_from(erp_client):
    """By their entries the bare row could cover the lot and the other could
    not. Both have been counted since, and the counts say the opposite."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    last_week = date.today() - timedelta(days=7)
    _open_colour(erp_client, frame_id, BARE, 12, last_week)
    _open_colour(erp_client, frame_id, BLACK_RIM, 3, last_week)
    _count_colour(erp_client, frame, frame_id, BARE, 1)
    _count_colour(erp_client, frame, frame_id, BLACK_RIM, 10)

    _pack(erp_client, pack_id, frame, 10)

    assert _available_by_color(erp_client, frame) == {BARE: 1, BLACK_RIM: 0}


def test_frames_written_off_are_not_there_to_pack(erp_client):
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 12)
    _open_colour(erp_client, frame_id, BLACK_RIM, 10)
    body = _log(erp_client, [_pool_line(frame, 12, BARE)])
    assert body["success"] is True, body["message"]

    _pack(erp_client, pack_id, frame, 10)

    assert _available_by_color(erp_client, frame) == {BARE: 0, BLACK_RIM: 0}


def test_each_receipt_of_a_lot_received_in_parts_follows_the_frames(erp_client):
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 10)
    row = _pack(erp_client, pack_id, frame, 10, status="Pending")["data"]["row"]

    body = _rpc(
        erp_client,
        "saveProductionReceipt",
        [
            {
                "rowIdx": row["rowIdx"],
                "lines": [{"color": BARE, "size": "", "qty": 4}],
                "remarks": "",
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    assert "Warning" not in body["message"]
    assert _available_by_color(erp_client, frame) == {BARE: 1, BLACK_RIM: 6}

    _set_status(erp_client, row, "Completed")

    assert _available_by_color(erp_client, frame) == {BARE: 1, BLACK_RIM: 0}
    lot = row["lotNumber"]
    assert sorted(_draws(erp_client, frame, BLACK_RIM)) == [(lot, 4), (lot, 6)]


@pytest.mark.parametrize(
    "color, qty, after",
    [
        # The ledger says which row the lot came out of, so somebody will open
        # the lot and pick that colour.
        (BLACK_RIM, 10, {BARE: 1, BLACK_RIM: 2}),
        (BARE, 12, {BARE: 1, BLACK_RIM: 0}),
    ],
)
def test_editing_the_lot_later_counts_the_frames_it_already_has(
    erp_client, color, qty, after
):
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 12)
    row = _pack(erp_client, pack_id, frame, 10)["data"]["row"]

    body = _pack(erp_client, pack_id, frame, qty, color=color, edits=row)

    # 2 are left under that name, and the lot holds the other 10.
    assert "Warning" not in body["message"]
    assert _available_by_color(erp_client, frame) == after


@pytest.mark.parametrize(
    "color, after",
    [(BLACK_RIM, {BARE: 1, BLACK_RIM: -1}), (BARE, {BARE: -12, BLACK_RIM: 12})],
)
def test_editing_the_lot_beyond_what_there_was_still_warns(erp_client, color, after):
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 12)
    row = _pack(erp_client, pack_id, frame, 10)["data"]["row"]

    body = _pack(erp_client, pack_id, frame, 13, color=color, edits=row)

    assert "Warning: Only " in body["message"]
    assert _available_by_color(erp_client, frame) == after


def test_a_lot_is_in_one_ledger_whatever_was_counted_since(erp_client):
    """The rim row here is only ever listed beside another colour, which is not
    stock until somebody counts it. Its count has to say so for the history
    behind the bare row's count as well, or the lot is in both ledgers."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    bare = _uc(BARE)
    rims = [f"{bare} / Black", f"{bare} / BCP"]
    _save_sub_group_lot(
        erp_client,
        frame_id,
        [
            {
                "color": color,
                "qty": 10,
                "countsTowardTotal": color not in rims,
                "axisKey": "other" if color in rims else "own:frame",
                "isCustom": True,
            }
            for color in (_uc("Green"), *rims)
        ],
    )
    _count_colour(erp_client, frame, frame_id, rims[0], 12)
    _open_colour(erp_client, frame_id, bare, 1)

    lot = _pack(erp_client, pack_id, frame, 10, color=bare)["data"]["lotNumber"]
    _count_colour(erp_client, frame, frame_id, bare, 0)

    assert _draws(erp_client, frame, rims[0]) == [(lot, 10)]
    assert _draws(erp_client, frame, bare) == []


# --- Anything less than certain stays on the row the lot named ---------------


def test_the_row_a_lot_named_pays_whenever_it_can(erp_client):
    """Both names can be real stock at once: 20 inch Jungle King frames are
    made with and without a rim colour."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 12)
    _open_colour(erp_client, frame_id, BLACK_RIM, 30)

    _pack(erp_client, pack_id, frame, 10)

    assert _available_by_color(erp_client, frame) == {BARE: 2, BLACK_RIM: 30}


def test_counting_the_row_that_paid_never_passes_the_lot_to_another(erp_client):
    """The fault of 2026-10-06, from this side. The bare row had 12 and gave
    10 of them; it is counted at 0 afterwards. Read off the row as that count
    left it, it would look as if it had never had anything, and the lot would
    be charged to frames it did not use."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    last_week = date.today() - timedelta(days=7)
    _open_colour(erp_client, frame_id, BARE, 12, last_week)
    _open_colour(erp_client, frame_id, BLACK_RIM, 30, last_week)
    _pack(erp_client, pack_id, frame, 10, when=last_week)

    _count_colour(erp_client, frame, frame_id, BARE, 0)

    assert _available_by_color(erp_client, frame) == {BARE: 0, BLACK_RIM: 30}
    assert _draws(erp_client, frame, BLACK_RIM) == []


def test_with_two_rims_in_stock_the_lot_stays_put_and_the_warning_names_both(
    erp_client,
):
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 30)
    _open_colour(erp_client, frame_id, BCP_RIM, 20)

    body = _pack(erp_client, pack_id, frame, 10)

    assert _available_by_color(erp_client, frame) == {
        BARE: -9,
        BLACK_RIM: 30,
        BCP_RIM: 20,
    }
    assert "Warning: Only 1 unit(s)" in body["message"]
    assert f'30 under "{BLACK_RIM}"' in body["message"]
    assert f'20 under "{BCP_RIM}"' in body["message"]


def test_a_row_that_cannot_cover_the_lot_is_not_driven_negative(erp_client):
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 8)

    body = _pack(erp_client, pack_id, frame, 10)

    assert _available_by_color(erp_client, frame) == {BARE: -9, BLACK_RIM: 8}
    assert f'8 under "{BLACK_RIM}"' in body["message"]


def test_what_the_lot_takes_by_name_comes_off_before_the_warning_is_judged(erp_client):
    """One lot naming both rows. The 10 it names outright are not there to
    cover the 10 it named by half, so this one does go short -- and says so,
    in the same figures when it is saved again."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 12)
    form = {
        "processId": pack_id,
        "assignedTo": "Worker A",
        "status": "Completed",
        "qty": 20,
        "colorBreakdown": [
            {"color": c, "qty": 10, "countsTowardTotal": True}
            for c in (BARE, BLACK_RIM)
        ],
        "componentsConsumed": [
            {"itemName": frame, "qty": 10, "sourceType": "POOL", "colorGroup": c}
            for c in (BARE, BLACK_RIM)
        ],
    }

    for _ in ("saved", "saved again"):
        body = _rpc(erp_client, "saveProduction", [form], mutation=True).get_json()
        assert body["success"] is True, body["message"]
        assert _available_by_color(erp_client, frame) == {BARE: -9, BLACK_RIM: 2}
        assert "Warning: Only 1 unit(s)" in body["message"]
        assert f'2 under "{BLACK_RIM}"' in body["message"]
        form["rowIdx"] = body["data"]["row"]["rowIdx"]


def test_the_warning_is_about_the_colour_that_went_short(erp_client):
    """Two colours the rows of the same name can't cover: the rim's row pays
    for one of them, and nothing for the other."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 10)
    _open_colour(erp_client, frame_id, "Pink-White", 3)
    colors = (BARE, "Pink-White")

    body = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": pack_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "qty": 20,
                "colorBreakdown": [
                    {"color": c, "qty": 10, "countsTowardTotal": True} for c in colors
                ],
                "componentsConsumed": [
                    {
                        "itemName": frame,
                        "qty": 10,
                        "sourceType": "POOL",
                        "colorGroup": c,
                    }
                    for c in colors
                ],
            }
        ],
        mutation=True,
    ).get_json()

    assert body["success"] is True, body["message"]
    assert _available_by_color(erp_client, frame) == {
        BARE: 1,
        BLACK_RIM: 0,
        "Pink-White": -7,
    }
    assert "Warning: Only 3 unit(s)" in body["message"]
    assert 'in color "Pink-White"' in body["message"]


def test_an_edit_looks_for_the_shortage_on_the_row_that_paid(erp_client):
    """With no bare row at all the draw goes to the one row that says more,
    short or not. The bare colour itself then reads nothing at all."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client, recipe_color=BARE)
    _open_colour(erp_client, frame_id, BLACK_RIM, 4)
    names = {"color": BLACK_RIM, "drawn_as": BARE}
    row = _pack(erp_client, pack_id, frame, 10, **names)["data"]["row"]

    body = _pack(erp_client, pack_id, frame, 12, edits=row, **names)

    assert "Warning: Only " in body["message"]
    assert _available_by_color(erp_client, frame) == {BLACK_RIM: -8}


def test_a_rim_colour_alone_says_nothing_about_the_frame(erp_client):
    """ "Black" is half of "Blue-White / Black" too, but the other half: a lot
    that says only that has not said which frames it used."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, "Black", 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 10)

    _pack(erp_client, pack_id, frame, 10, color="Black")

    assert _available_by_color(erp_client, frame) == {"Black": -9, BLACK_RIM: 10}


def test_a_row_marked_as_not_stock_never_pays(erp_client):
    """Its units are another row's, counted a second way (migration 043), so
    taking a lot out of it takes nothing off the shelf."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    _open_colour(erp_client, frame_id, BARE, 1)
    _open_colour(erp_client, frame_id, BLACK_RIM, 9)
    _count_colour(erp_client, frame, frame_id, BLACK_RIM, 10)
    body = _rpc(
        erp_client,
        "setWarehousePoolBucketCountsTowardTotal",
        [frame, frame_id, "", BLACK_RIM, False],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]

    body = _pack(erp_client, pack_id, frame, 10)

    assert _available_by_color(erp_client, frame) == {BARE: -9, BLACK_RIM: 10}
    assert "Warning: Only 1 unit(s)" in body["message"]
    assert BLACK_RIM not in body["message"]


def test_units_packed_as_a_product_never_pay(erp_client):
    """A row with a Product ID is finished goods, not parts for another lot."""
    payload, made_id = _save_process(erp_client, isFinalStage=True)
    item = payload["outputItemName"]
    pack_id = _packing(erp_client, item)
    _open_colour(erp_client, made_id, BARE, 1)
    body = _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": made_id, "qty": 10, "color": BLACK_RIM, "productTag": "P-1"}],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]

    _pack(erp_client, pack_id, item, 10)

    assert _finished_available(erp_client, item, "") == {BARE: -9}
    assert _finished_available(erp_client, item, "P-1") == {BLACK_RIM: 10}


def test_units_a_lot_gives_back_go_to_the_row_it_named(erp_client):
    """A lot of minus 5 puts 5 back. That the bare row is still short is no
    reason to put them on another."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    july = date.today() - timedelta(days=77)
    _open_colour(erp_client, frame_id, BARE, 1, july)
    _pack(erp_client, pack_id, frame, 10, when=july)
    _open_colour(erp_client, frame_id, BLACK_RIM, 30)

    _pack(erp_client, pack_id, frame, -5)

    assert _available_by_color(erp_client, frame) == {BARE: -4, BLACK_RIM: 30}


def test_a_colour_first_made_after_the_lot_is_never_charged_with_it(erp_client):
    """A July lot, entered today. The 30 are in stock now but were not then,
    so it goes short, and the save has to say so."""
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    july = date.today() - timedelta(days=77)
    _open_colour(erp_client, frame_id, BARE, 1, july)
    _open_colour(erp_client, frame_id, BLACK_RIM, 30)

    body = _pack(erp_client, pack_id, frame, 10, when=july)

    assert _available_by_color(erp_client, frame) == {BARE: -9, BLACK_RIM: 30}
    assert "Warning: Only 1 unit(s)" in body["message"]


def test_a_row_another_lot_left_short_is_not_this_lots_warning(erp_client):
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    july = date.today() - timedelta(days=77)
    _open_colour(erp_client, frame_id, BARE, 1, july)
    _pack(erp_client, pack_id, frame, 10, when=july)
    _open_colour(erp_client, frame_id, BLACK_RIM, 10)

    row = None
    for _ in ("saved", "saved again"):
        body = _pack(erp_client, pack_id, frame, 10, edits=row)
        assert "Warning" not in body["message"]
        assert _available_by_color(erp_client, frame) == {BARE: -9, BLACK_RIM: 0}
        row = body["data"]["row"]


def test_the_earlier_lot_gets_the_frames_whichever_was_entered_first(erp_client):
    frame, frame_id, pack_id = _frames_and_packing(erp_client)
    yesterday = date.today() - timedelta(days=1)
    _open_colour(erp_client, frame_id, BARE, 1, yesterday)
    _open_colour(erp_client, frame_id, BLACK_RIM, 10, yesterday)

    late = _pack(erp_client, pack_id, frame, 10)["data"]["lotNumber"]
    early = _pack(erp_client, pack_id, frame, 10, when=yesterday)["data"]["lotNumber"]

    assert _available_by_color(erp_client, frame) == {BARE: -9, BLACK_RIM: 0}
    assert _draws(erp_client, frame, BLACK_RIM) == [(early, 10)]
    assert _draws(erp_client, frame, BARE) == [(late, 10)]


# --- The rule on its own ------------------------------------------------------


@pytest.mark.parametrize(
    "named, held, pays",
    [
        # The report, and the same frame spelled in another case.
        (BARE, {BARE: 1, BLACK_RIM: 10}, BLACK_RIM),
        ("blue-white", {"blue-white": 0, BLACK_RIM: 10}, BLACK_RIM),
        # A longer name may add more than one part, or be added to one that
        # already has two.
        (BARE, {"Blue-White / Black / Grey": 10}, "Blue-White / Black / Grey"),
        (BLACK_RIM, {"Blue-White / Black / Grey": 10}, "Blue-White / Black / Grey"),
        # It covers the draw itself, to the last unit.
        (BARE, {BARE: 10, BLACK_RIM: 10}, BARE),
        # Whole parts only: another frame that shares a word is another frame,
        # and having some of those does not make it a matter of two.
        ("Pink", {"Pink": 0, "Pink-White / Black": 10}, "Pink"),
        ("Pink", {"Pink": 0, "Pink-White": 10}, "Pink"),
        ("Pink", {"Pink / Black": 10, "Pink-White / Black": 10}, "Pink / Black"),
        # The same parts the other way round can be a different cycle: pink
        # wheels on an orange frame, orange wheels on a pink one.
        (
            "Pink-White / Orange-White",
            {"Orange-White / Pink-White": 10},
            "Pink-White / Orange-White",
        ),
        # Nothing longer, or nothing in it.
        (BARE, {BARE: 0}, BARE),
        (BARE, {BARE: 0, BLACK_RIM: 0}, BARE),
        (BARE, {BARE: 0, BLACK_RIM: -4}, BARE),
        # A rim in second place is in stock too, so nobody can say.
        (BARE, {BARE: 0, BLACK_RIM: 10, "Black / Blue-White": 1}, BARE),
    ],
)
def test_color_row_that_pays(named, held, pays):
    assert warehouse_service.color_row_that_pays(named, 10, held) == pays
