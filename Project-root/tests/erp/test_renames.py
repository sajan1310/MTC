"""A record renamed, or merged into another, takes everything that names it
along, and leaves nothing behind that the next one of that name would find.

Lots, bills, counts and inspections all hold a copy of the name. Each copy
left on the old one lost what was recorded there: ticks on an inspected lot,
a contractor's labour bills, the spelling on the Stock page. A count left
behind by a merge did worse: it became the stock of the next item to be
called that.
"""

from __future__ import annotations

from datetime import date
from pathlib import Path

import pytest

import database

from .on_file import item_on_file
from .test_audit import _findings, _mentioning
from .test_inspection import _check_all, _checklist, _component, _insert_lot
from .test_output_rename import _drawing, _output, _rename, _rows
from .test_warehouse import _rpc, _save_process, _unique_name

TODAY = date.today().isoformat()


def _read(client, method, *args):
    body = _rpc(client, method, list(args)).get_json()
    assert body["success"] is True, body["message"]
    return body["data"]


def _do(client, method, *args):
    body = _rpc(client, method, list(args), mutation=True).get_json()
    assert body["success"] is True, body["message"]
    return body


def _rename_item(client, old, new, size=""):
    _do(
        client,
        "saveItem",
        {
            "originalName": old,
            "originalSize": size,
            "itemName": new,
            "itemSize": size,
        },
    )
    return new


def _merge(client, keep, remove):
    _do(
        client,
        "mergeSelectedItems",
        [{"name": keep, "size": ""}, {"name": remove, "size": ""}],
    )


def _stock(client) -> dict:
    return {r["name"]: r["currentStock"] for r in _read(client, "getStockData")}


# ── An inspected lot ──────────────────────────────────────────────────────


def _states(sheet) -> dict:
    return {
        (i["itemName"], i["color"]): (i["state"], (i["remark"] or {}).get("text"))
        for i in sheet["items"]
    }


def _inspected(erp_app, client, components, custom=None):
    """A lot with every row ticked, and a remark on the first."""
    lot = _insert_lot(erp_app, consumed=components, custom=custom)
    sheet = _check_all(client, lot)
    _do(client, "setInspectionItemRemark", lot, sheet["items"][0]["key"], "One is bent")
    return lot


def test_an_item_rename_keeps_the_ticks_and_the_remark(erp_app, erp_client):
    rim, tape = item_on_file(erp_client, "Rim"), item_on_file(erp_client, "Tape")
    lot = _inspected(erp_app, erp_client, [_component(rim, 10), _component(tape, 20)])

    alloy = _rename_item(erp_client, rim, _unique_name("Alloy Rim"))

    sheet = _checklist(erp_client, lot)
    assert _states(sheet) == {
        (alloy, ""): ("checked", "One is bent"),
        (tape, ""): ("checked", None),
    }
    assert sheet["removed"] == []


def test_a_colour_rename_keeps_them_too(erp_app, erp_client):
    red, scarlet = _unique_name("Red"), _unique_name("Scarlet")
    _do(erp_client, "saveColor", {"name": red})
    nut = item_on_file(erp_client, "Nut")
    lot = _inspected(
        erp_app,
        erp_client,
        [_component(nut, 10, color_group=red), _component(nut, 20)],
    )

    _do(erp_client, "saveColor", {"originalName": red, "name": scarlet})

    sheet = _checklist(erp_client, lot)
    assert _states(sheet) == {
        (nut, scarlet): ("checked", "One is bent"),
        (nut, ""): ("checked", None),
    }
    assert sheet["removed"] == []


@pytest.mark.parametrize("saved_sheet", [False, True])
def test_a_lot_follows_the_goods_it_was_made_from(erp_app, erp_client, saved_sheet):
    """Also on its saved Production Sheet, which went on printing the old
    name, and showed the row without stock or photo on the inspection."""
    frame, painting = _output(erp_client, "Painted Frame", ("Red",))
    drawn = {**_component(frame, 10), "sourceType": "POOL"}
    custom = [{"itemName": frame, "size": "", "requiredQty": 9}]
    lot = _inspected(erp_app, erp_client, [drawn], custom if saved_sheet else None)

    new = _rename(erp_client, painting, _unique_name("Coated Frame"))

    sheet = _checklist(erp_client, lot)
    assert _states(sheet) == {(new, ""): ("checked", "One is bent")}
    assert sheet["items"][0]["stock"]["source"] == "pool"
    assert sheet["removed"] == []


def test_a_cleared_lot_does_not_read_as_changed(erp_app, erp_client):
    rim = item_on_file(erp_client, "Rim")
    lot = _insert_lot(erp_app, consumed=[_component(rim, 10)])
    _check_all(erp_client, lot)
    assert _do(erp_client, "clearInspection", lot)["data"]["cleared"] is True

    _rename_item(erp_client, rim, _unique_name("Alloy Rim"))

    assert _checklist(erp_client, lot)["inspection"]["changedSinceCleared"] is False


def test_a_tick_never_moves_onto_another_row(erp_app, erp_client):
    """The kept item was ticked, then taken off the sheet; the merged one,
    never ticked, comes under its name."""
    keep, remove = item_on_file(erp_client, "Bolt"), item_on_file(erp_client, "Bolt")
    lot = _insert_lot(erp_app, consumed=[_component(keep, 10), _component(remove, 10)])
    first = next(
        i for i in _checklist(erp_client, lot)["items"] if i["itemName"] == keep
    )
    _do(
        erp_client,
        "setInspectionCheck",
        lot,
        first["key"],
        "checked",
        first["fingerprint"],
    )
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.production SET components_consumed = components_consumed - 0 WHERE id = %s",
            (lot,),
        )

    _merge(erp_client, keep, remove)

    sheet = _checklist(erp_client, lot)
    assert _states(sheet) == {(keep, ""): ("pending", None)}
    assert [r["itemName"] for r in sheet["removed"]] == [keep]


def test_two_rows_merged_into_one_name_keep_a_tick_each(erp_app, erp_client):
    keep, remove = item_on_file(erp_client, "Bolt"), item_on_file(erp_client, "Bolt")
    # The merged item first: it takes the name's first place, and the kept
    # one's row moves to the second.
    lot = _inspected(
        erp_app, erp_client, [_component(remove, 10), _component(keep, 25)]
    )

    _merge(erp_client, keep, remove)

    sheet = _checklist(erp_client, lot)
    assert [
        (i["itemName"], i["qty"], i["state"], (i["remark"] or {}).get("text"))
        for i in sheet["items"]
    ] == [(keep, 10, "checked", "One is bent"), (keep, 25, "checked", None)]
    assert sheet["removed"] == []


# ── Only the capitals ─────────────────────────────────────────────────────


def _bill(client, vendor, item=None, number=None, **form):
    number = number or _unique_name("B")
    line = {"qty": 1, "price": 5, "gst": 0}
    if item:
        line |= {"name": item, "size": "", "unit": "Pcs", "poNumber": "DIRECT"}
    _do(
        client,
        "saveBill",
        {
            "vendor": vendor,
            "billNumber": number,
            "billDate": TODAY,
            "items": [{**line, **form.pop("line", {})}],
            **form,
        },
    )
    return number


def _bill_of(client, number) -> dict:
    [bill] = [b for b in _read(client, "getBillData") if b["billNumber"] == number]
    return bill


def test_new_capitals_reach_stock_and_bills(erp_client):
    rim = item_on_file(erp_client, "rim steel")
    number = _bill(erp_client, _unique_name("Vendor"), rim)
    _do(erp_client, "adjustStockManually", rim, "", 12, "counted")

    new = _rename_item(erp_client, rim, rim.upper())

    assert _bill_of(erp_client, number)["items"][0]["name"] == new
    assert [
        (n, q) for n, q in _stock(erp_client).items() if n.lower() == rim.lower()
    ] == [(new, 12)]


def test_new_capitals_of_an_output_reach_its_lots_and_keep_its_answers(erp_client):
    frame, painting = _output(erp_client, "painted frame", ("Red", "Blue"))
    _do(
        erp_client,
        "setWarehousePoolBucketCountsTowardTotal",
        frame,
        painting,
        "",
        "Red",
        False,
    )
    _payload, fitting = _save_process(erp_client, components=_drawing(frame))

    new = _rename(erp_client, painting, frame.upper())

    assert _rows(erp_client, new) == {"Red": 50, "Blue": 50}
    assert {
        b["color"]: b["countsTowardTotal"]
        for b in _read(erp_client, "getWarehousePoolData")
        if b["outputItemName"] == new
    } == {"Red": False, "Blue": True}
    recipe = _read(erp_client, "getProcessComponentsData", fitting)
    assert [c["itemName"] for c in recipe] == [new]


# ── Bills and whom they name ──────────────────────────────────────────────


def _labour_bill(client, contractor, number=None, **form):
    payload, _process_id = _save_process(client)
    return _bill(
        client,
        contractor,
        number=number,
        billType="LABOR",
        line={"processName": payload["processName"], "color": ""},
        **form,
    )


def _rename_contractor(client, old, new):
    return _do(
        client,
        "saveContractor",
        {"originalContractorName": old, "contractorName": new},
    )


def _rename_vendor(client, old, new):
    return _do(client, "saveVendor", {"originalVendorName": old, "vendorName": new})


def test_a_contractor_takes_its_labour_bills_along(erp_client):
    ravi, raju = _unique_name("Ravi"), _unique_name("Raju")
    _do(erp_client, "saveContractor", {"contractorName": ravi})
    number = _labour_bill(
        erp_client, ravi, issuingParty="Head Office", manufacturingVendor=ravi
    )

    _rename_contractor(erp_client, ravi, raju)

    bill = _bill_of(erp_client, number)
    assert (bill["vendor"], bill["issuingParty"], bill["manufacturingVendor"]) == (
        raju,
        "Head Office",
        raju,
    )


def test_a_vendor_and_a_contractor_of_one_name_each_keep_their_bills(erp_client):
    name = _unique_name("Heato")
    _do(erp_client, "saveContractor", {"contractorName": name})
    goods = _bill(erp_client, name, item_on_file(erp_client))
    labour = _labour_bill(erp_client, name)

    _rename_vendor(erp_client, name, f"{name} Traders")
    assert _bill_of(erp_client, goods)["vendor"] == f"{name} Traders"
    assert _bill_of(erp_client, labour)["vendor"] == name

    _rename_contractor(erp_client, name, f"{name} Works")
    assert _bill_of(erp_client, goods)["vendor"] == f"{name} Traders"
    assert _bill_of(erp_client, labour)["vendor"] == f"{name} Works"


def test_a_vendor_rename_reaches_every_box_of_a_labour_bill(erp_client):
    maker, ravi = _unique_name("Maker"), _unique_name("Ravi")
    _do(erp_client, "saveVendor", {"vendorName": maker})
    _do(erp_client, "saveContractor", {"contractorName": ravi})
    number = _labour_bill(
        erp_client, ravi, issuingParty=maker, manufacturingVendor=maker
    )

    _rename_vendor(erp_client, maker, f"{maker} & Sons")

    bill = _bill_of(erp_client, number)
    assert (bill["issuingParty"], bill["manufacturingVendor"]) == (
        f"{maker} & Sons",
        f"{maker} & Sons",
    )
    assert bill["vendor"] == ravi


def test_a_rename_onto_a_name_with_the_same_bill_number_says_why(erp_client):
    ravi, raju = _unique_name("Ravi"), _unique_name("Raju")
    _do(erp_client, "saveContractor", {"contractorName": ravi})
    number = _labour_bill(erp_client, ravi)
    _bill(erp_client, raju, item_on_file(erp_client), number=number)

    body = _rpc(
        erp_client,
        "saveContractor",
        [{"originalContractorName": ravi, "contractorName": raju}],
        mutation=True,
    ).get_json()

    assert body["success"] is False
    assert body["message"].startswith(
        f'"{ravi}" and "{raju}" both have a Bill #{number}.'
    )


# ── What a merge leaves behind ────────────────────────────────────────────


def _merged_twice(client):
    """Alpha into Beta, counted at 50, then Beta into Gamma: 5 + 50 + 9."""
    names = [_unique_name(n) for n in ("Alpha", "Beta", "Gamma")]
    for name, qty in zip(names, (5, 7, 9)):
        _do(client, "saveItem", {"itemName": name, "itemInitialStock": qty})
    alpha, beta, gamma = names
    _do(client, "adjustStockManually", beta, "", 50, "counted")
    _merge(client, beta, alpha)
    _merge(client, gamma, beta)
    assert _stock(client)[gamma] == 64
    return beta, gamma


def test_an_item_added_again_starts_from_its_own_stock(erp_client):
    beta, gamma = _merged_twice(erp_client)

    _do(erp_client, "saveItem", {"itemName": beta, "itemInitialStock": 10})

    stock = _stock(erp_client)
    assert (stock[beta], stock[gamma]) == (10, 64)
    ledger = _read(erp_client, "getItemLedgerData", beta)
    assert [
        e["kind"] for e in ledger["entries"] if e["kind"] in ("ADJUSTMENT", "MERGE")
    ] == []


def test_the_kept_item_can_take_the_merged_ones_name(erp_client):
    """Merged the wrong way round, then renamed to the better spelling."""
    beta, gamma = _merged_twice(erp_client)

    _rename_item(erp_client, gamma, beta)

    assert _stock(erp_client)[beta] == 64


def test_the_audit_has_nothing_to_say_about_a_merge(erp_admin_client):
    client = erp_admin_client
    keep, remove = item_on_file(client, "Nut"), item_on_file(client, "Nut")
    number = _bill(client, _unique_name("Vendor"), remove)
    _merge(client, keep, remove)
    beta, _gamma = _merged_twice(client)

    found = _findings()
    assert _mentioning("entry_points_at_other_record", number, found) == []
    # That a count was far off the book stays worth a look.
    assert {f["check"] for f in found if beta.lower() in str(f["item"]).lower()} <= {
        "large_count_variance"
    }
    # That the test's Units master has no Pcs is no fault of the merge. It names one
    # bill as its example, the first by number, and the numbers here are random.
    assert {f["check"] for f in found if number in str(f["refs"])} <= {
        "unit_not_in_master"
    }


def test_the_migration_settles_earlier_merges(erp_client):
    """Its statement, on a count of a name nobody has any more and on one of
    an item still on file."""
    beta, gamma = _merged_twice(erp_client)
    _do(erp_client, "adjustStockManually", gamma, "", 60, "counted")
    with database.get_conn() as (_conn, cur):
        # As a merge left them before.
        cur.execute(
            "UPDATE erp.stock_adjustments SET deleted_at = NULL WHERE item_name = %s",
            (beta,),
        )
        path = (
            Path(__file__).parents[2] / "migrations/erp/063_counts_of_merged_items.sql"
        )
        cur.execute(path.read_text(encoding="utf8"))
        cur.execute(
            "SELECT item_name, bool_and(deleted_at IS NOT NULL) FROM erp.stock_adjustments "
            "WHERE item_name IN (%s, %s) GROUP BY item_name",
            (beta, gamma),
        )
        assert dict(cur.fetchall()) == {beta: True, gamma: False}
