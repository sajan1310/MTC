"""Bill Ledger RPC tests, ported behavior from Apps_Script/module_bill.js."""

from __future__ import annotations

import uuid

import database

from .lot_prefix import lot_prefix


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def _unique_name(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8]}"


def test_get_bill_data_returns_success_envelope(erp_client):
    resp = _rpc(erp_client, "getBillData")
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["success"] is True
    assert isinstance(body["data"], list)


def test_save_bill_returns_fresh_row_for_in_place_patch(erp_client):
    vendor = _unique_name("Vendor")
    bill_number = _unique_name("INV")
    item1 = _unique_name("Item1")
    item2 = _unique_name("Item2")

    create = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": item1, "qty": 5, "price": 2}],
            }
        ],
        mutation=True,
    )
    create_body = create.get_json()
    assert create_body["data"]["bill"]["billNumber"] == bill_number
    assert create_body["data"]["bill"]["items"][0]["name"] == item1

    edit = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "existingVendor": vendor,
                "existingBillNumber": bill_number,
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": item2, "qty": 3, "price": 4}],
            }
        ],
        mutation=True,
    )
    edit_body = edit.get_json()
    fresh_bill = edit_body["data"]["bill"]
    assert fresh_bill["billNumber"] == bill_number
    assert fresh_bill["vendor"] == vendor
    assert len(fresh_bill["items"]) == 1
    assert fresh_bill["items"][0]["name"] == item2


def test_save_bill_rejects_zero_items(erp_client):
    resp = _rpc(
        erp_client,
        "saveBill",
        [{"vendor": "V", "billNumber": "B1", "billDate": "01/01/2026", "items": []}],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "zero items" in body["message"]


def test_save_bill_creates_and_computes_totals_with_default_gst(erp_client):
    vendor = _unique_name("Hero MotoCorp")
    bill_number = _unique_name("INV")
    item = _unique_name("BrakePad")

    resp = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "25/05/2026",
                "items": [
                    {
                        "name": item,
                        "size": "Std",
                        "qty": 10,
                        "unit": "Pcs",
                        "price": 100,
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert body["data"]["billNumber"] == bill_number

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    match = next(
        b for b in listed if b["billNumber"] == bill_number and b["vendor"] == vendor
    )
    assert match["billDateRaw"] == "2026-05-25"
    # qty=10, price=100 -> subtotal=1000, default GST 18% -> lineTotal=1180
    assert match["items"][0]["gstRatePct"] == 18
    assert match["items"][0]["lineTotal"] == 1180
    assert match["totalAmount"] == 1180
    assert match["totalQty"] == 10


def test_save_bill_preserves_explicit_zero_gst(erp_client):
    vendor = _unique_name("ExemptVendor")
    bill_number = _unique_name("INV")
    resp = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": "X", "qty": 5, "price": 10, "gst": 0}],
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    match = next(
        b for b in listed if b["billNumber"] == bill_number and b["vendor"] == vendor
    )
    assert match["items"][0]["gstRatePct"] == 0
    assert match["items"][0]["lineTotal"] == 50  # no GST added


def test_save_bill_same_bill_number_different_vendors_allowed(erp_client):
    bill_number = _unique_name("SharedNum")
    vendor_a = _unique_name("VendorA")
    vendor_b = _unique_name("VendorB")

    first = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor_a,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": "X", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )
    second = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor_b,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": "Y", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )
    assert first.get_json()["success"] is True
    assert second.get_json()["success"] is True


def test_save_bill_rejects_duplicate_vendor_bill_number_pair(erp_client):
    vendor = _unique_name("DupeVendor")
    bill_number = _unique_name("DupeBill")
    first = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": "X", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )
    assert first.get_json()["success"] is True

    dupe = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": "Y", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )
    body = dupe.get_json()
    assert body["success"] is False
    assert "already exists" in body["message"]


def test_save_bill_multi_po_per_bill(erp_client):
    vendor = _unique_name("MultiPoVendor")
    bill_number = _unique_name("MultiPoBill")
    # Two real POs from this vendor. The test used to link to hard-coded
    # "1001" / "1002", which only worked because nothing checked a bill's
    # PO existed or belonged to its vendor -- the gap that left 116 live
    # bill lines naming a PO that isn't there. It does check now.
    po_a = _po(erp_client, vendor, [{"name": "A", "qty": 1, "unit": "Pcs", "price": 1}])
    po_b = _po(erp_client, vendor, [{"name": "B", "qty": 1, "unit": "Pcs", "price": 1}])
    resp = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [
                    {"name": "A", "qty": 1, "price": 1, "po": po_a},
                    {"name": "B", "qty": 1, "price": 1, "po": po_b},
                    {"name": "C", "qty": 1, "price": 1},  # no PO -> DIRECT
                ],
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True, resp.get_json()["message"]

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    match = next(
        b for b in listed if b["billNumber"] == bill_number and b["vendor"] == vendor
    )
    # 'DIRECT' is a legitimate per-line PO reference here, not a sentinel
    # filtered out of poNumbers -- getBillData tracks every non-blank
    # per-line value (that filtering only happens in the billed-qty
    # aggregation used for PO status, a different function).
    assert set(match["poNumbers"]) == {po_a, po_b, "DIRECT"}
    po_numbers_by_item = {i["name"]: i["poNumber"] for i in match["items"]}
    assert po_numbers_by_item["A"] == po_a
    assert po_numbers_by_item["B"] == po_b
    assert po_numbers_by_item["C"] == "DIRECT"


def test_save_bill_exclude_from_stock_keys_sets_affects_stock_false(erp_client):
    vendor = _unique_name("ExcludeVendor")
    bill_number = _unique_name("ExcludeBill")
    item = _unique_name("ExcludeItem")

    resp = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": item, "size": "", "qty": 1, "price": 1}],
                "excludeFromStockKeys": [f"{item.lower()}|"],
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    match = next(
        b for b in listed if b["billNumber"] == bill_number and b["vendor"] == vendor
    )
    assert match["items"][0]["affectsStock"] is False


def test_save_bill_auto_extracts_vendor_item_and_rate_history(erp_client):
    vendor = _unique_name("AutoBillVendor")
    item = _unique_name("AutoBillItem")
    bill_number = _unique_name("AutoBill")

    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "contact": "5551234",
                "items": [{"name": item, "qty": 2, "unit": "Pcs", "price": 30}],
            }
        ],
        mutation=True,
    )

    vendors = _rpc(erp_client, "getVendorsData").get_json()["data"]
    assert any(v["name"] == vendor and v["contact"] == "5551234" for v in vendors)

    items = _rpc(erp_client, "getItemsData").get_json()["data"]
    imatch = next(i for i in items if i["name"] == item)
    assert any(v["vendor"] == vendor and v["rate"] == 30 for v in imatch["vendors"])


def test_save_bill_warns_when_billed_beyond_po_line(erp_client):
    """_compute_bill_overage_warnings: an advisory, non-blocking warning
    appended to the save message when a line's cumulative billed base qty
    now exceeds what was ordered -- bills are allowed to exceed a PO
    (freight corrections, renegotiated quantities), this only surfaces it.
    """
    vendor = _unique_name("OverageVendor")
    item = _unique_name("OverageItem")

    create = _rpc(
        erp_client,
        "savePO",
        [
            {
                "vendor": vendor,
                "items": [
                    {"name": item, "size": "", "qty": 5, "unit": "Pcs", "price": 1}
                ],
            }
        ],
        mutation=True,
    )
    po_number = create.get_json()["data"]["poNumber"]

    within = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": _unique_name("WithinBill"),
                "billDate": "01/01/2026",
                "items": [
                    {"name": item, "size": "", "qty": 3, "price": 1, "po": po_number}
                ],
            }
        ],
        mutation=True,
    )
    assert "warning" not in within.get_json()["message"].lower()

    over = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": _unique_name("OverBill"),
                "billDate": "02/01/2026",
                "items": [
                    {"name": item, "size": "", "qty": 4, "price": 1, "po": po_number}
                ],
            }
        ],
        mutation=True,
    )
    over_body = over.get_json()
    assert over_body["success"] is True
    assert "Warning" in over_body["message"]
    assert po_number in over_body["message"]
    # 3 + 4 = 7 received vs 5 ordered, in the PO line's own unit.
    assert "has now received 7 Pcs against 5 ordered (2 over)" in over_body["message"]


def test_delete_bill_success_and_not_found(erp_client):
    vendor = _unique_name("DeleteBillVendor")
    bill_number = _unique_name("DeleteBill")
    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": "X", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )

    deleted = _rpc(erp_client, "deleteBill", [vendor, bill_number], mutation=True)
    assert deleted.get_json()["success"] is True

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    assert not any(
        b["billNumber"] == bill_number and b["vendor"] == vendor for b in listed
    )

    missing = _rpc(erp_client, "deleteBill", [vendor, bill_number], mutation=True)
    assert missing.get_json()["success"] is False


def test_delete_bills_bulk(erp_client):
    vendor = _unique_name("BulkBillVendor")
    a = _unique_name("BulkBillA")
    b = _unique_name("BulkBillB")
    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": a,
                "billDate": "01/01/2026",
                "items": [{"name": "X", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": b,
                "billDate": "01/01/2026",
                "items": [{"name": "Y", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )

    resp = _rpc(
        erp_client,
        "deleteBillsBulk",
        [[{"vendor": vendor, "billNumber": a}, {"vendor": vendor, "billNumber": b}]],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    numbers = [bill["billNumber"] for bill in listed if bill["vendor"] == vendor]
    assert a not in numbers
    assert b not in numbers


def test_vendor_rename_cascades_into_bill_headers(erp_client):
    old_vendor = _unique_name("OldBillVendor")
    new_vendor = _unique_name("NewBillVendor")
    _rpc(erp_client, "saveVendor", [{"vendorName": old_vendor}], mutation=True)

    bill_number = _unique_name("CascadeBill")
    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": old_vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": "X", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )

    rename = _rpc(
        erp_client,
        "saveVendor",
        [{"vendorName": new_vendor, "originalVendorName": old_vendor}],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    assert any(
        b["billNumber"] == bill_number and b["vendor"] == new_vendor for b in listed
    )


def test_item_rename_cascades_into_bill_lines(erp_client):
    old_item = _unique_name("OldBillItem")
    new_item = _unique_name("NewBillItem")
    _rpc(
        erp_client, "saveItem", [{"itemName": old_item, "itemSize": "M"}], mutation=True
    )

    vendor = _unique_name("V")
    bill_number = _unique_name("ItemCascadeBill")
    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": old_item, "size": "M", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )

    rename = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": new_item,
                "itemSize": "M",
                "originalName": old_item,
                "originalSize": "M",
            }
        ],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    match = next(
        b for b in listed if b["billNumber"] == bill_number and b["vendor"] == vendor
    )
    assert match["items"][0]["name"] == new_item


# ── Labor Job bills (GAS c63771d / 9eba5a8) ─────────────────────────────
# billType 'LABOR' lines carry a Process (server-resolved, item_name forced
# to that process's Output Item Name) and an optional Color, plus
# header-level Issuing Party / Manufacturing Vendor.


def _save_process(client, **overrides):
    payload = {
        "processName": _unique_name("Process"),
        "lotPrefix": lot_prefix(),
        "outputItemName": _unique_name("Output"),
        "sequence": 1,
        "isFinalStage": False,
        "active": True,
        "remarks": "",
        "processType": "",
        "primaryColorAxis": "",
        "components": [],
        "colorLinks": [],
    }
    payload.update(overrides)
    resp = _rpc(client, "saveProcess", [payload], mutation=True)
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return payload, body["data"]["processId"]


def test_save_labor_bill_resolves_process_and_forces_output_item_name(erp_client):
    process_payload, _process_id = _save_process(erp_client)
    contractor = _unique_name("Contractor")
    bill_number = _unique_name("LABOR")

    resp = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "billType": "LABOR",
                "vendor": contractor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "issuingParty": "Issuing Co",
                "manufacturingVendor": "Mfg Co",
                "items": [
                    {
                        "processName": process_payload["processName"],
                        "color": "Black",
                        "qty": 10,
                        "price": 5,
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    bill = body["data"]["bill"]
    assert bill["billType"] == "LABOR"
    assert bill["issuingParty"] == "Issuing Co"
    assert bill["manufacturingVendor"] == "Mfg Co"
    line = bill["items"][0]
    # item_name is forced to the process's own Output Item Name, never
    # whatever the client sent -- same "server owns the canonical value"
    # rule save_production applies.
    assert line["name"] == process_payload["outputItemName"]
    assert line["processName"] == process_payload["processName"]
    assert line["color"] == "Black"
    assert line["billType"] == "LABOR"


def test_save_labor_bill_rejects_unrecognized_process(erp_client):
    resp = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "billType": "LABOR",
                "vendor": _unique_name("Contractor"),
                "billNumber": _unique_name("LABOR"),
                "billDate": "01/01/2026",
                "items": [{"processName": "Not A Real Process", "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "not a recognized active Process" in body["message"]


def test_save_labor_bill_rejects_inactive_process(erp_client):
    process_payload, _process_id = _save_process(erp_client, active=False)
    resp = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "billType": "LABOR",
                "vendor": _unique_name("Contractor"),
                "billNumber": _unique_name("LABOR"),
                "billDate": "01/01/2026",
                "items": [
                    {
                        "processName": process_payload["processName"],
                        "qty": 1,
                        "price": 1,
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "not a recognized active Process" in body["message"]


def test_goods_bill_defaults_stay_unaffected_by_labor_columns(erp_client):
    vendor = _unique_name("Vendor")
    bill_number = _unique_name("GOODS")
    item = _unique_name("Item")

    resp = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": item, "qty": 1, "price": 1}],
            }
        ],
        mutation=True,
    )
    bill = resp.get_json()["data"]["bill"]
    assert bill["billType"] == "GOODS"
    assert bill["issuingParty"] == ""
    assert bill["manufacturingVendor"] == ""
    line = bill["items"][0]
    assert line["billType"] == "GOODS"
    assert line["processName"] == ""
    assert line["color"] == ""


def test_labor_bill_survives_edit_round_trip(erp_client):
    process_payload, _process_id = _save_process(erp_client)
    contractor = _unique_name("Contractor")
    bill_number = _unique_name("LABOR")

    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "billType": "LABOR",
                "vendor": contractor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "issuingParty": "Original Issuer",
                "items": [
                    {
                        "processName": process_payload["processName"],
                        "color": "Blue",
                        "qty": 5,
                        "price": 2,
                    }
                ],
            }
        ],
        mutation=True,
    )

    edit = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "existingVendor": contractor,
                "existingBillNumber": bill_number,
                "billType": "LABOR",
                "vendor": contractor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "issuingParty": "Updated Issuer",
                "items": [
                    {
                        "processName": process_payload["processName"],
                        "color": "Red",
                        "qty": 8,
                        "price": 3,
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = edit.get_json()
    assert body["success"] is True, body["message"]
    bill = body["data"]["bill"]
    assert bill["issuingParty"] == "Updated Issuer"
    assert bill["items"][0]["color"] == "Red"
    assert bill["items"][0]["qty"] == 8


# A Labor Job bill pays for work on goods that are already ours -- the
# process's Production lot puts them in the Warehouse Pool. Counting the bill
# too put the same goods in Items Stock (bill 1210: 103 painted frames in
# both). New Labor lines stay out of Stock; ones saved before that rule keep
# counting, so existing stock does not move when such a bill is edited.


def _labor_bill(client, process_name, contractor, bill_number, qty, existing=False):
    payload = {
        "billType": "LABOR",
        "vendor": contractor,
        "billNumber": bill_number,
        "billDate": "01/01/2026",
        "items": [
            {"processName": process_name, "color": "Black", "qty": qty, "price": 5}
        ],
    }
    if existing:
        payload["existingVendor"] = contractor
        payload["existingBillNumber"] = bill_number
    body = _rpc(client, "saveBill", [payload], mutation=True).get_json()
    assert body["success"] is True, body["message"]
    return body["data"]["bill"]


def _stock_of(client, name):
    listed = _rpc(client, "getStockData").get_json()["data"]
    return next(r for r in listed if r["name"] == name and r["size"] == "")[
        "currentStock"
    ]


def test_a_labor_bill_does_not_add_to_stock(erp_client):
    process_payload, _process_id = _save_process(erp_client)
    contractor = _unique_name("Contractor")
    bill_number = _unique_name("LABOR")
    output = process_payload["outputItemName"]

    bill = _labor_bill(
        erp_client, process_payload["processName"], contractor, bill_number, 10
    )
    assert bill["items"][0]["affectsStock"] is False
    assert _stock_of(erp_client, output) == 0

    # Editing it never brings it into Stock either.
    bill = _labor_bill(
        erp_client,
        process_payload["processName"],
        contractor,
        bill_number,
        12,
        existing=True,
    )
    assert bill["items"][0]["affectsStock"] is False
    assert _stock_of(erp_client, output) == 0


def test_an_older_labor_bill_keeps_counting_when_edited(erp_client):
    process_payload, _process_id = _save_process(erp_client)
    contractor = _unique_name("Contractor")
    bill_number = _unique_name("LABOR")
    output = process_payload["outputItemName"]

    _labor_bill(erp_client, process_payload["processName"], contractor, bill_number, 10)
    # What a Labor bill saved before the rule looks like: its line counts.
    with database.get_conn() as (_conn, cur):
        cur.execute(
            """
            UPDATE erp.bill_lines l SET affects_stock = TRUE
              FROM erp.bill_headers h
             WHERE h.id = l.header_id AND h.bill_number = %s AND h.vendor = %s
            """,
            (bill_number, contractor),
        )
    assert _stock_of(erp_client, output) == 10

    bill = _labor_bill(
        erp_client,
        process_payload["processName"],
        contractor,
        bill_number,
        10,
        existing=True,
    )
    assert bill["items"][0]["affectsStock"] is True
    assert _stock_of(erp_client, output) == 10


def test_a_goods_bill_still_adds_to_stock(erp_client):
    vendor = _unique_name("Vendor")
    item = _unique_name("Item")
    body = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": _unique_name("GOODS"),
                "billDate": "01/01/2026",
                "items": [{"name": item, "qty": 7, "price": 5}],
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["bill"]["items"][0]["affectsStock"] is True
    assert _stock_of(erp_client, item) == 7


def test_bill_search_haystack_covers_labor_fields(erp_client):
    """getBillData's list is what the client search-filters -- process
    name and color must be retrievable so App.Bill.applyFilters's haystack
    (which includes them) actually has something to match against.
    """
    process_payload, _process_id = _save_process(erp_client)
    bill_number = _unique_name("LABOR")
    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "billType": "LABOR",
                "vendor": _unique_name("Contractor"),
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [
                    {
                        "processName": process_payload["processName"],
                        "color": "Kraft",
                        "qty": 1,
                        "price": 1,
                    }
                ],
            }
        ],
        mutation=True,
    )

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    match = next(b for b in listed if b["billNumber"] == bill_number)
    assert match["items"][0]["processName"] == process_payload["processName"]
    assert match["items"][0]["color"] == "Kraft"


# --- A bill fulfils its order even when the narration drifted --------------
#
# Bill lines are matched to PO lines on PO + item + size + narration, and
# narration is free text: the PO says "", the bill says "SAREE GUARD"; the
# PO says "44x7x20.5", the carton that arrived is "43.5x7x20.5". As a hard
# key it left 170 bill lines on the live data attached to no order at all,
# so goods that had arrived read as still owed and 37 POs sat in the wrong
# status. Where the exact line does not exist, a bill now falls back to the
# PO's ONLY line for that item + size -- and only when there is exactly one.


def _po(client, vendor, lines):
    resp = _rpc(client, "savePO", [{"vendor": vendor, "items": lines}], mutation=True)
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return body["data"]["poNumber"]


def _bill(client, vendor, po_number, lines):
    resp = _rpc(
        client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": _unique_name("DriftBill"),
                "billDate": "05/01/2026",
                "items": [{**line, "po": po_number} for line in lines],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return body


def _po_by_number(client, po_number):
    data = _rpc(client, "getPOData").get_json()["data"]
    return next(p for p in data if str(p["poNumber"]) == str(po_number))


def test_a_bill_whose_narration_drifted_still_fulfils_its_order(erp_client):
    vendor, item = _unique_name("DriftVendor"), _unique_name("DriftItem")
    po_number = _po(
        erp_client,
        vendor,
        [
            {
                "name": item,
                "size": "",
                "narration": "Basket With Ring",
                "qty": 10,
                "unit": "Pcs",
                "price": 1,
            },
        ],
    )
    _bill(
        erp_client,
        vendor,
        po_number,
        [
            {"name": item, "size": "", "narration": "", "qty": 10, "price": 1},
        ],
    )

    po = _po_by_number(erp_client, po_number)
    assert po["status"] == "Completed", po
    assert po["items"][0]["pendingQty"] == 0


def test_two_lines_that_differ_only_by_narration_stay_strict(erp_client):
    """The safeguard. On the live data narration was the only thing
    separating two lines of one PO in exactly one case -- two different
    cartons -- and guessing between them would bill the wrong one. A bill
    that names neither goes to neither.
    """
    vendor, item = _unique_name("StrictVendor"), _unique_name("Carton")
    po_number = _po(
        erp_client,
        vendor,
        [
            {
                "name": item,
                "size": "20 inch",
                "narration": "3.00 Size Carton",
                "qty": 300,
                "unit": "Pcs",
                "price": 1,
            },
            {
                "name": item,
                "size": "20 inch",
                "narration": "Regular Size (45x7x25)",
                "qty": 500,
                "unit": "Pcs",
                "price": 1,
            },
        ],
    )
    _bill(
        erp_client,
        vendor,
        po_number,
        [
            {
                "name": item,
                "size": "20 inch",
                "narration": "Some Other Carton",
                "qty": 300,
                "price": 1,
            },
        ],
    )

    po = _po_by_number(erp_client, po_number)
    assert po["status"] == "PO Issued", po
    assert [i["pendingQty"] for i in po["items"]] == [300, 500]


def test_an_exact_narration_match_is_still_preferred(erp_client):
    vendor, item = _unique_name("ExactVendor"), _unique_name("Carton")
    po_number = _po(
        erp_client,
        vendor,
        [
            {
                "name": item,
                "size": "20 inch",
                "narration": "Small",
                "qty": 100,
                "unit": "Pcs",
                "price": 1,
            },
            {
                "name": item,
                "size": "20 inch",
                "narration": "Large",
                "qty": 100,
                "unit": "Pcs",
                "price": 1,
            },
        ],
    )
    _bill(
        erp_client,
        vendor,
        po_number,
        [
            {
                "name": item,
                "size": "20 inch",
                "narration": "Large",
                "qty": 100,
                "price": 1,
            },
        ],
    )

    by_narration = {
        i["narration"]: i["pendingQty"]
        for i in _po_by_number(erp_client, po_number)["items"]
    }
    assert by_narration == {"Small": 100, "Large": 0}


def test_over_billing_is_caught_on_a_line_reached_by_the_fallback(erp_client):
    """The advisory check starts from a BILL line, and used to look it up
    under the bill's own narration -- so it would silently skip exactly the
    lines the fallback now counts. On the live data that hid 30 over-billed
    PO lines, among them 700 cartons billed against a 500 order.
    """
    vendor, item = _unique_name("OverDriftVendor"), _unique_name("OverDriftItem")
    po_number = _po(
        erp_client,
        vendor,
        [
            {
                "name": item,
                "size": "",
                "narration": "44x7x20.5",
                "qty": 5,
                "unit": "Pcs",
                "price": 1,
            },
        ],
    )
    body = _bill(
        erp_client,
        vendor,
        po_number,
        [
            {
                "name": item,
                "size": "",
                "narration": "43.5x7x20.5",
                "qty": 7,
                "price": 1,
            },
        ],
    )

    assert "Warning" in body["message"], body["message"]
    assert "against 5 ordered (2 over)" in body["message"]


# --- POs keep working as they are edited, renumbered and deleted -----------
#
# Bills link to POs by NUMBER, and nothing kept that link honest: on the
# live data 116 bill lines name a PO that is not there (88 that never
# existed, 28 deleted), and renumbering a PO on desktop silently cut every
# bill away from it. These pin the guards that keep new entries straight.


def _raw_bill(client, vendor, lines):
    return _rpc(
        client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": _unique_name("GuardBill"),
                "billDate": "05/01/2026",
                "items": lines,
            }
        ],
        mutation=True,
    ).get_json()


def test_a_bill_cannot_name_a_po_that_does_not_exist(erp_client):
    body = _raw_bill(
        erp_client,
        _unique_name("NoPoVendor"),
        [
            {"name": _unique_name("Item"), "qty": 1, "price": 1, "po": "987654321"},
        ],
    )
    assert body["success"] is False
    assert "There is no PO #987654321" in body["message"]
    assert "Direct" in body["message"]


def test_a_bill_cannot_name_a_deleted_po(erp_client):
    vendor, item = _unique_name("DelPoVendor"), _unique_name("DelPoItem")
    po = _po(erp_client, vendor, [{"name": item, "qty": 5, "unit": "Pcs", "price": 1}])
    assert (
        _rpc(erp_client, "deletePO", [po], mutation=True).get_json()["success"] is True
    )

    body = _raw_bill(
        erp_client, vendor, [{"name": item, "qty": 5, "price": 1, "po": po}]
    )
    assert body["success"] is False
    assert f"PO #{po} has been deleted" in body["message"]


def test_a_bill_cannot_close_out_another_vendors_po(erp_client):
    item = _unique_name("XVendorItem")
    po = _po(
        erp_client,
        _unique_name("PlacedWith"),
        [
            {"name": item, "qty": 5, "unit": "Pcs", "price": 1},
        ],
    )
    body = _raw_bill(
        erp_client,
        _unique_name("BilledBy"),
        [
            {"name": item, "qty": 5, "price": 1, "po": po},
        ],
    )
    assert body["success"] is False
    assert "was placed with" in body["message"]


def test_direct_and_unlinked_bill_lines_are_left_alone(erp_client):
    """Direct is a deliberate choice -- nearly half of all live bill lines
    use it -- and the guard must not so much as look at it."""
    body = _raw_bill(
        erp_client,
        _unique_name("DirectVendor"),
        [
            {"name": _unique_name("A"), "qty": 1, "price": 1, "po": "DIRECT"},
            {"name": _unique_name("B"), "qty": 1, "price": 1},
        ],
    )
    assert body["success"] is True, body["message"]


def test_renumbering_a_po_carries_its_bills_with_it(erp_client):
    vendor, item = _unique_name("RenumVendor"), _unique_name("RenumItem")
    po = _po(erp_client, vendor, [{"name": item, "qty": 10, "unit": "Pcs", "price": 1}])
    _bill(erp_client, vendor, po, [{"name": item, "qty": 10, "price": 1}])
    assert _po_by_number(erp_client, po)["status"] == "Completed"

    new_number = f"R{uuid.uuid4().hex[:8]}"
    resp = _rpc(
        erp_client,
        "savePO",
        [
            {
                "existingPoNumber": po,
                "poNumber": new_number,
                "vendor": vendor,
                "items": [{"name": item, "qty": 10, "unit": "Pcs", "price": 1}],
            }
        ],
        mutation=True,
    ).get_json()
    assert resp["success"] is True, resp["message"]

    # Used to fall back to "PO Issued" with all 10 pending: the bill still
    # named the old number and fulfilled nothing.
    renamed = _po_by_number(erp_client, new_number)
    assert renamed["status"] == "Completed"
    assert renamed["items"][0]["pendingQty"] == 0


def test_a_deleted_pos_number_cannot_be_reused(erp_client):
    """The uniqueness index only covers LIVE POs. Taking a deleted PO's
    number would quietly hand this PO every bill still naming it."""
    vendor = _unique_name("ReuseVendor")
    gone = _po(
        erp_client,
        vendor,
        [{"name": _unique_name("X"), "qty": 1, "unit": "Pcs", "price": 1}],
    )
    _rpc(erp_client, "deletePO", [gone], mutation=True)

    live = _po(
        erp_client,
        vendor,
        [{"name": _unique_name("Y"), "qty": 1, "unit": "Pcs", "price": 1}],
    )
    resp = _rpc(
        erp_client,
        "savePO",
        [
            {
                "existingPoNumber": live,
                "poNumber": gone,
                "vendor": vendor,
                "items": [
                    {"name": _unique_name("Y"), "qty": 1, "unit": "Pcs", "price": 1}
                ],
            }
        ],
        mutation=True,
    ).get_json()
    assert resp["success"] is False
    assert "has since been deleted" in resp["message"]


def test_editing_a_billed_item_off_a_po_says_so(erp_client):
    vendor = _unique_name("StrandVendor")
    kept, dropped = _unique_name("Kept"), _unique_name("Dropped")
    po = _po(
        erp_client,
        vendor,
        [
            {"name": kept, "qty": 5, "unit": "Pcs", "price": 1},
            {"name": dropped, "qty": 5, "unit": "Pcs", "price": 1},
        ],
    )
    _bill(erp_client, vendor, po, [{"name": dropped, "qty": 5, "price": 1}])

    resp = _rpc(
        erp_client,
        "savePO",
        [
            {
                "existingPoNumber": po,
                "vendor": vendor,
                "items": [{"name": kept, "qty": 5, "unit": "Pcs", "price": 1}],
            }
        ],
        mutation=True,
    ).get_json()
    assert resp["success"] is True  # advisory -- the edit is allowed
    assert "Warning" in resp["message"]
    assert dropped.lower() in resp["message"].lower()


def test_rewording_a_narration_is_not_reported_as_stranding(erp_client):
    """The billed aggregate still connects a bill to an item's only line
    when the narration changes, so nothing was lost and nothing is said."""
    vendor, item = _unique_name("RewordVendor"), _unique_name("RewordItem")
    po = _po(
        erp_client,
        vendor,
        [
            {
                "name": item,
                "narration": "old words",
                "qty": 5,
                "unit": "Pcs",
                "price": 1,
            },
        ],
    )
    _bill(
        erp_client,
        vendor,
        po,
        [{"name": item, "narration": "old words", "qty": 5, "price": 1}],
    )

    resp = _rpc(
        erp_client,
        "savePO",
        [
            {
                "existingPoNumber": po,
                "vendor": vendor,
                "items": [
                    {
                        "name": item,
                        "narration": "new words",
                        "qty": 5,
                        "unit": "Pcs",
                        "price": 1,
                    }
                ],
            }
        ],
        mutation=True,
    ).get_json()
    assert resp["success"] is True
    assert "Warning" not in resp["message"], resp["message"]
    assert _po_by_number(erp_client, po)["status"] == "Completed"


def test_deleting_a_po_says_which_bills_still_name_it(erp_client):
    vendor, item = _unique_name("DelMsgVendor"), _unique_name("DelMsgItem")
    po = _po(erp_client, vendor, [{"name": item, "qty": 5, "unit": "Pcs", "price": 1}])
    _bill(erp_client, vendor, po, [{"name": item, "qty": 5, "price": 1}])

    body = _rpc(erp_client, "deletePO", [po], mutation=True).get_json()
    assert body["success"] is True
    assert "1 line(s) on 1 bill(s) still name this PO" in body["message"]
    assert "Direct" in body["message"]


def test_a_labor_bill_can_be_saved_again_after_its_process_is_renamed(erp_client):
    payload = {
        "processName": _unique_name("Labor Process"),
        "lotPrefix": lot_prefix(),
        "outputItemName": _unique_name("Labor Output"),
        "sequence": 1,
        "isFinalStage": False,
        "active": True,
        "remarks": "",
        "processType": "",
        "primaryColorAxis": "",
        "components": [],
        "colorLinks": [],
    }
    process = _rpc(erp_client, "saveProcess", [payload], mutation=True).get_json()
    assert process["success"] is True, process["message"]
    number = _unique_name("LABOR")
    vendor = _unique_name("Labor Vendor")

    def line(process_name):
        return {"processName": process_name, "qty": 2, "price": 5}

    first = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "billType": "LABOR",
                "vendor": vendor,
                "billNumber": number,
                "billDate": "01/01/2026",
                "items": [line(payload["processName"])],
            }
        ],
        mutation=True,
    ).get_json()
    assert first["success"] is True, first["message"]

    renamed = _unique_name("Renamed Labor Process")
    edit = {
        **payload,
        "processId": process["data"]["processId"],
        "processName": renamed,
    }
    assert (
        _rpc(erp_client, "saveProcess", [edit], mutation=True).get_json()["success"]
        is True
    )

    listed = _rpc(erp_client, "getBillData").get_json()["data"]
    bill = next(b for b in listed if b["billNumber"] == number)
    assert bill["items"][0]["processName"] == renamed

    again = _rpc(
        erp_client,
        "saveBill",
        [
            {
                "billType": "LABOR",
                "vendor": vendor,
                "billNumber": number,
                "existingBillNumber": number,
                "existingVendor": vendor,
                "billDate": "01/01/2026",
                "items": [line(bill["items"][0]["processName"])],
            }
        ],
        mutation=True,
    ).get_json()
    assert again["success"] is True, again["message"]
