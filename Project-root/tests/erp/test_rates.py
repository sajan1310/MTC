"""getItemRates -- the phone and tablet's Rates screen (asked 2026-12-06).

For Admin and Super Admin: every item with a rate on record, its vendors
compared by their latest purchase (newest bill or PO, the owner's choice),
the Items Master rate beside it, and every purchase with the date on the
document and the date it was entered. Rates read per the unit the item is
bought in. Labor bill lines, Rs 1 stock entries and cancelled POs are not
prices and stay out.
"""

from __future__ import annotations

import json
import re
import uuid

import pytest

import database


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def _ok(client, method, args, mutation=True):
    body = _rpc(client, method, args, mutation=mutation).get_json()
    assert body["success"] is True, body
    return body["data"]


def _unique(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8]}"


def _bill(client, vendor, item, date, price, unit="Pcs", qty=10):
    number = _unique("Bill")
    _ok(
        client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": number,
                "billDate": date,
                "items": [{"name": item, "qty": qty, "unit": unit, "price": price}],
            }
        ],
    )
    return number


def _po(client, vendor, item, date, price, unit="Pcs", qty=10):
    data = _ok(
        client,
        "savePO",
        [
            {
                "vendor": vendor,
                "poDate": date,
                "items": [{"name": item, "qty": qty, "unit": unit, "price": price}],
            }
        ],
    )
    return data["poNumber"]


def _rates(client):
    return _ok(client, "getItemRates", [], mutation=False)["items"]


def _rates_for(client, name):
    return next(i for i in _rates(client) if i["name"] == name)


def _today(erp_app):
    with erp_app.app_context():
        with database.get_conn() as (_conn, cur):
            cur.execute("SELECT to_char(CURRENT_DATE, 'DD/MM/YYYY')")
            return cur.fetchone()[0]


def test_vendors_are_compared_by_their_latest_purchase(erp_app, erp_admin_client):
    client = erp_admin_client
    item = _unique("Seat")
    a, b, c = _unique("Avon"), _unique("Bharat"), _unique("Chand")
    # C only ever quoted, in Items Master.
    _ok(
        client,
        "saveItem",
        [{"itemName": item, "vendors": json.dumps([{"vendor": c, "rate": 90}])}],
    )
    bill_a = _bill(client, a, item, "01/09/2026", 100)
    bill_b = _bill(client, b, item, "05/09/2026", 105)
    po_a = _po(client, a, item, "10/09/2026", 110)

    rates = _rates_for(client, item)

    # A's latest is its PO at 110, newer than its bill at 100, so B is cheaper.
    assert [v["vendor"] for v in rates["vendors"]] == [b, a, c]
    assert (rates["lowestVendor"], rates["lowestRate"]) == (b, 105)
    assert rates["unit"] == "Pcs"
    purchases = rates["purchases"]
    assert [(p["source"], p["number"], p["date"], p["rate"]) for p in purchases] == [
        ("po", po_a, "10/09/2026", 110),
        ("bill", bill_b, "05/09/2026", 105),
        ("bill", bill_a, "01/09/2026", 100),
    ]
    by_vendor = {v["vendor"]: v for v in rates["vendors"]}
    assert purchases[by_vendor[a]["latest"]]["number"] == po_a
    assert purchases[by_vendor[a]["previous"]]["number"] == bill_a
    assert by_vendor[a]["changePct"] == 10.0
    assert by_vendor[a]["purchaseCount"] == 2
    assert by_vendor[b]["previous"] is None and by_vendor[b]["changePct"] is None
    # The Items Master rate is shown beside a purchase, never instead of one.
    assert by_vendor[c]["latest"] is None
    assert by_vendor[c]["masterRate"] == 90
    assert by_vendor[b]["masterRate"] == 105
    # The newest purchase is A's, up 10% on A's one before.
    assert rates["lastChangePct"] == 10.0
    assert rates["lastPurchaseIso"] == "2026-09-10"


def test_every_purchase_carries_its_document_date_and_the_day_it_was_entered(
    erp_app, erp_admin_client
):
    item = _unique("Bell")
    _bill(erp_admin_client, _unique("Vendor"), item, "15/08/2026", 42)

    purchase = _rates_for(erp_admin_client, item)["purchases"][0]

    assert (purchase["date"], purchase["dateIso"]) == ("15/08/2026", "2026-08-15")
    assert purchase["enteredOn"] == _today(erp_app)
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", purchase["enteredIso"])
    assert (purchase["qty"], purchase["unit"], purchase["price"]) == (10, "Pcs", 42)


def test_rates_read_per_the_unit_the_item_is_bought_in(erp_admin_client):
    client = erp_admin_client
    gross = _unique("Gross")
    _ok(
        client,
        "saveUnit",
        [{"unitName": gross, "family": "Count", "factorToBase": 144}],
    )
    item = _unique("Spoke")
    _ok(client, "saveItem", [{"itemName": item, "itemBaseUnit": "Pcs"}])
    piece_vendor, gross_vendor = _unique("Pieces"), _unique("Gross")
    _po(client, piece_vendor, item, "01/09/2026", 0.7, unit="Pcs")
    # Saved last, so the item's Purchase Unit is the Gross (see
    # items_service._auto_extract_item).
    _bill(client, gross_vendor, item, "02/09/2026", 94, unit=gross)

    rates = _rates_for(client, item)

    assert (rates["unit"], rates["baseUnit"], rates["basePerUnit"]) == (
        gross,
        "Pcs",
        144,
    )
    by_vendor = {v["vendor"]: v for v in rates["vendors"]}
    gross_line = rates["purchases"][by_vendor[gross_vendor]["latest"]]
    piece_line = rates["purchases"][by_vendor[piece_vendor]["latest"]]
    assert gross_line["rate"] == pytest.approx(94)
    assert gross_line["ratePerBaseUnit"] == pytest.approx(94 / 144, abs=1e-6)
    # Rs 0.70 a piece is Rs 100.80 a Gross: dearer than Rs 94 a Gross.
    assert (piece_line["price"], piece_line["unit"]) == (0.7, "Pcs")
    assert piece_line["rate"] == pytest.approx(100.8)
    assert rates["lowestVendor"] == gross_vendor
    assert by_vendor[gross_vendor]["masterRate"] == pytest.approx(94)


def test_labour_lines_rs_1_stock_entries_and_cancelled_pos_are_not_rates(
    erp_app, erp_admin_client
):
    client = erp_admin_client
    item = _unique("Mudguard")
    stock_entry, cancelled, labour, real = (
        _unique("Transfer"),
        _unique("Cancelled"),
        _unique("Labour"),
        _unique("Real"),
    )
    _bill(client, stock_entry, item, "01/09/2026", 1)
    cancelled_po = _po(client, cancelled, item, "02/09/2026", 50)
    _ok(client, "closePO", [cancelled_po, "Cancelled"])
    labour_bill = _bill(client, labour, item, "03/09/2026", 40)
    with erp_app.app_context():
        with database.get_conn() as (_conn, cur):
            cur.execute(
                """UPDATE erp.bill_lines SET bill_type = 'LABOR'
                    WHERE header_id = (SELECT id FROM erp.bill_headers WHERE bill_number = %s)""",
                (labour_bill,),
            )
    real_bill = _bill(client, real, item, "04/09/2026", 60)

    rates = _rates_for(client, item)

    assert [p["number"] for p in rates["purchases"]] == [real_bill]
    assert (rates["lowestVendor"], rates["lowestRate"]) == (real, 60)
    vendors = {v["vendor"]: v for v in rates["vendors"]}
    # The Rs 1 left in Items Master by the stock entry isn't a quote either.
    assert stock_entry not in vendors
    # The others keep their Items Master rate, which never decides.
    assert vendors[cancelled]["latest"] is None
    assert vendors[labour]["latest"] is None


def test_an_item_only_quoted_shows_its_lowest_quote(erp_admin_client):
    item = _unique("Grip")
    cheap, dear = _unique("Cheap"), _unique("Dear")
    _ok(
        erp_admin_client,
        "saveItem",
        [
            {
                "itemName": item,
                "itemSize": "20 inch",
                "vendors": json.dumps(
                    [{"vendor": dear, "rate": 30}, {"vendor": cheap, "rate": 12}]
                ),
            }
        ],
    )

    rates = _rates_for(erp_admin_client, item)

    assert rates["size"] == "20 inch"
    assert rates["purchases"] == []
    assert rates["lowestRate"] is None and rates["lowestVendor"] == ""
    assert rates["lowestQuoteRate"] == 12
    assert [v["vendor"] for v in rates["vendors"]] == [cheap, dear]
    assert re.fullmatch(r"\d{2}/\d{2}/\d{4}", rates["masterSavedOn"])
    assert rates["lastPurchaseIso"] == ""


def test_an_item_without_any_rate_is_not_listed(erp_admin_client):
    item = _unique("Bare")
    _ok(erp_admin_client, "saveItem", [{"itemName": item}])
    assert item not in {i["name"] for i in _rates(erp_admin_client)}


def test_most_recently_bought_items_come_first(erp_admin_client):
    older, newer = _unique("Older"), _unique("Newer")
    vendor = _unique("Vendor")
    _bill(erp_admin_client, vendor, older, "01/01/2026", 5)
    _bill(erp_admin_client, vendor, newer, "02/01/2026", 5)
    names = [i["name"] for i in _rates(erp_admin_client)]
    assert names.index(newer) < names.index(older)


def test_only_admin_and_super_admin_may_read_rates(
    erp_client, erp_admin_client, erp_super_admin_client
):
    refused = _rpc(erp_client, "getItemRates")
    assert refused.status_code == 403
    assert refused.get_json()["success"] is False
    for client in (erp_admin_client, erp_super_admin_client):
        body = _rpc(client, "getItemRates").get_json()
        assert body["success"] is True
        assert isinstance(body["data"]["items"], list)
