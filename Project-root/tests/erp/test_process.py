"""Process Master / Process Components / Process Color Links RPC tests,
ported behavior from Apps_Script/module_process.js.

Also proves the three rename cascades this round activates (see
process_service.py's module docstring): Color Master -> Process Components'
colorGroup + Process Color Links' colorA/colorB, Process Type Master ->
Process Master's processType, and the new Items Master -> Process
Components (ITEM-sourced only) target.
"""

from __future__ import annotations

import re
import uuid

import database


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def _unique_name(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8]}"


def _lot_prefix() -> str:
    return uuid.uuid4().hex[:6].upper()


def _base_process_payload(**overrides) -> dict:
    payload = {
        "processName": _unique_name("Process"),
        "lotPrefix": _lot_prefix(),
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
    return payload


def _save_process(client, **overrides):
    payload = _base_process_payload(**overrides)
    resp = _rpc(client, "saveProcess", [payload], mutation=True)
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return payload, body["data"]["processId"]


def test_get_process_data_returns_success_envelope(erp_client):
    resp = _rpc(erp_client, "getProcessData")
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["success"] is True
    assert isinstance(body["data"], list)


def test_get_next_process_id_returns_bare_string(erp_client):
    """getNextProcessId is the one RPC method that returns a bare string,
    not the usual {success, data, message} envelope -- matches the source
    exactly (module_process.js:228 returns 'PRC-' + n directly).
    """
    resp = _rpc(erp_client, "getNextProcessId")
    assert resp.status_code == 200
    body = resp.get_json()
    assert isinstance(body, str)
    assert re.match(r"^PRC-\d+$", body)


def test_get_process_data_active_only_filter(erp_client):
    _payload_active, id_active = _save_process(erp_client, active=True)
    _payload_inactive, id_inactive = _save_process(erp_client, active=False)

    all_data = _rpc(erp_client, "getProcessData").get_json()["data"]
    ids_all = [p["processId"] for p in all_data]
    assert id_active in ids_all
    assert id_inactive in ids_all

    active_only = _rpc(erp_client, "getProcessData", [True]).get_json()["data"]
    ids_active = [p["processId"] for p in active_only]
    assert id_active in ids_active
    assert id_inactive not in ids_active


def test_save_process_validates_required_fields(erp_client):
    missing_name = _rpc(
        erp_client,
        "saveProcess",
        [_base_process_payload(processName="")],
        mutation=True,
    )
    assert missing_name.get_json()["success"] is False

    bad_prefix = _rpc(
        erp_client,
        "saveProcess",
        [_base_process_payload(lotPrefix="TOO-LONG-1")],
        mutation=True,
    )
    assert bad_prefix.get_json()["success"] is False

    missing_output = _rpc(
        erp_client,
        "saveProcess",
        [_base_process_payload(outputItemName="")],
        mutation=True,
    )
    assert missing_output.get_json()["success"] is False

    bad_sequence = _rpc(
        erp_client, "saveProcess", [_base_process_payload(sequence=0)], mutation=True
    )
    assert bad_sequence.get_json()["success"] is False


def test_save_process_lot_prefix_uniqueness_blocks_even_inactive_process(erp_client):
    shared_prefix = _lot_prefix()
    _save_process(erp_client, lotPrefix=shared_prefix, active=False)

    resp = _rpc(
        erp_client,
        "saveProcess",
        [_base_process_payload(lotPrefix=shared_prefix, active=True)],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "already used by another process" in body["message"]


def test_save_process_output_item_name_allows_reuse_from_inactive_but_blocks_active(
    erp_client,
):
    shared_output = _unique_name("SharedOutput")
    _save_process(erp_client, outputItemName=shared_output, active=False)

    # B reuses the same Output Item Name while A is inactive -- allowed.
    _payload_b, _id_b = _save_process(
        erp_client, outputItemName=shared_output, active=True
    )

    # C tries the same name while B (active) already holds it -- blocked.
    resp = _rpc(
        erp_client,
        "saveProcess",
        [_base_process_payload(outputItemName=shared_output, active=True)],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "already used by another active process" in body["message"]


def test_save_process_rejects_duplicate_component(erp_client):
    item_name = _unique_name("DupComponentItem")
    payload = _base_process_payload(
        components=[
            {"itemName": item_name, "qtyPerUnit": 1},
            {"itemName": item_name, "qtyPerUnit": 2},
        ]
    )
    resp = _rpc(erp_client, "saveProcess", [payload], mutation=True)
    body = resp.get_json()
    assert body["success"] is False
    assert "Duplicate component" in body["message"]
    assert item_name in body["message"]


def test_save_process_creates_with_components_and_color_links(erp_client):
    item_name = _unique_name("RecipeItem")
    _payload_b, id_b = _save_process(erp_client, outputItemName=_unique_name("OutputB"))

    payload_a = _base_process_payload(
        outputItemName=_unique_name("OutputA"),
        components=[
            {
                "itemName": item_name,
                "size": "M",
                "qtyPerUnit": 3,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            }
        ],
        colorLinks=[{"otherProcessId": id_b, "myColor": "Red", "theirColor": "Blue"}],
    )
    resp = _rpc(erp_client, "saveProcess", [payload_a], mutation=True)
    body = resp.get_json()
    assert body["success"] is True
    id_a = body["data"]["processId"]
    # data.process is the freshly-written row, for the client's in-place
    # row-patch instead of a full reload.
    assert body["data"]["process"]["processId"] == id_a
    assert body["data"]["process"]["processName"] == payload_a["processName"]

    listed = _rpc(erp_client, "getProcessData").get_json()["data"]
    match = next(p for p in listed if p["processId"] == id_a)
    assert match["processName"] == payload_a["processName"]
    assert match["outputItemName"] == payload_a["outputItemName"]

    components = _rpc(erp_client, "getProcessComponentsData", [id_a]).get_json()["data"]
    assert len(components) == 1
    assert components[0]["itemName"] == item_name
    assert components[0]["qtyPerUnit"] == 3
    assert components[0]["size"] == "M"

    links_a = _rpc(erp_client, "getProcessColorLinksData", [id_a]).get_json()["data"]
    assert len(links_a) == 1
    assert links_a[0] == {
        "otherProcessId": id_b,
        "otherProcessName": _payload_b["processName"],
        "myColor": "Red",
        "theirColor": "Blue",
        "myAxisKey": "",
        "theirAxisKey": "",
    }

    # Normalized from the OTHER side too -- process B never wrote a row
    # itself (this process is always saved as Process A on save), but
    # reading from B's perspective still surfaces it with colors swapped.
    links_b = _rpc(erp_client, "getProcessColorLinksData", [id_b]).get_json()["data"]
    assert len(links_b) == 1
    assert links_b[0] == {
        "otherProcessId": id_a,
        "otherProcessName": payload_a["processName"],
        "myColor": "Blue",
        "theirColor": "Red",
        "myAxisKey": "",
        "theirAxisKey": "",
    }


def test_save_process_edit_replaces_components_and_links_wholesale(erp_client):
    item_1 = _unique_name("EditItem1")
    item_2 = _unique_name("EditItem2")
    payload, process_id = _save_process(
        erp_client,
        components=[
            {"itemName": item_1, "qtyPerUnit": 1},
            {"itemName": item_2, "qtyPerUnit": 2},
        ],
    )

    edit_payload = dict(
        payload,
        processId=process_id,
        components=[{"itemName": item_2, "qtyPerUnit": 5}],
    )
    resp = _rpc(erp_client, "saveProcess", [edit_payload], mutation=True)
    assert resp.get_json()["success"] is True

    components = _rpc(erp_client, "getProcessComponentsData", [process_id]).get_json()[
        "data"
    ]
    assert len(components) == 1
    assert components[0]["itemName"] == item_2
    assert components[0]["qtyPerUnit"] == 5


def test_get_process_components_data_filtered_vs_unfiltered(erp_client):
    item_name = _unique_name("FilterItem")
    _payload, process_id = _save_process(
        erp_client, components=[{"itemName": item_name, "qtyPerUnit": 1}]
    )

    filtered = _rpc(erp_client, "getProcessComponentsData", [process_id]).get_json()[
        "data"
    ]
    assert len(filtered) == 1
    assert filtered[0]["processId"] == process_id

    unfiltered = _rpc(erp_client, "getProcessComponentsData").get_json()["data"]
    assert any(
        c["processId"] == process_id and c["itemName"] == item_name for c in unfiltered
    )


def test_process_color_link_self_link_rejected(erp_client):
    payload, process_id = _save_process(erp_client)
    edit_payload = dict(
        payload,
        processId=process_id,
        colorLinks=[
            {"otherProcessId": process_id, "myColor": "Red", "theirColor": "Blue"}
        ],
    )
    resp = _rpc(erp_client, "saveProcess", [edit_payload], mutation=True)
    # The save itself succeeds -- an invalid link entry is silently dropped,
    # not an error (matches _saveProcessColorLinksForProcess's filter()).
    assert resp.get_json()["success"] is True

    links = _rpc(erp_client, "getProcessColorLinksData", [process_id]).get_json()[
        "data"
    ]
    assert links == []


def test_process_color_link_to_nonexistent_process_silently_dropped(erp_client):
    _payload, process_id = _save_process(
        erp_client,
        colorLinks=[
            {"otherProcessId": "PRC-999999", "myColor": "Red", "theirColor": "Blue"}
        ],
    )
    links = _rpc(erp_client, "getProcessColorLinksData", [process_id]).get_json()[
        "data"
    ]
    assert links == []


def test_delete_process_cascades_components_and_color_links(erp_client):
    item_name = _unique_name("DeleteCascadeItem")
    _payload_b, id_b = _save_process(erp_client)
    _payload_a, id_a = _save_process(
        erp_client,
        components=[{"itemName": item_name, "qtyPerUnit": 1}],
        colorLinks=[{"otherProcessId": id_b, "myColor": "Red", "theirColor": "Blue"}],
    )

    resp = _rpc(erp_client, "deleteProcess", [id_a], mutation=True)
    assert resp.get_json()["success"] is True

    listed = _rpc(erp_client, "getProcessData").get_json()["data"]
    assert not any(p["processId"] == id_a for p in listed)

    components = _rpc(erp_client, "getProcessComponentsData", [id_a]).get_json()["data"]
    assert components == []

    links_b = _rpc(erp_client, "getProcessColorLinksData", [id_b]).get_json()["data"]
    assert links_b == []


def test_delete_process_not_found(erp_client):
    resp = _rpc(erp_client, "deleteProcess", ["PRC-999999"], mutation=True)
    assert resp.get_json()["success"] is False


def test_delete_processes_bulk(erp_client):
    _payload_a, id_a = _save_process(erp_client)
    _payload_b, id_b = _save_process(erp_client)

    resp = _rpc(erp_client, "deleteProcessesBulk", [[id_a, id_b]], mutation=True)
    assert resp.get_json()["success"] is True

    listed = _rpc(erp_client, "getProcessData").get_json()["data"]
    ids = [p["processId"] for p in listed]
    assert id_a not in ids
    assert id_b not in ids


def test_reorder_processes(erp_client):
    _payload_a, id_a = _save_process(erp_client, sequence=1)
    _payload_b, id_b = _save_process(erp_client, sequence=2)

    resp = _rpc(erp_client, "reorderProcesses", [[id_b, id_a]], mutation=True)
    assert resp.get_json()["success"] is True

    listed = _rpc(erp_client, "getProcessData").get_json()["data"]
    by_id = {p["processId"]: p for p in listed}
    assert by_id[id_b]["sequence"] == 1
    assert by_id[id_a]["sequence"] == 2


def test_color_rename_cascades_into_process_components_and_color_links(erp_client):
    """The 'validating moment': tags_service._rename_color_everywhere's
    PROCESS_COMPONENTS/PROCESS_COLOR_LINKS targets were written back in
    Phase 1a as guarded no-ops -- this round's migration registers both
    table names with no code changes there, so this must now actually fire.
    """
    old_color = _unique_name("OldColor")
    new_color = _unique_name("NewColor")
    _rpc(erp_client, "saveColor", [{"name": old_color}], mutation=True)

    item_name = _unique_name("ColorCascadeItem")
    _payload_b, id_b = _save_process(erp_client)
    _payload_a, id_a = _save_process(
        erp_client,
        components=[{"itemName": item_name, "qtyPerUnit": 1, "colorGroup": old_color}],
        colorLinks=[
            {"otherProcessId": id_b, "myColor": old_color, "theirColor": "Static"}
        ],
    )

    rename = _rpc(
        erp_client,
        "saveColor",
        [{"name": new_color, "originalName": old_color}],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    components = _rpc(erp_client, "getProcessComponentsData", [id_a]).get_json()["data"]
    assert components[0]["colorGroup"] == new_color

    links_a = _rpc(erp_client, "getProcessColorLinksData", [id_a]).get_json()["data"]
    assert links_a[0]["myColor"] == new_color

    links_b = _rpc(erp_client, "getProcessColorLinksData", [id_b]).get_json()["data"]
    assert links_b[0]["theirColor"] == new_color


def test_process_type_rename_cascades_into_process_master(erp_client):
    """Same validating moment as above, for
    tags_service._rename_process_type_everywhere's PROCESS_MASTER target.
    """
    old_type = _unique_name("OldType")
    new_type = _unique_name("NewType")
    _rpc(erp_client, "saveProcessType", [{"name": old_type}], mutation=True)

    _payload, process_id = _save_process(erp_client, processType=old_type)

    rename = _rpc(
        erp_client,
        "saveProcessType",
        [{"name": new_type, "originalName": old_type}],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    listed = _rpc(erp_client, "getProcessData").get_json()["data"]
    match = next(p for p in listed if p["processId"] == process_id)
    assert match["processType"] == new_type


def test_item_rename_cascades_into_item_sourced_but_not_pool_sourced_component(
    erp_client,
):
    """The one genuinely new assertion this round adds to
    items_service._propagate_item_identity_change: an ITEM-sourced
    component follows an Items Master rename, but a POOL-sourced component
    sharing the exact same name+size must NOT be touched -- its itemName is
    a different identity space (an upstream process's Output Item Name).
    """
    old_item = _unique_name("OldRecipeItem")
    new_item = _unique_name("NewRecipeItem")
    _rpc(erp_client, "saveItem", [{"itemName": old_item}], mutation=True)

    _payload, process_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": old_item,
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            },
            {
                "itemName": old_item,
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "OtherGroup",
            },
        ],
    )

    rename = _rpc(
        erp_client,
        "saveItem",
        [{"itemName": new_item, "originalName": old_item}],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    components = _rpc(erp_client, "getProcessComponentsData", [process_id]).get_json()[
        "data"
    ]
    item_sourced = next(c for c in components if c["sourceType"] == "ITEM")
    pool_sourced = next(c for c in components if c["sourceType"] == "POOL")
    assert item_sourced["itemName"] == new_item
    assert pool_sourced["itemName"] == old_item


# ─────────────────────────────────────────────────────────────────────────
# Item <-> Process mapping ("Used in Processes" panel), ported behavior
# from module_process.js's getProcessesForItem/saveItemProcessMappings.
# ─────────────────────────────────────────────────────────────────────────


def test_get_processes_for_item_requires_item_name(erp_client):
    resp = _rpc(erp_client, "getProcessesForItem", ["", ""])
    body = resp.get_json()
    assert body["success"] is False
    assert "required" in body["message"]


def test_get_processes_for_item_starts_out_of_every_recipe(erp_client):
    item = _unique_name("MapItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)
    _payload, process_id = _save_process(erp_client)

    listed = _rpc(erp_client, "getProcessesForItem", [item, ""]).get_json()["data"]
    match = next(r for r in listed if r["processId"] == process_id)
    assert match["inRecipe"] is False
    assert match["qtyPerUnit"] is None
    assert match["colorVariants"] == []


def test_get_processes_for_item_skips_pool_sourced_rows(erp_client):
    """A POOL row's itemName is an upstream process's Output Item Name, a
    different identity space than Items Master -- an item that happens to
    share that name must never show that pool recipe as its own.
    """
    shared_name = _unique_name("SharedName")
    _rpc(erp_client, "saveItem", [{"itemName": shared_name}], mutation=True)
    _payload, process_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": shared_name,
                "qtyPerUnit": 2,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
        ],
    )

    listed = _rpc(erp_client, "getProcessesForItem", [shared_name, ""]).get_json()[
        "data"
    ]
    match = next(r for r in listed if r["processId"] == process_id)
    assert match["inRecipe"] is False


def test_get_processes_for_item_reports_color_variants_readonly(erp_client):
    item = _unique_name("ColorMapItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)
    _payload, process_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": item,
                "qtyPerUnit": 3,
                "sourceType": "ITEM",
                "colorGroup": "Red",
                "colorAxis": "Body",
            }
        ],
    )

    listed = _rpc(erp_client, "getProcessesForItem", [item, ""]).get_json()["data"]
    match = next(r for r in listed if r["processId"] == process_id)
    # No COMMON row exists -- only a color sub-group one -- so this process
    # doesn't count as "in the common recipe", but the variant still
    # surfaces for read-only display.
    assert match["inRecipe"] is False
    assert len(match["colorVariants"]) == 1
    assert match["colorVariants"][0]["colorGroup"] == "Red"
    assert match["colorVariants"][0]["colorAxis"] == "Body"
    assert match["colorVariants"][0]["qtyPerUnit"] == 3


def test_save_item_process_mappings_rejects_item_not_in_master(erp_client):
    _payload, process_id = _save_process(erp_client)
    resp = _rpc(
        erp_client,
        "saveItemProcessMappings",
        [
            "NoSuchItem",
            "",
            [{"processId": process_id, "inRecipe": True, "qtyPerUnit": 1}],
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "Items Master" in body["message"]


def test_save_item_process_mappings_rejects_unknown_process_id(erp_client):
    item = _unique_name("MapItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)
    resp = _rpc(
        erp_client,
        "saveItemProcessMappings",
        [item, "", [{"processId": "PRC-NOPE", "inRecipe": True, "qtyPerUnit": 1}]],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "no longer exists" in body["message"]


def test_save_item_process_mappings_rejects_duplicate_process_in_payload(erp_client):
    item = _unique_name("MapItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)
    _payload, process_id = _save_process(erp_client)

    resp = _rpc(
        erp_client,
        "saveItemProcessMappings",
        [
            item,
            "",
            [
                {"processId": process_id, "inRecipe": True, "qtyPerUnit": 1},
                {"processId": process_id, "inRecipe": True, "qtyPerUnit": 2},
            ],
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "submitted twice" in body["message"]


def test_save_item_process_mappings_rejects_zero_qty_when_in_recipe(erp_client):
    item = _unique_name("MapItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)
    _payload, process_id = _save_process(erp_client)

    resp = _rpc(
        erp_client,
        "saveItemProcessMappings",
        [item, "", [{"processId": process_id, "inRecipe": True, "qtyPerUnit": 0}]],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "greater than 0" in body["message"]


def test_save_item_process_mappings_no_changes_returns_zero_counts(erp_client):
    item = _unique_name("MapItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)
    _payload, process_id = _save_process(erp_client)

    resp = _rpc(
        erp_client,
        "saveItemProcessMappings",
        [item, "", [{"processId": process_id, "inRecipe": False}]],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert body["data"] == {
        "added": 0,
        "updated": 0,
        "removed": 0,
        "warnings": [],
        "processes": body["data"]["processes"],
    }


def test_save_item_process_mappings_adds_updates_and_removes_in_one_call(erp_client):
    item = _unique_name("MapItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)

    _payload_a, process_a = _save_process(erp_client)
    # Process B already has this item in its recipe -- the save should
    # UPDATE its qty, not duplicate the row.
    _payload_b, process_b = _save_process(
        erp_client,
        components=[
            {
                "itemName": item,
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            }
        ],
    )
    _payload_c, process_c = _save_process(
        erp_client,
        components=[
            {
                "itemName": item,
                "qtyPerUnit": 5,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            }
        ],
    )

    resp = _rpc(
        erp_client,
        "saveItemProcessMappings",
        [
            item,
            "",
            [
                {
                    "processId": process_a,
                    "inRecipe": True,
                    "qtyPerUnit": 2,
                    "unit": "Kg",
                    "remarks": "new",
                },
                {"processId": process_b, "inRecipe": True, "qtyPerUnit": 9},
                {"processId": process_c, "inRecipe": False},
            ],
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    assert body["data"]["added"] == 1
    assert body["data"]["updated"] == 1
    assert body["data"]["removed"] == 1

    fresh = {r["processId"]: r for r in body["data"]["processes"]}
    assert fresh[process_a]["inRecipe"] is True
    assert fresh[process_a]["qtyPerUnit"] == 2
    assert fresh[process_a]["unit"] == "Kg"
    assert fresh[process_a]["remarks"] == "new"
    assert fresh[process_b]["inRecipe"] is True
    assert fresh[process_b]["qtyPerUnit"] == 9
    assert fresh[process_c]["inRecipe"] is False

    # getProcessComponentsData for process C confirms the row is truly
    # gone, not just hidden.
    components_c = _rpc(erp_client, "getProcessComponentsData", [process_c]).get_json()[
        "data"
    ]
    assert not any(c["itemName"] == item for c in components_c)


def test_save_item_process_mappings_leaves_a_unit_and_remark_it_was_not_sent(
    erp_client,
):
    """3 Dozen stay dozens when a screen sends the quantity alone, as the phone
    did, and what a screen does send is stored, a blank included."""
    item = _unique_name("MapItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)
    component = {
        "itemName": item,
        "qtyPerUnit": 3,
        "unit": "Dozen",
        "remarks": "stainless only",
        "sourceType": "ITEM",
        "colorGroup": "COMMON",
    }
    _payload, process_id = _save_process(erp_client, components=[component])
    _payload, untouched_id = _save_process(erp_client, components=[component])

    def save(**fields):
        mapping = {"processId": process_id, "inRecipe": True, **fields}
        body = _rpc(
            erp_client, "saveItemProcessMappings", [item, "", [mapping]], mutation=True
        ).get_json()
        assert body["success"] is True, body["message"]
        rows = {r["processId"]: r for r in body["data"]["processes"]}
        assert _said(rows[untouched_id]) == (3, "Dozen", "stainless only")
        return _said(rows[process_id])

    def _said(row):
        return row["qtyPerUnit"], row["unit"], row["remarks"]

    assert save(qtyPerUnit=4) == (4, "Dozen", "stainless only")
    assert save(qtyPerUnit=5, unit="Pcs") == (5, "Pcs", "stainless only")
    assert save(qtyPerUnit=5, unit="", remarks="any") == (5, "", "any")
    assert save(qtyPerUnit=5, unit=None, remarks="") == (5, "", "")


def test_save_item_process_mappings_blocks_when_pool_row_already_present(erp_client):
    """Adding an ITEM row where a POOL row already holds the same
    name+size+COMMON would produce a process the process-side editor can
    no longer save (duplicate-component check keys on item+size+colorGroup
    without sourceType) -- must be rejected up front instead.
    """
    shared_name = _unique_name("SharedName")
    _rpc(erp_client, "saveItem", [{"itemName": shared_name}], mutation=True)
    _payload, process_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": shared_name,
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            }
        ],
    )

    resp = _rpc(
        erp_client,
        "saveItemProcessMappings",
        [
            shared_name,
            "",
            [{"processId": process_id, "inRecipe": True, "qtyPerUnit": 1}],
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "Warehouse Pool component" in body["message"]


def test_save_item_process_mappings_warns_when_removing_from_process_with_production_lots(
    erp_client,
):
    item = _unique_name("MapItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)
    _payload, process_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": item,
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            }
        ],
    )

    lot = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 1,
                "componentsConsumed": [
                    {"itemName": item, "qty": 1, "sourceType": "ITEM"}
                ],
            }
        ],
        mutation=True,
    )
    assert lot.get_json()["success"] is True

    resp = _rpc(
        erp_client,
        "saveItemProcessMappings",
        [item, "", [{"processId": process_id, "inRecipe": False}]],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert body["data"]["removed"] == 1
    assert any("production lots" in w for w in body["data"]["warnings"])


def test_save_process_writes_fresh_narration_from_items_master(erp_client):
    """An ITEM-sourced component's submitted narration is overwritten with
    Items Master's current value at save time (_with_master_narration) --
    the same save-time-freshening production_service applies to
    components_consumed, so a saved recipe never persists a stale/hand-typed
    narration that disagrees with Items Master.
    """
    item = _unique_name("FreshNarrationItem")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": item, "itemNarration": "Master desc"}],
        mutation=True,
    )

    _payload, process_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": item,
                "narration": "stale typed-in text",
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            }
        ],
    )

    components = _rpc(erp_client, "getProcessComponentsData", [process_id]).get_json()[
        "data"
    ]
    assert components[0]["narration"] == "Master desc"


def test_save_process_leaves_pool_narration_and_unknown_item_narration_alone(
    erp_client,
):
    """A POOL row's narration is never looked up against Items Master (its
    item_name is another process's Output Item Name, a different identity
    space -- see _save_process_components_for_process's own comment), and a
    component naming an item Items Master doesn't know keeps whatever
    narration was submitted.
    """
    _payload, process_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": _unique_name("PoolOutput"),
                "narration": "pool note",
                "qtyPerUnit": 1,
                "sourceType": "POOL",
                "colorGroup": "COMMON",
            },
            {
                "itemName": _unique_name("UnknownItem"),
                "narration": "hand note",
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            },
        ],
    )

    components = _rpc(erp_client, "getProcessComponentsData", [process_id]).get_json()[
        "data"
    ]
    by_source = {c["sourceType"]: c["narration"] for c in components}
    assert by_source["POOL"] == "pool note"
    assert by_source["ITEM"] == "hand note"


def test_refresh_process_components_from_items_master_backfills_stale_component(
    erp_client,
):
    """A component saved BEFORE an item's Items Master narration was set
    keeps its stale (blank) stored narration until explicitly refreshed --
    this RPC is that one-off catch-up pass, mirroring
    refresh_production_components_from_items_master.
    """
    item = _unique_name("StaleProcessItem")
    _rpc(erp_client, "saveItem", [{"itemName": item}], mutation=True)

    _payload, process_id = _save_process(
        erp_client,
        components=[
            {
                "itemName": item,
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            }
        ],
    )

    before = _rpc(erp_client, "getProcessComponentsData", [process_id]).get_json()[
        "data"
    ]
    assert before[0]["narration"] == ""

    # Narration set AFTER the process was saved.
    _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": item,
                "itemNarration": "Corrected desc",
                "originalName": item,
                "originalSize": "",
            }
        ],
        mutation=True,
    )

    refresh = _rpc(erp_client, "refreshProcessComponentsFromItemsMaster", mutation=True)
    refresh_body = refresh.get_json()
    assert refresh_body["success"] is True, refresh_body["message"]
    assert refresh_body["data"]["componentsUpdated"] > 0

    after = _rpc(erp_client, "getProcessComponentsData", [process_id]).get_json()[
        "data"
    ]
    assert after[0]["narration"] == "Corrected desc"


def test_refresh_process_components_from_items_master_is_idempotent(erp_client):
    """A second run right after the first, with nothing changed in Items
    Master in between, must not touch the same component again.
    """
    item = _unique_name("IdempotentProcessRefreshItem")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": item, "itemNarration": "Stable desc"}],
        mutation=True,
    )
    _save_process(
        erp_client,
        components=[
            {
                "itemName": item,
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            }
        ],
    )

    # First run already matches (save-time freshening already stamped it),
    # so even the FIRST run here is expected to be a no-op for this item --
    # confirms save-time and refresh-time agree, then confirms idempotency.
    first = _rpc(
        erp_client, "refreshProcessComponentsFromItemsMaster", mutation=True
    ).get_json()
    assert first["success"] is True

    second = _rpc(
        erp_client, "refreshProcessComponentsFromItemsMaster", mutation=True
    ).get_json()
    assert second["success"] is True
    assert second["data"]["componentsUpdated"] == 0


# ── Narration is a derived projection of Items Master (blank included) ───


def _rpc_n(client, method, args=None, mutation=False):
    import uuid as _uuid

    headers = {"X-Mutation-Id": str(_uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def test_refresh_clears_a_narration_items_master_no_longer_sets(erp_client):
    """The transformation this completes: item descriptions were moved out
    of Items Master's Narration into Remarks so they would stop leaking into
    Process and Production. Emptying the source was not enough -- the copies
    already pushed into process_components survived, because the refresh
    skipped every item whose master narration was blank ("absent" could not
    be told apart from "unknown item"). They were unreachable and unfixable.
    """
    import uuid as _uuid

    item_name = f"NarrItem-{_uuid.uuid4().hex[:8]}"
    _rpc_n(
        erp_client,
        "saveItem",
        [{"itemName": item_name, "itemNarration": "old description"}],
        mutation=True,
    )

    proc = {
        "processName": f"NarrProc-{_uuid.uuid4().hex[:8]}",
        "lotPrefix": _uuid.uuid4().hex[:6].upper(),
        "outputItemName": f"NarrOut-{_uuid.uuid4().hex[:8]}",
        "sequence": 1,
        "isFinalStage": False,
        "active": True,
        "remarks": "",
        "processType": "",
        "primaryColorAxis": "",
        "colorLinks": [],
        "components": [
            {
                "itemName": item_name,
                "qtyPerUnit": 1,
                "sourceType": "ITEM",
                "colorGroup": "COMMON",
            }
        ],
    }
    created = _rpc_n(erp_client, "saveProcess", [proc], mutation=True).get_json()
    assert created["success"] is True, created["message"]
    process_id = created["data"]["processId"]

    stored = _rpc_n(erp_client, "getProcessComponentsData", [process_id]).get_json()[
        "data"
    ]
    assert stored[0]["narration"] == "old description"

    # The move: description out of Narration, into Remarks.
    moved = _rpc_n(
        erp_client,
        "saveItem",
        [
            {
                "itemName": item_name,
                "originalName": item_name,
                "itemNarration": "",
                "itemRemarks": "old description",
            }
        ],
        mutation=True,
    ).get_json()
    assert moved["success"] is True, moved["message"]

    res = _rpc_n(
        erp_client, "refreshProcessComponentsFromItemsMaster", mutation=True
    ).get_json()
    assert res["success"] is True, res["message"]

    after = _rpc_n(erp_client, "getProcessComponentsData", [process_id]).get_json()[
        "data"
    ]
    assert after[0]["narration"] == ""


def test_refresh_reports_what_it_skipped_instead_of_claiming_a_match(erp_client):
    """ "All N process component(s) already match Items Master -- nothing to
    change" counted only the rows it looked at and silently excluded every
    row it skipped, so the button looked like it had finished a job it had
    never started. That one sentence is why this went unnoticed.
    """
    res = _rpc_n(
        erp_client, "refreshProcessComponentsFromItemsMaster", mutation=True
    ).get_json()
    assert res["success"] is True
    data = res["data"]
    for field in (
        "componentsScanned",
        "componentsUpdated",
        "componentsCleared",
        "componentsUnknown",
    ):
        assert field in data, f"{field} missing from {data}"
    if data["componentsUnknown"] or data["componentsCleared"]:
        assert "already match" not in res["message"], res["message"]


def _rename_colour(client, old, new):
    body = _rpc(
        client,
        "saveColor",
        [{"name": new, "originalName": old}],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]


def _overrides(process_id):
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT color, action FROM erp.process_color_overrides WHERE process_id = %s",
            (process_id,),
        )
        return dict(cur.fetchall())


def test_a_colour_rename_reaches_a_processs_colour_overrides(erp_client):
    old_color = _unique_name("OldColor")
    new_color = _unique_name("NewColor")
    _rpc(erp_client, "saveColor", [{"name": old_color}], mutation=True)
    _payload, process_id = _save_process(erp_client)
    added = _rpc(
        erp_client,
        "includeWarehousePoolColor",
        [process_id, old_color],
        mutation=True,
    ).get_json()
    assert added["success"] is True, added["message"]

    _rename_colour(erp_client, old_color, new_color)

    assert _overrides(process_id) == {new_color: "INCLUDE"}


def test_a_colour_rename_replaces_a_leftover_override_of_that_name(erp_client):
    """The unique index would otherwise fail the whole rename."""
    old_color = _unique_name("OldColor")
    new_color = _unique_name("NewColor")
    _rpc(erp_client, "saveColor", [{"name": old_color}], mutation=True)
    _payload, process_id = _save_process(erp_client)
    _rpc(
        erp_client,
        "includeWarehousePoolColor",
        [process_id, old_color],
        mutation=True,
    )
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO erp.process_color_overrides (process_id, color, action) "
            "VALUES (%s, %s, 'EXCLUDE')",
            (process_id, new_color),
        )

    _rename_colour(erp_client, old_color, new_color)

    assert _overrides(process_id) == {new_color: "INCLUDE"}


def test_a_colour_rename_reaches_a_pool_buckets_counts_flag(erp_client):
    old_color = _unique_name("OldColor")
    new_color = _unique_name("NewColor")
    _rpc(erp_client, "saveColor", [{"name": old_color}], mutation=True)
    payload, process_id = _save_process(erp_client)
    flag = _rpc(
        erp_client,
        "setWarehousePoolBucketCountsTowardTotal",
        [payload["outputItemName"], process_id, "", old_color, False],
        mutation=True,
    ).get_json()
    assert flag["success"] is True, flag["message"]

    _rename_colour(erp_client, old_color, new_color)

    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT color FROM erp.warehouse_pool_bucket_flags WHERE output_item_name = %s",
            (payload["outputItemName"],),
        )
        assert [r[0] for r in cur.fetchall()] == [new_color]


def test_a_process_rename_reaches_additional_costs_on_a_product(erp_client):
    payload, process_id = _save_process(erp_client)
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO erp.bom_products (product_id, product_name) "
            "VALUES (%s, %s) RETURNING id",
            (_unique_name("PRD"), _unique_name("Product")),
        )
        header_id = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO erp.bom_additional_costs "
            "(header_id, description, rate, process_name) VALUES (%s, 'Polish', 1, %s)",
            (header_id, payload["processName"]),
        )
    renamed = _unique_name("Renamed Process")

    body = _rpc(
        erp_client,
        "saveProcess",
        [{**payload, "processId": process_id, "processName": renamed}],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body["message"]

    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT process_name FROM erp.bom_additional_costs WHERE header_id = %s",
            (header_id,),
        )
        assert cur.fetchone()[0] == renamed
