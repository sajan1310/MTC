"""Production RPC tests, ported behavior from Apps_Script/module_production.js
-- the capstone of Phase 3 manufacturing.

Also proves three "activates automatically" cascades/guards that were
already-shipped guarded stubs before this round: a Contractor rename
reaching production.assigned_to and a Contractor delete blocked by a
Production reference (contractors_service), and a BOM Product delete
blocked by a Production reference (bom_service).
"""

from __future__ import annotations

import uuid

import database
from app.erp.services import bom_service

from .lot_prefix import lot_prefix


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def _unique_name(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8]}"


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


def _seed_pool(client, process_id, qty, color=""):
    resp = _rpc(
        client,
        "saveWarehousePoolOpening",
        [{"processId": process_id, "qty": qty, "color": color}],
        mutation=True,
    )
    assert resp.get_json()["success"] is True


def _make_color_process(client):
    """One upstream process with 2 pool colors -> exactly one Color Axis on
    the downstream process that consumes it (colors_by_item length 2)."""
    upstream_payload, upstream_id = _save_process(client)
    _seed_pool(client, upstream_id, 10, color="Black")
    _seed_pool(client, upstream_id, 10, color="Blue")
    downstream_payload, downstream_id = _save_process(
        client,
        components=[
            {
                "itemName": upstream_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
        ],
    )
    return upstream_payload, upstream_id, downstream_payload, downstream_id


def _item_component(item_name="RawMat", qty=1):
    return {"itemName": item_name, "qty": qty, "sourceType": "ITEM"}


def _get_bom_token(erp_app, erp_client) -> str:
    with erp_app.app_context():
        bom_service.set_bom_password("test-only-bom-password")
    resp = _rpc(erp_client, "verifyBOMAccess", ["test-only-bom-password"])
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return body["data"]["token"]


def test_get_production_data_returns_success_envelope(erp_client):
    resp = _rpc(erp_client, "getProductionData")
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["success"] is True
    assert isinstance(body["data"], list)


def test_save_production_requires_process(erp_client):
    resp = _rpc(
        erp_client, "saveProduction", [{"assignedTo": "Someone"}], mutation=True
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "Process must be selected" in body["message"]


def test_save_production_requires_assigned_to(erp_client):
    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client, "saveProduction", [{"processId": process_id}], mutation=True
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "Contractor (Assigned To) is required" in body["message"]


def test_save_production_process_not_found(erp_client):
    resp = _rpc(
        erp_client,
        "saveProduction",
        [{"processId": "PRC-999999", "assignedTo": "X"}],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "was not found" in body["message"]


def test_save_production_no_color_process_requires_component(erp_client):
    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "At least one component consumed" in body["message"]


def test_save_production_no_color_process_allows_zero_qty(erp_client):
    """Zero and negative quantities are both allowed -- a lot can be logged
    as a correction/reversal (e.g. a prior over-count) without editing
    history, mirroring adjust_stock_manually/adjust_warehouse_pool_manually.
    """
    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 0,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert match["qty"] == 0


def test_save_production_no_color_process_allows_negative_qty(erp_client):
    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": -3,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert match["qty"] == -3


def test_save_production_output_item_name_defaults_to_process(erp_client):
    """Omitting outputItemName (the pre-existing behavior every other test
    here relies on) still stamps the process's own Output Item Name."""
    payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["row"]["outputItemName"] == payload["outputItemName"]


def test_save_production_output_item_name_can_be_customized_per_lot(erp_client):
    """A lot can be logged under a custom Output Item Name (e.g. a rework
    or variant run) without touching the process's own default -- see
    save_production's output_item_name resolution."""
    payload, process_id = _save_process(erp_client)
    custom_name = _unique_name("ReworkVariant")

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
                "outputItemName": custom_name,
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["row"]["outputItemName"] == custom_name

    # The process itself is untouched -- a second, un-customized lot still
    # gets the process's own default.
    other_resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 3,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    assert (
        other_resp.get_json()["data"]["row"]["outputItemName"]
        == payload["outputItemName"]
    )

    process_after = _rpc(erp_client, "getProcessData").get_json()["data"]
    match_process = next(p for p in process_after if p["processId"] == process_id)
    assert match_process["outputItemName"] == payload["outputItemName"]


def test_save_production_output_item_name_override_persists_through_edit(erp_client):
    _payload, process_id = _save_process(erp_client)
    custom_name = _unique_name("ReworkVariant")

    created = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
                "outputItemName": custom_name,
            }
        ],
        mutation=True,
    ).get_json()
    row_idx = created["data"]["row"]["rowIdx"]

    edited = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "rowIdx": row_idx,
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 6,
                "componentsConsumed": [_item_component()],
                "outputItemName": custom_name,
            }
        ],
        mutation=True,
    ).get_json()
    assert edited["success"] is True, edited["message"]
    assert edited["data"]["row"]["outputItemName"] == custom_name
    assert edited["data"]["row"]["qty"] == 6


def test_save_production_color_breakdown_rejects_unknown_color(erp_client):
    *_ignored, down_id = _make_color_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [{"color": "Purple", "qty": 5}],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "not a configured color sub-group" in body["message"]


def test_save_production_color_breakdown_custom_subgroup_exempt(erp_client):
    *_ignored, down_id = _make_color_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [
                    {"color": "SpecialBatch", "qty": 5, "isCustom": True}
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True


def test_save_production_color_breakdown_keeps_lowercase_common_component(erp_client):
    """A componentsConsumed row's colorGroup of "common" (lowercase) is just
    as much the COMMON sentinel as the canonical "COMMON" spelling this
    save's own blank-defaulting writes -- a case-sensitive compare (the
    pre-fix `colorGroup == _COLOR_GROUP_COMMON`) would silently drop it out
    of clean_components entirely once a colorBreakdown is present (a real
    consumption never written, understating Warehouse Pool Pass 2's debit
    for it). Ports GAS e37529e's isCommonColorGroup fix.
    """
    *_ignored, down_id = _make_color_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [{"color": "Black", "qty": 5}],
                "componentsConsumed": [
                    {
                        "itemName": "RawMat",
                        "qty": 1,
                        "sourceType": "ITEM",
                        "colorGroup": "common",
                    },
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    fresh_row = body["data"]["row"]
    assert any(c["itemName"] == "RawMat" for c in fresh_row["componentsConsumed"])


def test_save_production_custom_color_auto_registers_into_color_master(erp_client):
    """A brand-new color the operator types via "+ Add Custom Sub-Group"
    is auto-registered into Color Master, so it's available everywhere
    else Color Master feeds a picker instead of staying invisible outside
    this one process's own logged history.
    """
    *_ignored, down_id = _make_color_process(erp_client)
    custom_color = _unique_name("AutoRegisteredColor")

    colors_before = _rpc(erp_client, "getColors").get_json()["data"]
    assert not any(c["name"] == custom_color for c in colors_before)

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [{"color": custom_color, "qty": 5, "isCustom": True}],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    colors_after = _rpc(erp_client, "getColors").get_json()["data"]
    assert any(c["name"] == custom_color for c in colors_after)


def test_save_production_color_breakdown_allows_zero_qty(erp_client):
    """A color-breakdown lot's total may legitimately be zero (an explicit
    zero-output record, or a correction) -- only a checklist with no color
    rows at all is rejected, not a zero total.
    """
    *_ignored, down_id = _make_color_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [
                    {"color": "SpecialBatch", "qty": 0, "isCustom": True}
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert match["qty"] == 0


def test_save_production_allows_zero_and_negative_component_consumption(erp_client):
    """Zero and negative consumption are both allowed -- e.g. a correction/
    reversal lot that credits stock/pool back, mirroring the output qty's
    own zero/negative handling.
    """
    _payload, process_id = _save_process(erp_client)
    reversal_item = _unique_name("ReversalComponent")
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [
                    {"itemName": reversal_item, "qty": -2, "sourceType": "ITEM"}
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert match["componentsConsumed"][0]["qty"] == -2


def test_color_rename_cascades_into_production_and_warehouse_pool(erp_client):
    """tags_service._rename_color_everywhere's Production/Warehouse Pool
    targets: a real gap found by an Apps-Script-parity audit (deferred
    since Phase 1a's own comment said "Production/Warehouse Pool don't
    exist yet" -- both now do). Proves the rename reaches production's
    color (comma-joined display string) and color_breakdown (the
    authoritative JSON array), and that it also triggers an immediate
    Warehouse Pool recalculation rather than leaving the bucket keyed on
    the old name until some unrelated write happens to rebuild it.
    """
    old_color = _unique_name("OldProdColor")
    new_color = _unique_name("NewProdColor")
    _rpc(erp_client, "saveColor", [{"name": old_color}], mutation=True)

    payload, process_id = _save_process(erp_client)
    _seed_pool(erp_client, process_id, 10, color=old_color)

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [{"color": old_color, "qty": 5, "isCustom": True}],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    lot_number = body["data"]["lotNumber"]

    rename = _rpc(
        erp_client,
        "saveColor",
        [{"name": new_color, "originalName": old_color}],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == lot_number)
    assert match["color"] == new_color
    assert match["colorBreakdown"][0]["color"] == new_color

    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    own_buckets = [b for b in pool if b["outputItemName"] == payload["outputItemName"]]
    assert not any(
        b["color"] == old_color for b in own_buckets
    )  # old key gone, not left stale
    assert any(
        b["color"] == new_color for b in own_buckets
    )  # recalculated immediately under the new key


def test_item_rename_cascades_into_production_components_consumed(erp_client):
    """items_service._propagate_item_identity_change's Production target
    (backfill_production_consumed_item_refs): an ITEM-sourced component row
    referencing a renamed Item Master row must repoint, matching
    module_production.js's backfillProductionConsumedItemRefs.
    """
    old_item = _unique_name("OldProdItem")
    new_item = _unique_name("NewProdItem")
    _rpc(erp_client, "saveItem", [{"itemName": old_item}], mutation=True)

    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component(item_name=old_item)],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    lot_number = body["data"]["lotNumber"]

    rename = _rpc(
        erp_client,
        "saveItem",
        [{"itemName": new_item, "originalName": old_item, "originalSize": ""}],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == lot_number)
    assert match["componentsConsumed"][0]["itemName"] == new_item


def test_item_rename_does_not_touch_pool_sourced_production_component(erp_client):
    """A POOL-sourced component's itemName is a different identity space
    (an upstream process's Output Item Name), not an Items Master item --
    must never repoint even on a coincidental name+size match, matching
    module_production.js's sourceType guard.
    """
    upstream_payload, upstream_id, downstream_payload, downstream_id = (
        _make_color_process(erp_client)
    )
    pool_item_name = upstream_payload["outputItemName"]

    # An unrelated Items Master row that happens to share the pool's output
    # item name -- renaming *this* must not touch the POOL component below.
    _rpc(erp_client, "saveItem", [{"itemName": pool_item_name}], mutation=True)

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": downstream_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [{"color": "Black", "qty": 5, "isCustom": True}],
                "componentsConsumed": [
                    {
                        "itemName": pool_item_name,
                        "qty": 1,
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
    lot_number = body["data"]["lotNumber"]

    renamed_item = _unique_name("RenamedUnrelatedItem")
    rename = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": renamed_item,
                "originalName": pool_item_name,
                "originalSize": "",
            }
        ],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == lot_number)
    assert match["componentsConsumed"][0]["itemName"] == pool_item_name


def test_save_production_primary_axis_qty_summation_excludes_other_axis(erp_client):
    frame_payload, frame_id = _save_process(erp_client)
    _seed_pool(erp_client, frame_id, 10, color="Black")
    _seed_pool(erp_client, frame_id, 10, color="Blue")

    rim_payload, rim_id = _save_process(erp_client)
    _seed_pool(erp_client, rim_id, 10, color="Red")
    _seed_pool(erp_client, rim_id, 10, color="Green")

    axis_label = frame_payload["outputItemName"]
    _down_payload, down_id = _save_process(
        erp_client,
        primaryColorAxis=axis_label,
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
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "primaryColorAxis": axis_label,
                "colorBreakdown": [
                    {"color": "Black", "qty": 4},
                    {"color": "Blue", "qty": 6},
                    {"color": "Red", "qty": 100},
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert (
        match["qty"] == 10
    )  # Red (100) excluded -- not on the Primary Axis, not custom

    axes_data = _rpc(erp_client, "getProcessColorAxes", [down_id]).get_json()["data"]
    assert axes_data["primaryColorAxis"] == axis_label


def test_save_production_process_cannot_change_on_edit(erp_client):
    _p1, id1 = _save_process(erp_client)
    _p2, id2 = _save_process(erp_client)

    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": id1,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert create["success"] is True
    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row = next(r for r in listed if r["lotNumber"] == create["data"]["lotNumber"])

    edit = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "rowIdx": row["rowIdx"],
                "processId": id2,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = edit.get_json()
    assert body["success"] is False
    assert "cannot be changed" in body["message"]


def test_save_production_lot_number_scoped_per_prefix(erp_client):
    payload, process_id = _save_process(erp_client)
    prefix = payload["lotPrefix"]

    first = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    second = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()

    assert first["data"]["lotNumber"].startswith(f"LOT-{prefix}-")
    assert first["data"]["lotNumber"] != second["data"]["lotNumber"]


def test_save_production_returns_fresh_row_for_in_place_patch(erp_client):
    payload, process_id = _save_process(erp_client)

    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert create["success"] is True
    fresh_row = create["data"]["row"]
    assert fresh_row["lotNumber"] == create["data"]["lotNumber"]
    assert fresh_row["processId"] == process_id
    assert fresh_row["qty"] == 5

    edit = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "rowIdx": fresh_row["rowIdx"],
                "processId": process_id,
                "assignedTo": "Worker B",
                "qty": 9,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    edited_row = edit["data"]["row"]
    assert edited_row["rowIdx"] == fresh_row["rowIdx"]
    assert edited_row["qty"] == 9
    assert edited_row["assignedTo"] == "Worker B"


def test_save_production_contractor_payable_computed_from_rate(erp_client):
    process_type = _unique_name("RateType")
    _payload, process_id = _save_process(erp_client, processType=process_type)
    contractor = _unique_name("RateWorker")
    # _save_process's default outputItemName has no recognized size
    # substring, so contractors_service._get_size_from_output_item_name
    # resolves it to 'General' -- the rate must be keyed there to match.
    _rpc(
        erp_client,
        "saveContractorRate",
        [
            {
                "contractorName": contractor,
                "processType": process_type,
                "size": "General",
                "ratePerUnit": 15,
            }
        ],
        mutation=True,
    )

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": contractor,
                "qty": 4,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert match["contractorRate"] == 15
    assert match["contractorPayable"] == 60  # 15 rate * 4 qty


def test_save_production_contractor_payable_defaults_zero_without_rate(erp_client):
    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": _unique_name("NoRateContractor"),
                "qty": 4,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert match["contractorPayable"] == 0


def test_save_production_extra_charge_adds_per_unit_amount_to_rate(erp_client):
    process_type = _unique_name("ExtraChargeType")
    _payload, process_id = _save_process(erp_client, processType=process_type)
    contractor = _unique_name("ExtraChargeWorker")
    service_type = _unique_name("MountingService")

    _rpc(
        erp_client,
        "saveContractorRate",
        [
            {
                "contractorName": contractor,
                "processType": process_type,
                "size": "General",
                "ratePerUnit": 15,
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveContractorServiceCharge",
        [
            {
                "contractorName": contractor,
                "serviceType": service_type,
                "chargeAmount": 50,
            }
        ],
        mutation=True,
    )

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": contractor,
                "qty": 4,
                "extraChargeType": service_type,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert match["extraChargeType"] == service_type
    assert match["extraChargeAmount"] == 50
    assert match["contractorPayable"] == 260  # (15 rate + 50 extra per unit) * 4 qty


def test_save_production_unrecognized_extra_charge_type_contributes_zero(erp_client):
    process_type = _unique_name("UnknownChargeType")
    _payload, process_id = _save_process(erp_client, processType=process_type)
    contractor = _unique_name("UnknownChargeWorker")
    _rpc(
        erp_client,
        "saveContractorRate",
        [
            {
                "contractorName": contractor,
                "processType": process_type,
                "size": "General",
                "ratePerUnit": 15,
            }
        ],
        mutation=True,
    )

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": contractor,
                "qty": 4,
                "extraChargeType": _unique_name("NeverConfiguredService"),
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert match["extraChargeAmount"] == 0
    assert (
        match["contractorPayable"] == 60
    )  # 15 rate * 4 qty, extra charge not found so 0


def test_save_production_warns_non_blocking_on_insufficient_pool(erp_client):
    upstream_payload, upstream_id = _save_process(erp_client)
    _downstream_payload, down_id = _save_process(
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
                        "qty": 3,
                        "sourceType": "POOL",
                        "colorGroup": "COMMON",
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True  # non-blocking
    assert "Warning" in body["message"]
    assert "Warehouse Pool" in body["message"]


def test_save_production_pending_lot_skips_pool_availability_check(erp_client):
    """The pool-availability check only runs when this save will leave the
    lot Completed -- a Pending save must never produce a misleading "pool
    will go negative" warning for a lot that isn't finished yet.
    """
    upstream_payload, upstream_id = _save_process(erp_client)
    _downstream_payload, down_id = _save_process(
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
                "status": "Pending",
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 3,
                        "sourceType": "POOL",
                        "colorGroup": "COMMON",
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert "Warning" not in body["message"]


def test_completed_lot_credits_pool_and_debits_stock(erp_client):
    stock_item = _unique_name("ProdStockItem")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": stock_item, "itemInitialStock": 50}],
        mutation=True,
    )

    payload, process_id = _save_process(erp_client)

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
                    {
                        "itemName": stock_item,
                        "qty": 6,
                        "sourceType": "ITEM",
                        "unit": "Pcs",
                    }
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True

    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    match = next(b for b in pool if b["outputItemName"] == payload["outputItemName"])
    assert match["availableQty"] == 10

    stock = _rpc(erp_client, "getStockData").get_json()["data"]
    stock_match = next(r for r in stock if r["name"] == stock_item)
    assert (
        stock_match["currentStock"] == 44
    )  # 50 initial - 6 consumed by the Completed lot


def test_save_production_merges_duplicate_item_component_lines(erp_client):
    stock_item = _unique_name("DupStockItem")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": stock_item, "itemInitialStock": 50}],
        mutation=True,
    )

    _, process_id = _save_process(erp_client)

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
                    {
                        "itemName": stock_item,
                        "qty": 4,
                        "sourceType": "ITEM",
                        "unit": "Pcs",
                    },
                    {
                        "itemName": stock_item,
                        "qty": 2,
                        "sourceType": "ITEM",
                        "unit": "Pcs",
                    },
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True

    # The two duplicate lines are merged (4 + 2 = 6), not written -- and
    # therefore consumed -- as two separate entries.
    assert len(body["data"]["row"]["componentsConsumed"]) == 1
    assert body["data"]["row"]["componentsConsumed"][0]["qty"] == 6

    stock = _rpc(erp_client, "getStockData").get_json()["data"]
    stock_match = next(r for r in stock if r["name"] == stock_item)
    assert (
        stock_match["currentStock"] == 44
    )  # 50 initial - 6 consumed, not 50 - 4 - 2 twice-counted


def test_save_production_rejects_same_item_from_both_stock_and_pool(erp_client):
    shared_name = _unique_name("SharedMaterial")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": shared_name, "itemInitialStock": 50}],
        mutation=True,
    )

    _, process_id = _save_process(erp_client)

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
                    {
                        "itemName": shared_name,
                        "qty": 6,
                        "sourceType": "ITEM",
                        "unit": "Pcs",
                    },
                    {"itemName": shared_name, "qty": 6, "sourceType": "POOL"},
                ],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "Stock" in body["message"] and "Warehouse Pool" in body["message"]

    # Nothing was written -- Stock is unaffected by the rejected save.
    stock = _rpc(erp_client, "getStockData").get_json()["data"]
    stock_match = next(r for r in stock if r["name"] == shared_name)
    assert stock_match["currentStock"] == 50


def test_uncompleting_lot_reverses_pool_and_stock(erp_client):
    stock_item = _unique_name("ReverseStockItem")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": stock_item, "itemInitialStock": 50}],
        mutation=True,
    )

    payload, process_id = _save_process(erp_client)

    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 10,
                "status": "Completed",
                "componentsConsumed": [
                    {
                        "itemName": stock_item,
                        "qty": 6,
                        "sourceType": "ITEM",
                        "unit": "Pcs",
                    }
                ],
            }
        ],
        mutation=True,
    ).get_json()
    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row = next(r for r in listed if r["lotNumber"] == create["data"]["lotNumber"])

    update = _rpc(
        erp_client,
        "updateProductionStatus",
        [row["rowIdx"], row["qty"], "Pending"],
        mutation=True,
    )
    assert update.get_json()["success"] is True

    pool = _rpc(erp_client, "getWarehousePoolData").get_json()["data"]
    assert not any(b["outputItemName"] == payload["outputItemName"] for b in pool)

    stock = _rpc(erp_client, "getStockData").get_json()["data"]
    stock_match = next(r for r in stock if r["name"] == stock_item)
    assert stock_match["currentStock"] == 50  # fully reversed


def test_update_production_status_enforces_enum(erp_client):
    _payload, process_id = _save_process(erp_client)
    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row = next(r for r in listed if r["lotNumber"] == create["data"]["lotNumber"])

    resp = _rpc(
        erp_client,
        "updateProductionStatus",
        [row["rowIdx"], row["qty"], "NotARealStatus"],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "Invalid status" in body["message"]


def test_save_production_enforces_status_enum(erp_client):
    """saveProduction must reject an off-list status for the same reason
    updateProductionStatus always has. Everything that decides whether a
    lot's material movements happen at all keys off lower(status) ==
    'completed' (warehouse_service Pass 1/2, stock_service), so a status
    outside the four options isn't a cosmetic label problem: the lot saves,
    shows a status the UI can't even select, and silently never credits the
    Warehouse Pool nor debits Stock.
    """
    _payload, process_id = _save_process(erp_client)

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "status": "Complete",  # near-miss of the real "Completed"
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "Invalid status" in body["message"]

    # ...and nothing was written for it.
    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    assert all(r["status"] != "Complete" for r in listed)


def test_save_production_accepts_every_valid_status(erp_client):
    _payload, process_id = _save_process(erp_client)
    for status in ("Pending", "In Progress", "Completed", "Cancelled"):
        body = _rpc(
            erp_client,
            "saveProduction",
            [
                {
                    "processId": process_id,
                    "assignedTo": "Worker A",
                    "qty": 1,
                    "status": status,
                    "componentsConsumed": [_item_component()],
                }
            ],
            mutation=True,
        ).get_json()
        assert body["success"] is True, f"{status}: {body['message']}"


def test_update_production_status_rechecks_pool_on_entering_completed(erp_client):
    upstream_payload, upstream_id = _save_process(erp_client)
    _seed_pool(erp_client, upstream_id, 5)

    _downstream_payload, downstream_id = _save_process(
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

    # Sufficient pool (5 available) at save time -- lot stays Pending, no warning.
    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": downstream_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "status": "Pending",
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 5,
                        "sourceType": "POOL",
                        "colorGroup": "COMMON",
                    }
                ],
            }
        ],
        mutation=True,
    ).get_json()
    assert "Warning" not in create["message"]

    # Drain the pool via a second, unrelated Completed lot before completing the first.
    _drain_downstream_payload, drain_downstream_id = _save_process(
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
    _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": drain_downstream_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "status": "Completed",
                "componentsConsumed": [
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 5,
                        "sourceType": "POOL",
                        "colorGroup": "COMMON",
                    }
                ],
            }
        ],
        mutation=True,
    )

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row = next(r for r in listed if r["lotNumber"] == create["data"]["lotNumber"])

    update = _rpc(
        erp_client,
        "updateProductionStatus",
        [row["rowIdx"], row["qty"], "Completed"],
        mutation=True,
    )
    body = update.get_json()
    assert body["success"] is True
    assert "Warning" in body["message"]


def test_delete_production_optimistic_check(erp_client):
    _payload, process_id = _save_process(erp_client)
    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row = next(r for r in listed if r["lotNumber"] == create["data"]["lotNumber"])

    mismatch = _rpc(
        erp_client,
        "deleteProduction",
        [row["rowIdx"], row["productId"], 999],
        mutation=True,
    )
    body = mismatch.get_json()
    assert body["success"] is False
    assert "Data mismatch" in body["message"]

    success = _rpc(
        erp_client,
        "deleteProduction",
        [row["rowIdx"], row["productId"], row["qty"]],
        mutation=True,
    )
    assert success.get_json()["success"] is True

    remaining = _rpc(erp_client, "getProductionData").get_json()["data"]
    assert not any(r["rowIdx"] == row["rowIdx"] for r in remaining)


def test_delete_production_pool_credit_removal_warning(erp_client):
    upstream_payload, upstream_id = _save_process(erp_client)

    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": upstream_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "status": "Completed",
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row = next(r for r in listed if r["lotNumber"] == create["data"]["lotNumber"])

    _downstream_payload, downstream_id = _save_process(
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
                    {
                        "itemName": upstream_payload["outputItemName"],
                        "qty": 5,
                        "sourceType": "POOL",
                        "colorGroup": "COMMON",
                    }
                ],
            }
        ],
        mutation=True,
    )

    resp = _rpc(erp_client, "deleteProduction", [row["rowIdx"]], mutation=True)
    body = resp.get_json()
    assert body["success"] is True
    assert "negative" in body["message"]


def test_delete_production_bulk_skip_and_report(erp_client):
    _payload, process_id = _save_process(erp_client)
    a = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    b = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row_a = next(r for r in listed if r["lotNumber"] == a["data"]["lotNumber"])
    row_b = next(r for r in listed if r["lotNumber"] == b["data"]["lotNumber"])

    resp = _rpc(
        erp_client,
        "deleteProductionBulk",
        [
            [row_a["rowIdx"], row_b["rowIdx"]],
            [
                {
                    "rowIdx": row_a["rowIdx"],
                    "expectedProductId": row_a["productId"],
                    "expectedQty": 999,
                },
                {
                    "rowIdx": row_b["rowIdx"],
                    "expectedProductId": row_b["productId"],
                    "expectedQty": row_b["qty"],
                },
            ],
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert "Deleted 1" in body["message"]
    assert "Skipped 1" in body["message"]

    remaining = _rpc(erp_client, "getProductionData").get_json()["data"]
    remaining_ids = {r["rowIdx"] for r in remaining}
    assert row_a["rowIdx"] in remaining_ids
    assert row_b["rowIdx"] not in remaining_ids


def test_save_production_sheet_independent_of_components_consumed(erp_client):
    _payload, process_id = _save_process(erp_client)
    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row = next(r for r in listed if r["lotNumber"] == create["data"]["lotNumber"])

    resp = _rpc(
        erp_client,
        "saveProductionSheet",
        [
            row["rowIdx"],
            row["productId"],
            row["qty"],
            [
                {
                    "itemName": "SheetOnlyPart",
                    "size": "M",
                    "narration": "n",
                    "color": "Red",
                    "requiredQty": 3,
                }
            ],
            "printout remark",
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert body["data"]["customComponents"][0]["itemName"] == "SheetOnlyPart"

    refreshed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row2 = next(r for r in refreshed if r["rowIdx"] == row["rowIdx"])
    assert row2["sheetRemarks"] == "printout remark"
    assert row2["componentsConsumed"][0]["itemName"] == "RawMat"  # untouched


def _lot_with_customized_sheet(erp_client):
    """A lot whose Production Sheet was saved with its own edits -- the
    state LOT-FTD033-0008 was in when a component added to the lot never
    reached its sheet."""
    _payload, process_id = _save_process(erp_client)
    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row = next(r for r in listed if r["lotNumber"] == create["data"]["lotNumber"])
    saved = _rpc(
        erp_client,
        "saveProductionSheet",
        [
            row["rowIdx"],
            row["productId"],
            row["qty"],
            [
                {
                    "itemName": "RawMat",
                    "size": "",
                    "narration": "",
                    "color": "",
                    "requiredQty": 7,
                }
            ],
            "printout remark",
        ],
        mutation=True,
    ).get_json()
    assert saved["success"] is True
    return process_id, row


def _edit_lot(erp_client, process_id, row, components, **overrides):
    payload = {
        "rowIdx": row["rowIdx"],
        "processId": process_id,
        "assignedTo": "Worker A",
        "qty": 5,
        "componentsConsumed": components,
    }
    payload.update(overrides)
    body = _rpc(erp_client, "saveProduction", [payload], mutation=True).get_json()
    assert body["success"] is True, body["message"]
    return body


def test_changing_a_lots_components_shows_on_its_customized_sheet(erp_client):
    """Any change to what a lot consumes reaches its Production Sheet: the
    sheet's saved copy is dropped, so the sheet shows the lot again. The
    sheet's own remarks survive, and the save says what happened."""
    process_id, row = _lot_with_customized_sheet(erp_client)

    edited = _edit_lot(
        erp_client,
        process_id,
        row,
        [_item_component(), _item_component("NewPart", qty=2)],
    )

    assert edited["data"]["row"]["customComponents"] == []
    assert "Production Sheet now shows these changes" in edited["message"]
    assert [c["itemName"] for c in edited["data"]["row"]["componentsConsumed"]] == [
        "RawMat",
        "NewPart",
    ]

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    fresh = next(r for r in listed if r["rowIdx"] == row["rowIdx"])
    assert fresh["customComponents"] == []
    assert fresh["sheetRemarks"] == "printout remark"


def test_a_changed_quantity_also_reaches_the_customized_sheet(erp_client):
    process_id, row = _lot_with_customized_sheet(erp_client)
    edited = _edit_lot(erp_client, process_id, row, [_item_component(qty=4)])
    assert edited["data"]["row"]["customComponents"] == []


def test_an_edit_that_leaves_the_components_alone_keeps_the_sheet(erp_client):
    """Status, remarks, contractor -- and a narration, which Items Master
    re-derives on every save -- are not changes to what the lot consumes, so
    the sheet's own edits stay."""
    process_id, row = _lot_with_customized_sheet(erp_client)

    edited = _edit_lot(
        erp_client,
        process_id,
        row,
        [dict(_item_component(), narration="retyped note")],
        remarks="checked by QC",
        assignedTo="Worker B",
    )

    custom = edited["data"]["row"]["customComponents"]
    assert [(c["itemName"], c["requiredQty"]) for c in custom] == [("RawMat", 7)]
    assert "Production Sheet" not in edited["message"]


def test_contractor_rename_cascades_into_production_assigned_to(erp_client):
    old_name = _unique_name("OldProdContractor")
    new_name = _unique_name("NewProdContractor")
    _rpc(erp_client, "saveContractor", [{"contractorName": old_name}], mutation=True)

    _payload, process_id = _save_process(erp_client)
    create = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": old_name,
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()

    rename = _rpc(
        erp_client,
        "saveContractor",
        [{"contractorName": new_name, "originalContractorName": old_name}],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    row = next(r for r in listed if r["lotNumber"] == create["data"]["lotNumber"])
    assert row["assignedTo"] == new_name


def test_contractor_delete_blocked_by_production_reference(erp_client):
    contractor = _unique_name("BlockedProdContractor")
    _rpc(erp_client, "saveContractor", [{"contractorName": contractor}], mutation=True)

    _payload, process_id = _save_process(erp_client)
    _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": contractor,
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )

    resp = _rpc(erp_client, "deleteContractor", [contractor], mutation=True)
    body = resp.get_json()
    assert body["success"] is False
    assert "Production" in body["message"]


def test_bom_product_delete_blocked_by_production_reference(erp_app, erp_client):
    token = _get_bom_token(erp_app, erp_client)
    product_name = _unique_name("ProdBlockedBomProduct")
    create_bom = _rpc(
        erp_client,
        "saveBOM",
        [
            {
                "productName": product_name,
                "components": [
                    {"itemName": _unique_name("BomItem"), "qtyPerProduct": 1}
                ],
            },
            token,
        ],
        mutation=True,
    )
    product_id = create_bom.get_json()["data"]["productId"]

    _payload, process_id = _save_process(erp_client, isFinalStage=True)
    _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "productId": product_id,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )

    resp = _rpc(erp_client, "deleteBOM", [product_id, token], mutation=True)
    body = resp.get_json()
    assert body["success"] is False


# ── Items Master narration/unit sync (GAS 8e473db) ──────────────────────
# save_production/save_production_sheet stamp each component's narration
# fresh from Items Master at every save (_with_master_narration), and
# refreshProductionComponentsFromItemsMaster catches up every
# already-logged lot in one pass.


def test_save_production_stamps_narration_from_items_master(erp_client):
    item = _unique_name("NarrationStampItem")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": item, "itemNarration": "Master narration"}],
        mutation=True,
    )

    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component(item_name=item)],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    lot_number = body["data"]["lotNumber"]

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == lot_number)
    assert match["componentsConsumed"][0]["narration"] == "Master narration"


def test_save_production_leaves_narration_when_items_master_has_none(erp_client):
    """An item with no Items Master narration (or unknown to Items Master
    entirely) must not have its component narration touched -- see
    _with_master_narration's non-blank-wins semantics.
    """
    item = _unique_name("NoNarrationItem")

    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component(item_name=item)],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    lot_number = body["data"]["lotNumber"]

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == lot_number)
    assert match["componentsConsumed"][0]["narration"] == ""


def test_refresh_production_components_from_items_master_backfills_stale_lot(
    erp_client,
):
    """A lot logged BEFORE an item's Items Master narration/casing was
    corrected keeps its stale stored data until explicitly refreshed --
    this RPC is that one-off catch-up pass.
    """
    original_name = _unique_name("stalecaseitem")
    _rpc(erp_client, "saveItem", [{"itemName": original_name}], mutation=True)

    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component(item_name=original_name)],
            }
        ],
        mutation=True,
    )
    lot_number = resp.get_json()["data"]["lotNumber"]

    # Corrected AFTER the lot was logged -- casing fix + narration added.
    corrected_name = original_name.upper()
    _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": corrected_name,
                "itemNarration": "Corrected desc",
                "originalName": original_name,
                "originalSize": "",
            }
        ],
        mutation=True,
    )

    # Still stale before the refresh runs.
    before = next(
        r
        for r in _rpc(erp_client, "getProductionData").get_json()["data"]
        if r["lotNumber"] == lot_number
    )
    assert before["componentsConsumed"][0]["narration"] == ""

    refresh = _rpc(
        erp_client, "refreshProductionComponentsFromItemsMaster", mutation=True
    )
    refresh_body = refresh.get_json()
    assert refresh_body["success"] is True, refresh_body["message"]
    assert refresh_body["data"]["fieldsUpdated"] > 0

    after = next(
        r
        for r in _rpc(erp_client, "getProductionData").get_json()["data"]
        if r["lotNumber"] == lot_number
    )
    assert after["componentsConsumed"][0]["itemName"] == corrected_name
    assert after["componentsConsumed"][0]["narration"] == "Corrected desc"


def test_refresh_production_components_is_idempotent(erp_client):
    """A second run right after the first, with nothing changed in Items
    Master in between, must not touch the same lot again -- a component
    already fully in sync is left untouched.

    Note the first run is NOT expected to be a no-op here: unlike
    narration (stamped fresh on every save via _with_master_narration),
    `unit` is only ever stamped by this explicit refresh pass (see 3f34519
    -- save_production leaves a blank stored unit alone, since blank
    already means "this item's Base Unit" until refreshed to an explicit
    value). So a just-saved lot's blank unit legitimately gets touched
    once; idempotency means the SECOND run finds nothing left to do.
    """
    item = _unique_name("IdempotentRefreshItem")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": item, "itemNarration": "Stable desc"}],
        mutation=True,
    )

    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component(item_name=item)],
            }
        ],
        mutation=True,
    )
    lot_number = resp.get_json()["data"]["lotNumber"]

    first = _rpc(
        erp_client, "refreshProductionComponentsFromItemsMaster", mutation=True
    ).get_json()
    assert first["success"] is True

    second = _rpc(
        erp_client, "refreshProductionComponentsFromItemsMaster", mutation=True
    ).get_json()
    assert second["success"] is True
    assert not any(d.startswith(f"{lot_number}:") for d in second["data"]["details"])


def test_refresh_production_components_resyncs_pool_row_coincidentally_matching_an_item(
    erp_client,
):
    """Unlike the identity-rewriting rename cascade
    (backfill_production_consumed_item_refs, which must skip POOL rows
    since it repoints IDENTITY), this refresh is deliberately NOT
    sourceType-filtered: it only ever touches metadata (narration/unit/
    casing) for the SAME name+size, and a POOL row whose name happens to
    coincide with a real Items Master item is the same physical item --
    which is how the display layer already resolves it too.
    """
    upstream_payload, upstream_id, downstream_payload, downstream_id = (
        _make_color_process(erp_client)
    )
    pool_item_name = upstream_payload["outputItemName"]

    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": downstream_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [{"color": "Black", "qty": 5, "isCustom": True}],
                "componentsConsumed": [
                    {
                        "itemName": pool_item_name,
                        "qty": 1,
                        "sourceType": "POOL",
                        "colorGroup": "COMMON",
                    }
                ],
            }
        ],
        mutation=True,
    )
    lot_number = resp.get_json()["data"]["lotNumber"]

    # An Items Master row registered AFTER the lot, coincidentally sharing
    # the pool item's exact name+size, with a corrected casing + narration.
    recased_name = pool_item_name.upper()
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": recased_name, "itemNarration": "Pool metadata sync"}],
        mutation=True,
    )

    refresh = _rpc(
        erp_client, "refreshProductionComponentsFromItemsMaster", mutation=True
    )
    assert refresh.get_json()["success"] is True

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == lot_number)
    assert match["componentsConsumed"][0]["itemName"] == recased_name
    assert match["componentsConsumed"][0]["narration"] == "Pool metadata sync"


def test_lot_number_is_not_reused_after_a_lot_is_deleted(erp_client):
    """A deleted lot's number must stay retired.

    Deletes here are SOFT (deleted_at = NOW()), so the deleted row keeps
    sitting in erp.production holding its lot_number, and
    ix_erp_production_lot_number is non-unique. _generate_lot_number used
    to scan only live rows, so deleting the newest lot under a prefix
    rewound the sequence and handed the very next save that same number --
    two rows quoting one Lot Number on their printed sheets, work orders
    and audit messages, and two LIVE ones the moment the deleted lot is
    restored.
    """
    payload, process_id = _save_process(erp_client)
    prefix = payload["lotPrefix"]

    first = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert first["success"] is True, first["message"]
    first_lot = first["data"]["lotNumber"]
    assert first_lot.startswith(f"LOT-{prefix}-")

    deleted = _rpc(
        erp_client, "deleteProduction", [first["data"]["row"]["rowIdx"]], mutation=True
    ).get_json()
    assert deleted["success"] is True, deleted["message"]

    second = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 5,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert second["success"] is True, second["message"]
    assert second["data"]["lotNumber"] != first_lot


def test_lot_number_prefix_scan_does_not_bleed_between_similar_prefixes(erp_client):
    """The per-prefix scan filters in SQL (LIKE) now instead of pulling
    every lot in the table into Python, so it has to stay exact: one
    prefix must never absorb another's numbering just because one name is
    a prefix of the other.
    """
    _short_payload, short_id = _save_process(erp_client, lotPrefix="AB")
    _long_payload, long_id = _save_process(erp_client, lotPrefix="ABC")

    def _log(process_id):
        body = _rpc(
            erp_client,
            "saveProduction",
            [
                {
                    "processId": process_id,
                    "assignedTo": "Worker A",
                    "qty": 1,
                    "componentsConsumed": [_item_component()],
                }
            ],
            mutation=True,
        ).get_json()
        assert body["success"] is True, body["message"]
        return body["data"]["lotNumber"]

    assert _log(short_id) == "LOT-AB-0001"
    assert _log(short_id) == "LOT-AB-0002"
    # "ABC" must start its own sequence, not continue "AB"'s.
    assert _log(long_id) == "LOT-ABC-0001"
    # ...and "AB" must not have counted the ABC lot either.
    assert _log(short_id) == "LOT-AB-0003"


def test_save_production_accepts_a_lot_with_many_colors(erp_client):
    """`color` is a DERIVED summary joined from every colorBreakdown entry,
    and the Colors to Produce checklist actively encourages many colors per
    lot. At VARCHAR(1000) a colour-heavy lot blew past the column width and
    the whole save died on a raw "value too long for type character
    varying(1000)", which the RPC layer reports as the generic
    "Something went wrong on our end" -- the operator loses a fully
    filled-in form with nothing actionable to fix. See
    migrations/erp/034_widen_production_color_summary.sql.
    """
    _payload, process_id = _save_process(erp_client)
    colors = [f"Custom Colour Number {i:02d} Long Name" for i in range(40)]

    body = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [
                    {"color": c, "qty": 1, "isCustom": True, "countsTowardTotal": True}
                    for c in colors
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]

    listed = _rpc(erp_client, "getProductionData").get_json()["data"]
    match = next(r for r in listed if r["lotNumber"] == body["data"]["lotNumber"])
    assert match["qty"] == len(colors)
    assert len(match["colorBreakdown"]) == len(colors)
    # The summary is stored whole, not truncated to the old 1000-char cap.
    assert len(match["color"]) > 1000
    assert match["color"].startswith(colors[0])
    assert match["color"].endswith(colors[-1])


def test_save_production_history_only_color_process_reads_qty_from_breakdown(
    erp_client,
):
    """A process whose color mode comes ENTIRELY from its own Production
    history -- every recipe row COMMON, no POOL colors, no overrides, so
    baseColors is empty -- still renders a color checklist on the client
    (getProcessColorGroups unions logged colors), and the client DELETES
    the plain `qty` field whenever it shows that checklist.

    Before _compute_color_groups_with_overrides_for_process took
    logged_colors, the server disagreed: it saw no available color groups,
    took the no-color branch, and read the lot's quantity from the `qty`
    the client had just deleted. The lot was written with qty 0, blank
    color and no colorBreakdown -- silently, because zero is a legal
    quantity here (correction/reversal lots). Observed in the field as
    "entered 90 units, the lot logged 0".
    """
    _payload, process_id = _save_process(erp_client)

    # First lot establishes "Sunburst" as a logged color for this process
    # -- the only color signal it will ever have.
    seed = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [{"color": "Sunburst", "qty": 1, "isCustom": True}],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    assert seed.get_json()["success"] is True, seed.get_json()["message"]

    # The checklist the operator now sees offers that logged color.
    groups = _rpc(erp_client, "getProcessColorGroups", [process_id]).get_json()
    assert groups["success"] is True
    assert any(c.lower() == "sunburst" for c in groups["data"]), groups["data"]

    # ...and checking it submits colorBreakdown with NO `qty` key at all,
    # and isCustom false -- it is a real checklist row now, not a typed-in
    # custom sub-group.
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [
                    {
                        "color": "Sunburst",
                        "qty": 90,
                        "isCustom": False,
                        "countsTowardTotal": True,
                    }
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    row = body["data"]["row"]
    assert row["qty"] == 90, f"lot logged qty {row['qty']!r}, expected 90"
    assert row["color"] == "Sunburst"
    assert [c["color"] for c in row["colorBreakdown"]] == ["Sunburst"]


def test_save_production_logged_color_stays_valid_after_color_master_removal(
    erp_client,
):
    """The logged-colors union is unconditional, not just a fallback for a
    process with no colors of its own: a recipe-color-enabled process can
    also have logged a color that no longer resolves from Color Master.
    The checklist still offers it (logged colors are per-process history,
    not master lookups), so rejecting it here would fail the save outright
    with 'not a configured color sub-group' on a color the operator was
    shown and allowed to pick.
    """
    *_ignored, down_id = _make_color_process(erp_client)

    seeded = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [
                    {"color": "RetiredShade", "qty": 3, "isCustom": True}
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    assert seeded.get_json()["success"] is True, seeded.get_json()["message"]

    # Custom sub-groups are auto-registered into Color Master on save;
    # remove it again so the ONLY remaining evidence of this color is this
    # process's own logged history.
    colors = _rpc(erp_client, "getColors").get_json()["data"]
    assert any(str(c["name"]).strip().lower() == "retiredshade" for c in colors), colors
    deleted = _rpc(erp_client, "deleteColor", ["RetiredShade"], mutation=True)
    assert deleted.get_json()["success"] is True, deleted.get_json()["message"]

    # Checked alongside a real primary-axis color, exactly as the checklist
    # presents the two -- isCustom false, because by now "RetiredShade" is a
    # logged row on that checklist and not a freshly typed sub-group.
    resp = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "colorBreakdown": [
                    {
                        "color": "Black",
                        "qty": 7,
                        "isCustom": False,
                        "countsTowardTotal": True,
                    },
                    {
                        "color": "RetiredShade",
                        "qty": 7,
                        "isCustom": False,
                        "countsTowardTotal": False,
                    },
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]

    row = body["data"]["row"]
    assert [c["color"] for c in row["colorBreakdown"]] == ["Black", "RetiredShade"]
    # Only the primary axis counts toward the lot total; the point here is
    # simply that "RetiredShade" was not rejected out of the save.
    assert row["qty"] == 7


# ── Which group is Primary, as the operator picked it ─────────────────────
# The form sends the Primary radio's label AND its axis key. A label is not
# unique, and the form also offers a group the server has no axis for (the
# colours a sequence-1 process produces), so resolving by label alone saved
# a different total from the one the form showed.


def _own_output_process(client):
    """A sequence-1 shape: the process consumes a 2-colour pool rib -- the
    ONLY axis the server can resolve -- and produces frame colours of its
    own, which the Production form offers as a pickable group keyed
    "own:<output item>". Returns (frame_payload, frame_id, rib_axis_key).
    """
    rib_payload, rib_id = _save_process(client)
    _seed_pool(client, rib_id, 50, color="Blue")
    _seed_pool(client, rib_id, 50, color="Pink")
    frame_payload, frame_id = _save_process(
        client,
        components=[
            {
                "itemName": rib_payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
        ],
    )
    for color in ("Blue-White", "Pink-White"):
        body = _rpc(
            client, "includeWarehousePoolColor", [frame_id, color], mutation=True
        ).get_json()
        assert body["success"] is True, body["message"]
    axes = _rpc(client, "getProcessColorAxes", [frame_id]).get_json()["data"]["axes"]
    assert len(axes) == 1
    return frame_payload, frame_id, axes[0]["key"]


def _own_output_lot(frame_payload, rib_axis_key, **extra):
    own_key = "own:" + frame_payload["outputItemName"].lower()
    return {
        "assignedTo": "Worker A",
        "primaryColorAxis": frame_payload["outputItemName"],
        "colorBreakdown": [
            {
                "color": "Blue",
                "qty": 20,
                "isCustom": False,
                "countsTowardTotal": False,
                "axisKey": rib_axis_key,
            },
            {
                "color": "Blue-White",
                "qty": 20,
                "isCustom": False,
                "countsTowardTotal": True,
                "axisKey": own_key,
            },
        ],
        "componentsConsumed": [_item_component()],
        **extra,
    }


def test_save_production_own_output_group_as_primary_is_not_double_counted(
    erp_app, erp_client
):
    """The label-only payload older clients (and queued mobile outbox
    entries) send. The label names no real axis, which used to fall back to
    the rib axis -- counted by identity ON TOP of the frame rows: 20 frames
    saved as 40, and a contractor payable for 40.
    """
    frame_payload, frame_id, rib_axis_key = _own_output_process(erp_client)
    # A blank cell is the case the old fallback also wrote into, filling it
    # with the rib -- a choice the operator did not make.
    with erp_app.app_context(), database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.process_master SET primary_color_axis = '' WHERE lower(process_id) = lower(%s)",
            (frame_id,),
        )

    body = _rpc(
        erp_client,
        "saveProduction",
        [{"processId": frame_id, **_own_output_lot(frame_payload, rib_axis_key)}],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["row"]["qty"] == 20

    # Nothing was written back: the own-output group is not an axis the
    # process has, and the rib is not what the operator picked.
    axes_data = _rpc(erp_client, "getProcessColorAxes", [frame_id]).get_json()["data"]
    assert axes_data["savedPrimaryColorAxis"] == ""


def test_save_production_own_output_group_picked_by_key(erp_client):
    frame_payload, frame_id, rib_axis_key = _own_output_process(erp_client)
    lot = _own_output_lot(
        frame_payload,
        rib_axis_key,
        primaryColorAxisKey="own:" + frame_payload["outputItemName"].lower(),
    )

    body = _rpc(
        erp_client, "saveProduction", [{"processId": frame_id, **lot}], mutation=True
    ).get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["row"]["qty"] == 20


def test_save_production_own_output_group_needs_a_counting_row(erp_client):
    """Same guard the primary-axis branch applies: picking a group and
    checking nothing under it is not a deliberate zero."""
    frame_payload, frame_id, rib_axis_key = _own_output_process(erp_client)
    lot = _own_output_lot(frame_payload, rib_axis_key)
    lot["colorBreakdown"] = lot["colorBreakdown"][:1]  # only the rib row

    body = _rpc(
        erp_client, "saveProduction", [{"processId": frame_id, **lot}], mutation=True
    ).get_json()
    assert body["success"] is False
    assert frame_payload["outputItemName"] in body["message"], body["message"]


def test_save_production_primary_axis_key_picks_between_same_label_axes(
    erp_client,
):
    """A tag axis named after the pool item it sits beside carries the same
    label as that pool axis. The operator picks the SECOND group; its key
    says which, where the shared label resolved to the first."""
    frame_payload, frame_id = _save_process(erp_client)
    _seed_pool(erp_client, frame_id, 10, color="Black")
    _seed_pool(erp_client, frame_id, 10, color="Blue")
    label = frame_payload["outputItemName"]
    _down_payload, down_id = _save_process(
        erp_client,
        primaryColorAxis=label,
        components=[
            {
                "itemName": label,
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
            {
                "itemName": _unique_name("Sticker"),
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "Red",
                "colorAxis": label,
            },
            {
                "itemName": _unique_name("Sticker"),
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "Green",
                "colorAxis": label,
            },
        ],
    )
    axes = _rpc(erp_client, "getProcessColorAxes", [down_id]).get_json()["data"]["axes"]
    assert len(axes) == 2 and axes[0]["label"] == axes[1]["label"]
    first, picked = axes

    body = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "primaryColorAxis": picked["label"],
                "primaryColorAxisKey": picked["key"],
                "colorBreakdown": [
                    {
                        "color": first["colors"][0],
                        "qty": 4,
                        "countsTowardTotal": False,
                        "axisKey": first["key"],
                    },
                    {
                        "color": picked["colors"][0],
                        "qty": 10,
                        "countsTowardTotal": True,
                        "axisKey": picked["key"],
                    },
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["row"]["qty"] == 10


def test_save_production_primary_axis_key_still_writes_the_pick_back(erp_client):
    """Picking by key keeps the write-back: the process adopts the pick as
    its default, stored as the axis label the Process editor reads."""
    frame_payload, frame_id = _save_process(erp_client)
    _seed_pool(erp_client, frame_id, 10, color="Black")
    _seed_pool(erp_client, frame_id, 10, color="Blue")
    rim_payload, rim_id = _save_process(erp_client)
    _seed_pool(erp_client, rim_id, 10, color="Red")
    _seed_pool(erp_client, rim_id, 10, color="Green")
    frame, rim = frame_payload["outputItemName"], rim_payload["outputItemName"]
    _down_payload, down_id = _save_process(
        erp_client,
        primaryColorAxis=frame,
        components=[
            {
                "itemName": name,
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
            for name in (frame, rim)
        ],
    )

    body = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "primaryColorAxis": rim,
                "primaryColorAxisKey": "pool:" + rim.lower(),
                "colorBreakdown": [
                    {
                        "color": "Black",
                        "qty": 12,
                        "countsTowardTotal": False,
                        "axisKey": "pool:" + frame.lower(),
                    },
                    {
                        "color": "Red",
                        "qty": 12,
                        "countsTowardTotal": True,
                        "axisKey": "pool:" + rim.lower(),
                    },
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["row"]["qty"] == 12
    axes_data = _rpc(erp_client, "getProcessColorAxes", [down_id]).get_json()["data"]
    assert axes_data["savedPrimaryColorAxis"] == rim


# ── A saved lot keeps its rate ─────────────────────────────────────────────


def _set_rate(client, contractor, process_type, rate):
    body = _rpc(
        client,
        "saveContractorRate",
        [
            {
                "contractorName": contractor,
                "processType": process_type,
                "size": "General",
                "ratePerUnit": rate,
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]


def _set_extra_charge(client, contractor, service_type, amount):
    body = _rpc(
        client,
        "saveContractorServiceCharge",
        [
            {
                "contractorName": contractor,
                "serviceType": service_type,
                "chargeAmount": amount,
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]


def _lot_row(client, lot_number):
    listed = _rpc(client, "getProductionData").get_json()["data"]
    return next(r for r in listed if r["lotNumber"] == lot_number)


def _rated_lot(client, rate=10, **form):
    """A 4-unit lot saved at `rate`; None saves it with no card entry at all."""
    process_type = _unique_name("RateType")
    _payload, process_id = _save_process(client, processType=process_type)
    contractor = _unique_name("RateWorker")
    if rate is not None:
        _set_rate(client, contractor, process_type, rate)
    body = _rpc(
        client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": contractor,
                "qty": 4,
                "componentsConsumed": [_item_component()],
                **form,
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    row = _lot_row(client, body["data"]["lotNumber"])
    return process_id, process_type, contractor, row


def _resave(client, process_id, contractor, row, **overrides):
    overrides.setdefault("assignedTo", contractor)
    overrides.setdefault("qty", 4)
    _edit_lot(client, process_id, row, [_item_component()], **overrides)
    return _lot_row(client, row["lotNumber"])


def test_a_remarks_edit_leaves_the_saved_rate_alone_after_the_card_moves(erp_client):
    process_id, process_type, contractor, row = _rated_lot(erp_client)
    assert row["contractorPayable"] == 40

    _set_rate(erp_client, contractor, process_type, 15)
    saved = _resave(erp_client, process_id, contractor, row, remarks="checked")

    assert saved["remarks"] == "checked"
    assert saved["contractorRate"] == 10
    assert saved["contractorPayable"] == 40


def test_a_quantity_edit_recalculates_at_the_saved_rate(erp_client):
    process_id, process_type, contractor, row = _rated_lot(erp_client)

    _set_rate(erp_client, contractor, process_type, 15)
    saved = _resave(erp_client, process_id, contractor, row, qty=6)

    assert saved["contractorRate"] == 10
    assert saved["contractorPayable"] == 60


def test_a_saved_lot_keeps_its_rate_after_the_card_entry_is_removed(erp_client):
    process_id, process_type, contractor, row = _rated_lot(erp_client)

    gone = _rpc(
        erp_client,
        "deleteContractorRate",
        [contractor, process_type, "General"],
        mutation=True,
    ).get_json()
    assert gone["success"] is True, gone["message"]
    saved = _resave(erp_client, process_id, contractor, row)

    assert saved["contractorRate"] == 10
    assert saved["contractorPayable"] == 40


def test_a_different_contractor_takes_their_own_rate(erp_client):
    process_id, process_type, contractor, row = _rated_lot(erp_client)
    other = _unique_name("OtherWorker")
    _set_rate(erp_client, other, process_type, 7)

    saved = _resave(erp_client, process_id, other, row)

    assert saved["contractorRate"] == 7
    assert saved["contractorPayable"] == 28


def test_a_contractor_spelled_in_other_case_is_the_same_contractor(erp_client):
    process_id, process_type, contractor, row = _rated_lot(erp_client)

    _set_rate(erp_client, contractor, process_type, 15)
    saved = _resave(erp_client, process_id, contractor.upper(), row)

    assert saved["contractorRate"] == 10


def test_a_lot_holding_no_rate_takes_the_card_on_its_next_save(erp_client):
    process_id, process_type, contractor, row = _rated_lot(erp_client, rate=None)
    assert row["contractorPayable"] == 0

    _set_rate(erp_client, contractor, process_type, 12)
    saved = _resave(erp_client, process_id, contractor, row)

    assert saved["contractorRate"] == 12
    assert saved["contractorPayable"] == 48


def test_a_saved_lot_keeps_its_extra_charge_after_the_card_moves(erp_client):
    charge = _unique_name("Polish")
    process_type = _unique_name("RateType")
    _payload, process_id = _save_process(erp_client, processType=process_type)
    contractor = _unique_name("RateWorker")
    _set_rate(erp_client, contractor, process_type, 10)
    _set_extra_charge(erp_client, contractor, charge, 50)
    body = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": contractor,
                "qty": 4,
                "extraChargeType": charge,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    row = _lot_row(erp_client, body["data"]["lotNumber"])
    assert row["contractorPayable"] == 240  # (10 + 50) * 4

    _set_extra_charge(erp_client, contractor, charge, 80)
    kept = _resave(erp_client, process_id, contractor, row, extraChargeType=charge)
    assert kept["extraChargeAmount"] == 50
    assert kept["contractorPayable"] == 240

    dropped = _resave(erp_client, process_id, contractor, row, extraChargeType="")
    assert dropped["extraChargeAmount"] == 0
    assert dropped["contractorPayable"] == 40

    # Added back it is a new choice, so it is priced from today's card.
    added = _resave(erp_client, process_id, contractor, row, extraChargeType=charge)
    assert added["extraChargeAmount"] == 80
    assert added["contractorPayable"] == 360


# ── A lot's colours say what its quantity says ─────────────────────────────


def _two_axis_process(client):
    frame_payload, frame_id = _save_process(client)
    _seed_pool(client, frame_id, 50, color="Black")
    _seed_pool(client, frame_id, 50, color="Blue")
    rim_payload, rim_id = _save_process(client)
    _seed_pool(client, rim_id, 50, color="Red")
    _seed_pool(client, rim_id, 50, color="Green")
    axis_label = frame_payload["outputItemName"]
    _payload, down_id = _save_process(
        client,
        primaryColorAxis=axis_label,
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
    return down_id, axis_label


def test_a_lots_saved_colours_agree_with_its_quantity(erp_client):
    down_id, axis_label = _two_axis_process(erp_client)

    body = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "primaryColorAxis": axis_label,
                "colorBreakdown": [
                    {"color": "Black", "qty": 4, "countsTowardTotal": False},
                    {"color": "Blue", "qty": 6},
                    {"color": "Red", "qty": 100, "countsTowardTotal": True},
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]

    row = _lot_row(erp_client, body["data"]["lotNumber"])
    assert row["qty"] == 10
    assert {c["color"]: c["countsTowardTotal"] for c in row["colorBreakdown"]} == {
        "Black": True,
        "Blue": True,
        "Red": False,
    }
    assert row["balanceQty"] == 10


def test_a_row_off_the_primary_axis_keeps_no_allocation(erp_client):
    down_id, axis_label = _two_axis_process(erp_client)

    body = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "primaryColorAxis": axis_label,
                "colorBreakdown": [
                    {
                        "color": "Black",
                        "qty": 4,
                        "splits": [{"qty": 4, "axes": {"rim": "Red"}}],
                    },
                    {
                        "color": "Red",
                        "qty": 4,
                        "splits": [{"qty": 4, "axes": {"frame": "Black"}}],
                    },
                ],
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]

    row = _lot_row(erp_client, body["data"]["lotNumber"])
    by_colour = {c["color"]: c for c in row["colorBreakdown"]}
    assert "splits" not in by_colour["Red"]
    assert by_colour["Black"]["splits"] == [{"qty": 4, "axes": {"rim": "Red"}}]


# ── Deleting a lot warns only of what it can take back ─────────────────────


def _lot_of(client, process_id, qty, status):
    body = _rpc(
        client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "status": status,
                "qty": qty,
                "componentsConsumed": [_item_component()],
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    return _lot_row(client, body["data"]["lotNumber"])


def test_deleting_a_pending_lot_warns_of_nothing(erp_client):
    _payload, process_id = _save_process(erp_client)
    _seed_pool(erp_client, process_id, 3)
    row = _lot_of(erp_client, process_id, 10, "Pending")

    body = _rpc(
        erp_client, "deleteProduction", [row["rowIdx"]], mutation=True
    ).get_json()

    assert body["success"] is True, body["message"]
    assert "Warning" not in body["message"]


def test_bulk_deleting_pending_lots_warns_of_nothing(erp_client):
    _payload, process_id = _save_process(erp_client)
    _seed_pool(erp_client, process_id, 3)
    row = _lot_of(erp_client, process_id, 10, "Pending")

    body = _rpc(
        erp_client, "deleteProductionBulk", [[row["rowIdx"]]], mutation=True
    ).get_json()

    assert body["success"] is True, body["message"]
    assert "Warning" not in body["message"]


def _spent_downstream(client, payload, process_id, qty):
    """Another lot draws `qty` of `process_id`'s output from the pool."""
    _down_payload, down_id = _save_process(
        client,
        components=[
            {
                "itemName": payload["outputItemName"],
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
        ],
    )
    body = _rpc(
        client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "qty": qty,
                "componentsConsumed": [
                    {
                        "itemName": payload["outputItemName"],
                        "qty": qty,
                        "sourceType": "POOL",
                        "colorGroup": "COMMON",
                    }
                ],
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]


def test_deleting_a_completed_lot_warns_when_its_credit_was_spent(erp_client):
    payload, process_id = _save_process(erp_client)
    row = _lot_of(erp_client, process_id, 10, "Completed")
    _spent_downstream(erp_client, payload, process_id, 8)

    body = _rpc(
        erp_client, "deleteProduction", [row["rowIdx"]], mutation=True
    ).get_json()

    assert "-8.00" in body["message"]  # 2 left, less the 10 it put there


def test_deleting_a_partly_received_lot_warns_only_of_what_came_back(erp_client):
    payload, process_id = _save_process(erp_client)
    row = _lot_of(erp_client, process_id, 10, "In Progress")
    for qty in (2, 2):
        receipt = _rpc(
            erp_client,
            "saveProductionReceipt",
            [
                {
                    "rowIdx": row["rowIdx"],
                    "lines": [{"color": "", "size": "", "qty": qty}],
                }
            ],
            mutation=True,
        ).get_json()
        assert receipt["success"] is True, receipt["message"]
    _spent_downstream(erp_client, payload, process_id, 3)

    body = _rpc(
        erp_client, "deleteProduction", [row["rowIdx"]], mutation=True
    ).get_json()

    assert "-3.00" in body["message"]  # 1 left, less the 4 it put there


# ── The pool warning counts what the pool will actually lose ───────────────


def _crate_of_twelve(client):
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO erp.units (unit_name, family, factor_to_base) "
            "SELECT 'Pcs', 'Count', 1 WHERE NOT EXISTS "
            "(SELECT 1 FROM erp.units WHERE lower(unit_name) = 'pcs' AND deleted_at IS NULL)"
        )
    name = _unique_name("Crate")
    body = _rpc(
        client,
        "saveUnit",
        [{"unitName": name, "family": "Count", "factorToBase": 12}],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]
    return name


def _pool_draw(item, unit, qty=1):
    return {
        "itemName": item,
        "qty": qty,
        "unit": unit,
        "sourceType": "POOL",
        "colorGroup": "COMMON",
    }


def test_the_pool_warning_counts_a_draw_in_its_own_unit(erp_client):
    crate = _crate_of_twelve(erp_client)
    payload, process_id = _save_process(erp_client)
    _seed_pool(erp_client, process_id, 5)
    _down_payload, down_id = _save_process(erp_client)

    body = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "qty": 1,
                "componentsConsumed": [_pool_draw(payload["outputItemName"], crate)],
            }
        ],
        mutation=True,
    ).get_json()

    assert body["success"] is True, body["message"]
    assert "Only 5 unit(s)" in body["message"]


def test_a_lot_re_saved_gets_back_what_it_drew_in_the_pools_unit(erp_client):
    crate = _crate_of_twelve(erp_client)
    payload, process_id = _save_process(erp_client)
    _seed_pool(erp_client, process_id, 20)
    _down_payload, down_id = _save_process(erp_client)
    components = [_pool_draw(payload["outputItemName"], crate)]
    first = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "qty": 1,
                "componentsConsumed": components,
            }
        ],
        mutation=True,
    ).get_json()
    assert first["success"] is True, first["message"]
    assert "Warning" not in first["message"]
    row = _lot_row(erp_client, first["data"]["lotNumber"])

    # 8 left + the 12 it already holds: nothing new is being asked of the pool.
    again = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "rowIdx": row["rowIdx"],
                "processId": down_id,
                "assignedTo": "Worker A",
                "status": "Completed",
                "qty": 1,
                "componentsConsumed": components,
            }
        ],
        mutation=True,
    ).get_json()

    assert again["success"] is True, again["message"]
    assert "Warning" not in again["message"]


# ── A kit bag is in the same carton as its cycle ──────────────────────────
# 20 cycles with 20 kit bags and 20 small kits are 20. LOT-PFI2IT-0017, five
# cycles, was saved as 10 with its kits picked as Primary.


def _packing_process(client):
    """Cycles packed from a pool frame of two colours, their kits tagged with
    the frame's own label as the live recipes have them.
    Returns (process id, frame section, kits section)."""
    frame_payload, frame_id = _save_process(client)
    _seed_pool(client, frame_id, 50, color="Black")
    _seed_pool(client, frame_id, 50, color="Blue")
    frame = frame_payload["outputItemName"]
    _payload, process_id = _save_process(
        client,
        primaryColorAxis=frame,
        components=[
            {
                "itemName": frame,
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
            *(
                {
                    "itemName": _unique_name("Kit"),
                    "qtyPerUnit": 1,
                    "sourceType": "ITEM",
                    "colorGroup": kit,
                    "colorAxis": frame,
                }
                for kit in ('Kit Bag 24"', 'Small Kit 24"')
            ),
        ],
    )
    axes = _rpc(client, "getProcessColorAxes", [process_id]).get_json()["data"]["axes"]
    assert [a["label"] for a in axes] == [frame, frame]
    return process_id, axes[0], axes[1]


def _packed_lot(process_id, primary, rows):
    return {
        "processId": process_id,
        "assignedTo": "Worker A",
        "primaryColorAxis": primary["label"],
        "primaryColorAxisKey": primary["key"],
        "colorBreakdown": [
            {"color": color, "qty": qty, "axisKey": key, "countsTowardTotal": True}
            for color, qty, key in rows
        ],
        "componentsConsumed": [_item_component()],
    }


def test_twenty_cycles_with_their_kits_are_twenty(erp_client):
    """Whichever section a kit is filed under, and whatever the form says."""
    process_id, frames, kits = _packing_process(erp_client)
    lot = _packed_lot(
        process_id,
        frames,
        [
            ("Blue", 20, frames["key"]),
            ('Kit Bag 24"', 20, kits["key"]),
            ('Small Kit 24"', 20, "other"),
        ],
    )

    body = _rpc(erp_client, "saveProduction", [lot], mutation=True).get_json()
    assert body["success"] is True, body["message"]
    row = body["data"]["row"]
    assert row["qty"] == 20
    assert [c["countsTowardTotal"] for c in row["colorBreakdown"]] == [
        True,
        False,
        False,
    ]


def test_kits_cannot_be_picked_as_the_quantity(erp_client):
    process_id, frames, kits = _packing_process(erp_client)
    rows = [('Kit Bag 24"', 5, kits["key"]), ('Small Kit 24"', 5, kits["key"])]

    picked = _rpc(
        erp_client, "saveProduction", [_packed_lot(process_id, kits, rows)], True
    ).get_json()
    assert picked["success"] is False
    assert "same carton" in picked["message"]

    # Nor do they stand in for a frame colour nobody ticked.
    alone = _rpc(
        erp_client, "saveProduction", [_packed_lot(process_id, frames, rows)], True
    ).get_json()
    assert alone["success"] is False
    assert "is required for this lot" in alone["message"]


def test_a_process_that_makes_only_kits_counts_them(erp_client):
    _payload, process_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": _unique_name("Kit"),
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": kit,
                "colorAxis": "Kits",
            }
            for kit in ('Kit Bag 24"', 'Kit Bag 26"')
        ],
    )
    [kits] = _rpc(erp_client, "getProcessColorAxes", [process_id]).get_json()["data"][
        "axes"
    ]
    lot = _packed_lot(process_id, kits, [('Kit Bag 24"', 12, kits["key"])])

    body = _rpc(erp_client, "saveProduction", [lot], mutation=True).get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["row"]["qty"] == 12
