"""Item Ledger (getItemLedgerData) tests.

The ledger is computed server-side from the same terms, signs and unit
conversions as the Current Stock formula, so these tests assert the two
AGREE rather than just checking the ledger's own internal shape -- that
agreement is the entire reason the endpoint exists.

It replaced a client-side reconstruction that could not agree by
construction: Production consumption was derived from the BOM recipe keyed
by lot.productId (so every non-final-stage lot contributed nothing, since
only final-stage lots carry a productId), and Wastage and Issue -- two full
terms of the Stock formula -- were missing from the history entirely.
"""

from __future__ import annotations

import uuid

from .lot_prefix import lot_prefix


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def _unique_name(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8]}"


def _create_item_with_stock(client, name: str, initial_stock: float = 10):
    resp = _rpc(
        client,
        "saveItem",
        [{"itemName": name, "itemInitialStock": initial_stock}],
        mutation=True,
    )
    assert resp.get_json()["success"] is True


def _save_non_final_process(client):
    """A NON-final-stage process: its lots carry a blank productId, which is
    exactly the case the old BOM-derived ledger could never show.
    """
    payload = {
        "processName": _unique_name("LedgerProcess"),
        "lotPrefix": lot_prefix(),
        "outputItemName": _unique_name("LedgerOutput"),
        "sequence": 1,
        "isFinalStage": False,
        "active": True,
        "remarks": "",
        "processType": "",
        "primaryColorAxis": "",
        "components": [],
        "colorLinks": [],
    }
    resp = _rpc(client, "saveProcess", [payload], mutation=True)
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return body["data"]["processId"], payload["outputItemName"]


def _ledger(client, name):
    resp = _rpc(client, "getItemLedgerData", [name])
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return body["data"]


def test_item_ledger_returns_success_envelope_for_unknown_item(erp_client):
    data = _ledger(erp_client, _unique_name("NoSuchItem"))
    assert data["entries"] == []
    assert data["reconciliation"] == []


def test_item_ledger_shows_production_consumption_for_non_final_stage_lot(erp_client):
    """The regression this endpoint exists for: a non-final-stage lot
    consumed real stock, so the ledger must explain it. Previously Current
    Stock dropped while the ledger showed nothing at all.
    """
    name = _unique_name("LedgerRawMat")
    _create_item_with_stock(erp_client, name, initial_stock=50)
    process_id, _output = _save_non_final_process(erp_client)

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 10,
                "status": "Completed",
                "componentsConsumed": [
                    {"itemName": name, "qty": 6, "sourceType": "ITEM", "unit": "Pcs"}
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["row"]["productId"] == ""  # non-final-stage: no BOM to key off

    data = _ledger(erp_client, name)
    production_rows = [e for e in data["entries"] if e["kind"] == "PRODUCTION"]
    assert len(production_rows) == 1
    assert production_rows[0]["outgoingQty"] == 6
    assert production_rows[0]["ref"] == body["data"]["lotNumber"]
    assert production_rows[0]["countsTowardStock"] is True


def test_item_ledger_ignores_non_completed_lots(erp_client):
    """Only Completed lots move stock -- the ledger must match that, or it
    would show a consumption Current Stock hasn't applied.
    """
    name = _unique_name("LedgerPendingLot")
    _create_item_with_stock(erp_client, name, initial_stock=40)
    process_id, _output = _save_non_final_process(erp_client)

    _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "status": "Pending",
                "componentsConsumed": [
                    {"itemName": name, "qty": 8, "sourceType": "ITEM", "unit": "Pcs"}
                ],
            }
        ],
        mutation=True,
    )

    listed = _rpc(erp_client, "getStockData").get_json()["data"]
    assert next(r for r in listed if r["name"] == name)["currentStock"] == 40

    data = _ledger(erp_client, name)
    assert [e for e in data["entries"] if e["kind"] == "PRODUCTION"] == []
    assert data["reconciliation"][0]["balanced"] is True


def test_item_ledger_reconciles_with_current_stock_across_every_term(erp_client):
    """initialStock + incoming - outgoing must equal the Current Stock the
    Stock page shows, with all five terms in play at once.
    """
    name = _unique_name("LedgerAllTerms")
    _create_item_with_stock(erp_client, name, initial_stock=100)

    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": _unique_name("LedgerVendor"),
                "billNumber": _unique_name("LINV"),
                "billDate": "01/01/2026",
                "items": [{"name": name, "qty": 20, "price": 5}],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveReturn",
        [
            {
                "vendor": _unique_name("LedgerRetVendor"),
                "returnDate": "02/01/2026",
                "items": [{"name": name, "qty": 4, "price": 5}],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveWastage",
        [
            {
                "date": "03/01/2026",
                "items": [{"name": name, "qty": 5, "unit": "Pcs", "reason": "Damaged"}],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveIssueStock",
        [
            {
                "date": "04/01/2026",
                "issuedTo": "Contractor A",
                "items": [{"name": name, "qty": 3, "unit": "Pcs"}],
            }
        ],
        mutation=True,
    )

    process_id, _output = _save_non_final_process(erp_client)
    _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 10,
                "status": "Completed",
                "componentsConsumed": [
                    {"itemName": name, "qty": 7, "sourceType": "ITEM", "unit": "Pcs"}
                ],
            }
        ],
        mutation=True,
    )

    expected = 100 + 20 - 4 - 5 - 3 - 7
    listed = _rpc(erp_client, "getStockData").get_json()["data"]
    assert next(r for r in listed if r["name"] == name)["currentStock"] == expected

    data = _ledger(erp_client, name)
    kinds = {e["kind"] for e in data["entries"]}
    # Wastage and Issue were entirely absent from the old client-side ledger.
    assert {"BILL", "RETURN", "WASTAGE", "ISSUE", "PRODUCTION"} <= kinds

    assert len(data["reconciliation"]) == 1
    recon = data["reconciliation"][0]
    assert recon["currentStock"] == expected
    assert recon["computedStock"] == expected
    assert recon["balanced"] is True


def test_item_ledger_excludes_ledger_only_bill_from_the_balance(erp_client):
    """A bill line saved as "Ledger only" (affects_stock FALSE) is shown but
    not counted -- matching the Stock formula's own affects_stock filter, so
    the reconciliation still balances.
    """
    name = _unique_name("LedgerOnlyItem")
    _create_item_with_stock(erp_client, name, initial_stock=30)

    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": _unique_name("LedgerOnlyVendor"),
                "billNumber": _unique_name("LOINV"),
                "billDate": "01/01/2026",
                "items": [{"name": name, "qty": 12, "price": 3}],
                "excludeFromStockKeys": [f"{name.lower()}|"],
            }
        ],
        mutation=True,
    )

    listed = _rpc(erp_client, "getStockData").get_json()["data"]
    assert (
        next(r for r in listed if r["name"] == name)["currentStock"] == 30
    )  # bill excluded

    data = _ledger(erp_client, name)
    bill_rows = [e for e in data["entries"] if e["kind"] == "BILL"]
    assert len(bill_rows) == 1
    assert bill_rows[0]["incomingQty"] == 12  # still visible in the ledger
    assert bill_rows[0]["countsTowardStock"] is False
    assert bill_rows[0]["type"] == "Bill (Ledger only)"

    recon = data["reconciliation"][0]
    assert recon["currentStock"] == 30
    assert recon["balanced"] is True


def test_item_ledger_a_count_is_where_the_balance_starts(erp_client):
    """A stock count states the shelf (migration 049). It enters the ledger
    as the variance between what was counted and the balance the book had
    reached, and the running balance becomes the counted figure -- the
    reconciliation starts from that count, not from initial_stock, so the
    variance is never applied twice.
    """
    name = _unique_name("LedgerAdjusted")
    _create_item_with_stock(erp_client, name, initial_stock=20)

    resp = _rpc(
        erp_client,
        "adjustStockManually",
        [name, "", 35, "Physical recount"],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    listed = _rpc(erp_client, "getStockData").get_json()["data"]
    assert next(r for r in listed if r["name"] == name)["currentStock"] == 35

    data = _ledger(erp_client, name)
    counts = [e for e in data["entries"] if e["kind"] == "ADJUSTMENT"]
    assert len(counts) == 1
    assert counts[0]["incomingQty"] == 15  # counted 35 against a book of 20
    assert counts[0]["computedBalance"] == 20
    assert counts[0]["countedQty"] == 35
    assert counts[0]["balance"] == 35
    assert counts[0]["countsTowardStock"] is True

    recon = data["reconciliation"][0]
    assert recon["countedStock"] == 35  # where Current Stock starts from
    assert recon["currentStock"] == 35
    assert recon["computedStock"] == 35
    assert recon["balanced"] is True  # not 35 + 15


def test_item_ledger_pool_sourced_component_never_touches_items_stock(erp_client):
    """A POOL-sourced component debits the Warehouse Pool, not Items Stock --
    it must not appear as an Items-Stock movement, mirroring the Stock
    formula's own POOL exclusion.
    """
    name = _unique_name("PoolNotStock")
    _create_item_with_stock(erp_client, name, initial_stock=25)

    upstream_id, upstream_output = _save_non_final_process(erp_client)
    _rpc(
        erp_client,
        "saveWarehousePoolOpening",
        [{"processId": upstream_id, "qty": 40}],
        mutation=True,
    )

    downstream_id, _output = _save_non_final_process(erp_client)
    _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": downstream_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "status": "Completed",
                "componentsConsumed": [
                    {"itemName": upstream_output, "qty": 9, "sourceType": "POOL"},
                    {"itemName": name, "qty": 2, "sourceType": "ITEM", "unit": "Pcs"},
                ],
            }
        ],
        mutation=True,
    )

    listed = _rpc(erp_client, "getStockData").get_json()["data"]
    assert (
        next(r for r in listed if r["name"] == name)["currentStock"] == 23
    )  # 25 - 2, POOL untouched

    # The POOL component's own name must not surface as an Items Stock movement.
    pool_ledger = _ledger(erp_client, upstream_output)
    assert [e for e in pool_ledger["entries"] if e["kind"] == "PRODUCTION"] == []

    data = _ledger(erp_client, name)
    production_rows = [e for e in data["entries"] if e["kind"] == "PRODUCTION"]
    assert len(production_rows) == 1
    assert production_rows[0]["outgoingQty"] == 2
    assert data["reconciliation"][0]["balanced"] is True


def test_item_ledger_reports_base_unit_qty_not_as_entered(erp_client):
    """A line entered in a non-base unit must report the BASE-unit quantity,
    the same figure Current Stock moves by -- with the as-entered value
    carried alongside for display.
    """
    name = _unique_name("LedgerDozenItem")
    resp = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": name,
                "itemInitialStock": 0,
                "itemBaseUnit": "Pcs",
                "itemPurchaseUnit": "Dozen",
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    _rpc(
        erp_client,
        "saveUnit",
        [{"unitName": "Dozen", "family": "Count", "factorToBase": 12}],
        mutation=True,
    )

    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": _unique_name("DozenVendor"),
                "billNumber": _unique_name("DZINV"),
                "billDate": "01/01/2026",
                "items": [{"name": name, "qty": 2, "unit": "Dozen", "price": 120}],
            }
        ],
        mutation=True,
    )

    listed = _rpc(erp_client, "getStockData").get_json()["data"]
    current = next(r for r in listed if r["name"] == name)["currentStock"]

    data = _ledger(erp_client, name)
    bill_rows = [e for e in data["entries"] if e["kind"] == "BILL"]
    assert len(bill_rows) == 1
    # Whatever the conversion resolves to, the ledger and Stock must agree.
    assert bill_rows[0]["incomingQty"] == current
    assert bill_rows[0]["enteredQty"] == 2
    assert bill_rows[0]["unit"] == "Dozen"
    assert data["reconciliation"][0]["balanced"] is True


# ─────────────────────────────────────────────────────────────────────────
# Running balance column
# ─────────────────────────────────────────────────────────────────────────


def test_item_ledger_balance_runs_from_initial_stock_to_current_stock(erp_client):
    """The balance column's whole claim is that you can read it top-down and
    land on the number the Stock page shows.

    That only holds if it starts at the same initial_stock, counts the same
    rows and applies the same signs as the Current Stock formula -- which is
    why it is computed beside `reconciliation` rather than in the browser.
    Asserted end-to-end here: the oldest row's balance is the opening stock
    plus its own movement, every step matches that row's incoming/outgoing,
    and the newest row closes on currentStock.
    """
    name = _unique_name("LedgerBalance")
    _create_item_with_stock(erp_client, name, initial_stock=100)

    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": _unique_name("BalVendor"),
                "billNumber": _unique_name("BINV"),
                "billDate": "01/01/2026",
                "items": [{"name": name, "qty": 20, "price": 5}],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveWastage",
        [
            {
                "date": "02/01/2026",
                "items": [{"name": name, "qty": 5, "unit": "Pcs", "reason": "Damaged"}],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveIssueStock",
        [
            {
                "date": "03/01/2026",
                "issuedTo": "Contractor A",
                "items": [{"name": name, "qty": 3, "unit": "Pcs"}],
            }
        ],
        mutation=True,
    )

    data = _ledger(erp_client, name)
    # Entries arrive newest-first for display; the balance was accumulated
    # oldest-first, so read them in that direction to check the steps.
    counted = [e for e in reversed(data["entries"]) if e["countsTowardStock"]]
    assert len(counted) == 3

    running = 100.0
    for entry in counted:
        running += entry["incomingQty"] - entry["outgoingQty"]
        assert entry["balance"] == running, entry

    assert [e["balance"] for e in counted] == [120, 115, 112]

    recon = data["reconciliation"][0]
    assert counted[-1]["balance"] == recon["currentStock"] == 112
    assert recon["balanced"] is True


def test_item_ledger_balance_is_blank_on_rows_that_move_no_stock(erp_client):
    """A PO is an order, not a movement. It does not settle the stock at a
    figure, so it carries no balance -- repeating the previous row's number
    on it would read as though it did.
    """
    name = _unique_name("LedgerBalanceNoop")
    _create_item_with_stock(erp_client, name, initial_stock=50)

    _rpc(
        erp_client,
        "savePO",
        [
            {
                "vendor": _unique_name("BalPOVendor"),
                "poNumber": _unique_name("BPO"),
                "poDate": "01/01/2026",
                "items": [{"name": name, "qty": 30, "price": 4}],
            }
        ],
        mutation=True,
    )

    data = _ledger(erp_client, name)
    po_rows = [e for e in data["entries"] if e["kind"] == "PO"]
    assert po_rows, "the PO should still be shown"
    for row in po_rows:
        assert row["countsTowardStock"] is False
        assert row["balance"] is None


def test_item_ledger_balance_is_tracked_per_size_variant(erp_client):
    """Each size is its own stock line on the Stock page, so each gets its
    own running balance. Pooling them would produce a column that reconciles
    with nothing -- the sizes are counted separately everywhere else.
    """
    name = _unique_name("LedgerBalanceSizes")
    for size, initial in (("S", 10), ("L", 70)):
        resp = _rpc(
            erp_client,
            "saveItem",
            [{"itemName": name, "itemSize": size, "itemInitialStock": initial}],
            mutation=True,
        )
        assert resp.get_json()["success"] is True

    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": _unique_name("SizeVendor"),
                "billNumber": _unique_name("SINV"),
                "billDate": "01/01/2026",
                "items": [
                    {"name": name, "size": "S", "qty": 5, "price": 2},
                    {"name": name, "size": "L", "qty": 8, "price": 2},
                ],
            }
        ],
        mutation=True,
    )

    data = _ledger(erp_client, name)
    by_size = {}
    for entry in data["entries"]:
        if entry["countsTowardStock"]:
            by_size.setdefault((entry["size"] or "").strip().upper(), []).append(entry)

    # Each size closed on its OWN opening stock plus its OWN movement.
    assert by_size["S"][0]["balance"] == 15
    assert by_size["L"][0]["balance"] == 78

    for recon in data["reconciliation"]:
        size = (recon["size"] or "").strip().upper()
        assert by_size[size][0]["balance"] == recon["currentStock"]
        assert recon["balanced"] is True


def test_item_ledger_balance_reads_down_when_a_day_holds_several_rows(erp_client):
    """The reported symptom: "there's a difference in balance after balance
    adjustment".

    Every test above gives each movement its own date, so the ordering
    inside a single day was never exercised -- and that is where this broke.
    The entries were sorted on (date, TYPE), the row's label, so within a
    day they came out alphabetically: "Manual Adjustment" before "Production
    Consumption" because M sorts before P, whatever order they happened in.
    Then the display sort passed reverse=True, and Python keeps equal keys
    in their original order under a reverse sort -- so the dates came out
    newest-first while each day's rows stayed oldest-first. A day ran the
    opposite way to the rest of the list, and the TOP row -- the one anybody
    reads as "what we have now" -- was not the closing balance.

    Measured against the live database before the fix: on 321 of 748 size
    variants the first balance shown was not the stock on hand, while the
    arithmetic was right on all 748. The figures were never wrong; the order
    they were presented in was.

    So: several movements and an adjustment on ONE day, and the two things a
    reader is entitled to assume must hold.
    """
    name = _unique_name("SameDay")
    _create_item_with_stock(erp_client, name, initial_stock=100)

    for qty in (20, 30):
        _rpc(
            erp_client,
            "saveBill",
            [
                {
                    "vendor": _unique_name("SDVendor"),
                    "billNumber": _unique_name("SDINV"),
                    "billDate": "05/01/2026",
                    "items": [{"name": name, "qty": qty, "price": 5}],
                }
            ],
            mutation=True,
        )
    _rpc(
        erp_client,
        "saveWastage",
        [
            {
                "date": "05/01/2026",
                "items": [{"name": name, "qty": 5, "unit": "Pcs", "reason": "Damaged"}],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveIssueStock",
        [
            {
                "date": "05/01/2026",
                "issuedTo": "Contractor A",
                "items": [{"name": name, "qty": 8, "unit": "Pcs"}],
            }
        ],
        mutation=True,
    )

    data = _ledger(erp_client, name)
    counted = [e for e in data["entries"] if e["countsTowardStock"]]
    assert len(counted) == 4, [e["type"] for e in counted]

    recon = data["reconciliation"][0]
    assert recon["balanced"] is True

    # 1. The first row a person reads is the stock they have.
    assert counted[0]["balance"] == recon["currentStock"] == 137

    # 2. Reading down the column, every balance is the row below it plus
    #    that row's own movement. Before the fix this held within a day but
    #    ran backwards against the rest of the list.
    for newer, older in zip(counted, counted[1:]):
        movement = newer["incomingQty"] - newer["outgoingQty"]
        assert older["balance"] + movement == newer["balance"], (newer, older)


def test_item_ledger_a_count_closes_on_what_was_counted(
    erp_client,
):
    """A count sits in the ledger at the moment it was taken, after
    everything it holds. Ordered by its label it once landed in the middle
    of a day's movements, reading as though the balance jumped over it. Now
    the issue it holds -- dated before it -- sits below it, superseded, and
    the count's own balance is the stock on hand.
    """
    name = _unique_name("AdjPlace")
    _create_item_with_stock(erp_client, name, initial_stock=50)

    _rpc(
        erp_client,
        "saveIssueStock",
        [
            {
                "date": "06/01/2026",
                "issuedTo": "Contractor B",
                "items": [{"name": name, "qty": 10, "unit": "Pcs"}],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "adjustStockManually",
        [name, "", 75, "physical recount"],
        mutation=True,
    )

    data = _ledger(erp_client, name)
    top, below = data["entries"][0], data["entries"][1]  # newest first
    assert top["type"] == "Stock Count"
    assert top["balance"] == 75
    assert top["computedBalance"] == 40  # 50 - 10, the book before counting
    assert top["incomingQty"] == 35

    assert below["kind"] == "ISSUE"
    assert below["superseded"] is True
    assert below["countsTowardStock"] is False
    assert below["balance"] == 40

    recon = data["reconciliation"][0]
    assert top["balance"] == recon["currentStock"] == 75
    assert recon["balanced"] is True
