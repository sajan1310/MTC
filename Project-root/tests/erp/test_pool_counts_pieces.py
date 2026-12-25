"""The Warehouse Pool counts pieces, whatever unit a bill is in and whatever
Base Unit Items Master has for a pool item's name.

Lots, pool counts and write-offs have no unit: they are pieces. A Labor bill
converted to the item's Base Unit instead, and it was the first Labor bill
that set it. After one of 5 Dozen the pool held 60, and from then on 24 pieces
billed came in as 2, a lot that used 36 took off 3, and saving that first bill
again turned its 60 into 5.
"""

from __future__ import annotations

import uuid
from datetime import date

import psycopg2.extras
import pytest

import database
from app.erp.services import audit_service, items_service

from .lot_prefix import lot_prefix


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def _ok(resp):
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return body


def _unique(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8]}"


@pytest.fixture
def dozen(erp_client):
    unit = _unique("Dozen")
    form = {"unitName": unit, "family": "Count", "factorToBase": 12}
    _ok(_rpc(erp_client, "saveUnit", [form], mutation=True))
    return unit


def _process(client, components=()):
    payload = {
        "processName": _unique("Painting"),
        "lotPrefix": lot_prefix(),
        "outputItemName": _unique("Painted Frame"),
        "sequence": 1,
        "isFinalStage": False,
        "active": True,
        "components": list(components),
        "colorLinks": [],
    }
    body = _ok(_rpc(client, "saveProcess", [payload], mutation=True))
    return {**payload, "processId": body["data"]["processId"]}


@pytest.fixture
def painting(erp_client):
    return _process(erp_client)


def _bill(client, process, qty, unit, price=120, **form):
    """Saves a Labor bill whose goods go into the pool; returns its form."""
    payload = {
        "billType": "LABOR",
        "addToPool": "1",
        "vendor": _unique("Guru"),
        "billNumber": _unique("BILL"),
        "billDate": date.today().strftime("%d/%m/%Y"),
        "items": [
            {
                "processName": process["processName"],
                "qty": qty,
                "unit": unit,
                "price": price,
            }
        ],
        **form,
    }
    _ok(_rpc(client, "saveBill", [payload], mutation=True))
    return payload


def _save_again(client, payload):
    edit = {
        **payload,
        "existingVendor": payload["vendor"],
        "existingBillNumber": payload["billNumber"],
    }
    _ok(_rpc(client, "saveBill", [edit], mutation=True))


def _in_pool(process) -> float:
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT available_qty FROM erp.warehouse_pool WHERE output_item_name = %s",
            (process["outputItemName"],),
        )
        row = cur.fetchone()
    return float(row[0]) if row else 0.0


def _item(client, name) -> dict:
    listed = _ok(_rpc(client, "getItemsData"))["data"]
    return next(i for i in listed if i["name"] == name)


def _save_item(client, name, base_unit, **form):
    form = {"itemName": name, "itemBaseUnit": base_unit, **form}
    return _rpc(client, "saveItem", [form], mutation=True).get_json()


def _lot(client, process, uses, qty, unit="Pcs"):
    """A Completed lot that takes `qty` of the pool item `uses`."""
    part = {
        "itemName": uses["outputItemName"],
        "qty": qty,
        "unit": unit,
        "sourceType": "POOL",
        "colorGroup": "COMMON",
    }
    form = {
        "processId": process["processId"],
        "assignedTo": "Worker A",
        "qty": 1,
        "status": "Completed",
        "componentsConsumed": [part],
    }
    return _ok(_rpc(client, "saveProduction", [form], mutation=True))


# ── A Labor bill ───────────────────────────────────────────────────────────


def test_the_first_labor_bill_registers_its_item_in_pieces(erp_client, dozen, painting):
    bill = _bill(erp_client, painting, 5, dozen, price=120)

    assert _in_pool(painting) == 60
    item = _item(erp_client, painting["outputItemName"])
    assert (item["baseUnit"], item["purchaseUnit"]) == ("Pcs", "Pcs")
    [vendor] = item["vendors"]
    assert (vendor["vendor"], vendor["rate"]) == (bill["vendor"], 10)
    assert vendor["ratePerBaseUnit"] == 10


def test_the_bills_after_it_count_as_it_did(erp_client, dozen, painting):
    first = _bill(erp_client, painting, 5, dozen)
    _bill(erp_client, painting, 24, "Pcs", price=10)
    assert _in_pool(painting) == 84
    _bill(erp_client, painting, 10, dozen)
    assert _in_pool(painting) == 204

    _save_again(erp_client, first)

    assert _in_pool(painting) == 204


def test_an_item_already_on_file_in_dozens_is_counted_in_pieces(
    erp_client, dozen, painting
):
    """What the first bill left behind before this was put right."""
    assert _save_item(erp_client, painting["outputItemName"], dozen)["success"]

    _bill(erp_client, painting, 24, "Pcs", price=10)
    assert _in_pool(painting) == 24
    _bill(erp_client, painting, 3, dozen)
    assert _in_pool(painting) == 60

    _lot(erp_client, _process(erp_client), painting, 36)
    assert _in_pool(painting) == 24
    done = _lot(erp_client, _process(erp_client), painting, 2, unit=dozen)
    assert _in_pool(painting) == 0
    assert "short" not in done["message"].lower()


def test_a_labor_bill_leaves_the_items_own_units_alone(erp_client, dozen, painting):
    name = painting["outputItemName"]
    assert _save_item(erp_client, name, "Pcs", itemPurchaseUnit=dozen)["success"]

    bill = _bill(erp_client, painting, 24, "Pcs", price=10)

    item = _item(erp_client, name)
    assert (item["baseUnit"], item["purchaseUnit"]) == ("Pcs", dozen)
    # Quoted per Purchase Unit, as every vendor rate in Items Master is.
    [vendor] = item["vendors"]
    assert (vendor["vendor"], vendor["rate"]) == (bill["vendor"], 120)
    assert vendor["ratePerBaseUnit"] == 10


def test_an_old_bill_that_counts_in_stock_stays_in_the_items_base_unit(
    erp_client, dozen, painting
):
    """Bills saved before 14/10/2026 moved Items Stock, which does count in
    the item's Base Unit."""
    name = painting["outputItemName"]
    assert _save_item(erp_client, name, dozen)["success"]
    bill = _bill(erp_client, painting, 24, "Pcs", addToPool="0")
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.bill_lines SET affects_stock = TRUE WHERE item_name = %s",
            (name,),
        )

    _save_again(erp_client, bill)

    stock = _ok(_rpc(erp_client, "getStockData"))["data"]
    assert next(s for s in stock if s["name"] == name)["currentStock"] == 2


# ── Correcting the unit ────────────────────────────────────────────────────


def test_a_unit_a_labor_bill_set_can_be_corrected(erp_client, dozen, painting):
    name = painting["outputItemName"]
    _bill(erp_client, painting, 5, dozen)
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.items SET base_unit = %s, purchase_unit = %s WHERE item_name = %s",
            (dozen, dozen, name),
        )

    body = _save_item(erp_client, name, "Pcs", originalName=name)

    assert body["success"] is True, body["message"]
    assert _item(erp_client, name)["baseUnit"] == "Pcs"
    assert _in_pool(painting) == 60


def test_a_goods_bill_still_holds_the_unit(erp_client, dozen, painting):
    name = painting["outputItemName"]
    _bill(erp_client, painting, 5, "Pcs")
    goods = {
        "vendor": _unique("Heato"),
        "billNumber": _unique("BILL"),
        "billDate": date.today().strftime("%d/%m/%Y"),
        "items": [{"name": name, "qty": 2, "unit": "Pcs", "price": 900}],
    }
    _ok(_rpc(erp_client, "saveBill", [goods], mutation=True))

    assert _save_item(erp_client, name, dozen, originalName=name)["success"] is False


def test_the_refresh_from_items_master_labels_a_pool_line_in_pieces(
    erp_client, dozen, painting
):
    """A blank unit there is pieces; labelled Dozen, 36 would become 432."""
    _bill(erp_client, painting, 60, "Pcs")
    _lot(erp_client, _process(erp_client), painting, 36, unit="")
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.items SET base_unit = %s WHERE item_name = %s",
            (dozen, painting["outputItemName"]),
        )

    _ok(_rpc(erp_client, "refreshProductionComponentsFromItemsMaster", [], True))

    lots = _ok(_rpc(erp_client, "getProductionData"))["data"]
    [part] = [
        c
        for lot in lots
        for c in lot["componentsConsumed"]
        if c["itemName"] == painting["outputItemName"]
    ]
    assert (part["qty"], part["unit"]) == (36, "Pcs")
    _bill(erp_client, painting, 1, "Pcs")
    assert _in_pool(painting) == 25


# ── By weight ──────────────────────────────────────────────────────────────


def test_a_weight_becomes_pieces_by_the_weight_of_one(erp_client):
    units = {
        "pcs": {"unitName": "Pcs", "family": "Count", "factorToBase": 1},
        "dozen": {"unitName": "Dozen", "family": "Count", "factorToBase": 12},
        "kg": {"unitName": "Kg", "family": "Weight", "factorToBase": 1000},
    }

    def weight_of(base_unit, weight):
        info = {"baseUnit": base_unit, "weightPerBaseUnit": weight}
        return items_service.pool_unit_info({"frame|": info}, units, "Frame")

    assert weight_of("Pcs", 500)["weightPerBaseUnit"] == 500
    assert weight_of("Dozen", 6000)["weightPerBaseUnit"] == 500
    assert weight_of("Kg", 5)["weightPerBaseUnit"] == 0
    assert items_service.pool_unit_info({}, units, "Frame") == {
        "baseUnit": "Pcs",
        "purchaseUnit": "Pcs",
        "weightPerBaseUnit": 0,
    }


# ── Finding the bills that went in wrongly ─────────────────────────────────


def _stale(name) -> list:
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        conn,
        cur,
    ):
        cur.execute(audit_service._SNAPSHOT_SQL)
        found, errors = audit_service.compute_findings(cur)
        conn.rollback()
    assert errors == []
    return [
        f for f in found if f["check"] == "stored_base_qty_stale" and f["item"] == name
    ]


def test_the_audit_names_a_bill_the_pool_still_counts_in_dozens(erp_client, painting):
    name = painting["outputItemName"]
    bill = _bill(erp_client, painting, 24, "Pcs", price=10)
    assert _stale(name) == []
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.bill_lines SET base_qty = 2 WHERE item_name = %s", (name,)
        )

    [finding] = _stale(name)

    assert "The Warehouse Pool counts the saved figure: 2 Pcs" in finding["detail"]
    assert "today's conversion gives 24" in finding["detail"]
    assert "save it again" in finding["detail"]
    assert bill["billNumber"] in finding["refs"][0]

    _save_again(erp_client, bill)
    assert _stale(name) == []
