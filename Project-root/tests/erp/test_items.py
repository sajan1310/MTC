"""Items Master RPC tests, ported behavior from Apps_Script/module_items.js."""

from __future__ import annotations

import base64
import json
import uuid

import psycopg2.extras
import pytest

import database

from .on_file import item_on_file, take_off_file


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def _unique_name(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:8]}"


def test_get_items_data_returns_success_envelope(erp_client):
    resp = _rpc(erp_client, "getItemsData")
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["success"] is True
    assert isinstance(body["data"], list)


def test_save_item_creates_with_vendors_and_lists_it(erp_client):
    name = _unique_name("BrakePad")
    resp = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": name,
                "itemSize": "Standard",
                "itemBaseUnit": "Pcs",
                "vendors": [{"vendor": "Acme Co", "rate": 12.5}],
            }
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert body["data"]["name"] == name
    assert body["data"]["size"] == "Standard"
    # data.item is the freshly-written row, for the client's in-place
    # row-patch instead of a full reload.
    assert body["data"]["item"]["baseUnit"] == "Pcs"
    assert body["data"]["item"]["vendors"] == [
        {"vendor": "Acme Co", "rate": 12.5, "ratePerBaseUnit": 12.5}
    ]
    # The success toast names the item so it's unambiguous on a page that
    # just patched one row into an already-loaded list of many (reference:
    # module_items.js saveItem, commit e37529e).
    assert body["message"] == f'Item "{name}" (Standard) added successfully.'

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    match = next(i for i in listed if i["name"] == name and i["size"] == "Standard")
    assert match["baseUnit"] == "Pcs"
    assert match["vendors"] == [
        {"vendor": "Acme Co", "rate": 12.5, "ratePerBaseUnit": 12.5}
    ]


# ── Photos: stored whole, listed by address ──────────────────────────────
#
# getItemsData sends each photo's address (/erp/item-photo/<id>?v=...), not
# the photo: inline, a hundred inspection photos made the list 6 MB gzipped
# on every load. saveItem reads its own address sent back as "unchanged",
# which is what both apps -- including a phone still on the previous build --
# send for a photo nobody touched.

PHOTO = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD=="


def _stored_item(name: str, size: str = "") -> dict:
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute(
            "SELECT id, image, row_version FROM erp.items WHERE deleted_at IS NULL "
            "AND lower(item_name) = lower(%s) AND lower(size) = lower(%s)",
            (name, size),
        )
        return dict(cur.fetchone())


def _address(row: dict) -> str:
    return f"/erp/item-photo/{row['id']}?v={row['row_version']}"


def _listed(client, name: str, size: str = "") -> dict:
    listed = _rpc(client, "getItemsData").get_json()["data"]
    return next(i for i in listed if i["name"] == name and i["size"] == size)


def _save(client, fields: dict) -> dict:
    body = _rpc(client, "saveItem", [{"itemBaseUnit": "Pcs", **fields}], mutation=True)
    body = body.get_json()
    assert body["success"] is True, body
    return body


def test_save_item_stores_the_photo_and_hands_back_its_address(erp_client):
    name = _unique_name("Sprocket")
    body = _save(erp_client, {"itemName": name, "itemSize": "42T", "itemImage": PHOTO})

    stored = _stored_item(name, "42T")
    assert stored["image"] == PHOTO
    assert body["data"]["item"]["image"] == _address(stored)
    assert _listed(erp_client, name, "42T")["image"] == _address(stored)

    served = erp_client.get(_address(stored))
    assert served.status_code == 200
    assert served.mimetype == "image/jpeg"
    assert served.data == base64.b64decode(PHOTO.partition(",")[2])


def test_the_item_list_carries_no_photo_data(erp_client):
    name = _unique_name("Camera")
    photo = "data:image/jpeg;base64," + "QUJD" * 20_000  # 80,000 characters
    _save(erp_client, {"itemName": name, "itemImage": photo})

    resp = _rpc(erp_client, "getItemsData")
    assert "QUJDQUJDQUJD" not in resp.get_data(as_text=True)
    assert _listed(erp_client, name)["image"].startswith("/erp/item-photo/")


def test_a_photo_the_address_could_not_serve_gets_no_address(erp_client):
    """/erp/item-photo serves raster types only, so an SVG gets no address
    rather than one that answers 404."""
    name = _unique_name("Vector")
    _save(
        erp_client,
        {"itemName": name, "itemImage": "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="},
    )
    assert _listed(erp_client, name)["image"] == ""


def test_saving_the_listed_item_back_keeps_its_photo(erp_client):
    """A phone on the previous build edits an item the way it always has:
    every field as listed, `image` included, sent back with the change."""
    name = _unique_name("Hub")
    _save(erp_client, {"itemName": name, "itemImage": PHOTO})
    before = _stored_item(name)
    listed = _listed(erp_client, name)

    body = _save(
        erp_client,
        {
            "itemName": name,
            "itemNarration": "rear",
            "itemImage": listed["image"],
            "originalName": name,
            "originalSize": "",
        },
    )

    after = _stored_item(name)
    assert after["image"] == PHOTO
    # Every save moves the address on, so no browser keeps a stale copy.
    assert after["row_version"] != before["row_version"]
    assert body["data"]["item"]["image"] == _address(after)


def test_a_rename_sent_with_the_address_keeps_the_photo(erp_client):
    name = _unique_name("Spoke")
    _save(erp_client, {"itemName": name, "itemImage": PHOTO})
    address = _listed(erp_client, name)["image"]

    renamed = name + "-X"
    _save(
        erp_client,
        {
            "itemName": renamed,
            "itemImage": address,
            "originalName": name,
            "originalSize": "",
        },
    )
    assert _stored_item(renamed)["image"] == PHOTO


def test_an_absolute_address_is_read_the_same(erp_client):
    """A client may hand over an <img>'s resolved src."""
    name = _unique_name("Pedal")
    _save(erp_client, {"itemName": name, "itemImage": PHOTO})
    address = "https://maharaja-erp.example" + _listed(erp_client, name)["image"]

    _save(
        erp_client,
        {
            "itemName": name,
            "itemImage": address,
            "originalName": name,
            "originalSize": "",
        },
    )
    assert _stored_item(name)["image"] == PHOTO


def test_another_items_address_copies_its_photo(erp_client):
    source = _unique_name("Saddle")
    _save(erp_client, {"itemName": source, "itemImage": PHOTO})
    copy = _unique_name("SaddleCopy")

    _save(
        erp_client,
        {"itemName": copy, "itemImage": _listed(erp_client, source)["image"]},
    )
    assert _stored_item(copy)["image"] == PHOTO
    assert _stored_item(source)["image"] == PHOTO


def test_the_address_of_an_item_that_is_gone_saves_no_photo(erp_client):
    name = _unique_name("Ghost")
    _save(erp_client, {"itemName": name, "itemImage": "/erp/item-photo/2147483000?v=1"})
    assert _stored_item(name)["image"] == ""


def test_photos_are_not_held_to_the_default_per_address_limit(erp_client):
    """The limiter's default -- 50 an hour per route, per client address --
    applied to photos, and behind Tailscale every user shares one address:
    inspection checklists got 429s instead of photos on 2026-11-03. A photo
    is limited per person now, generously."""
    name = _unique_name("Busy")
    _save(erp_client, {"itemName": name, "itemImage": PHOTO})
    address = _listed(erp_client, name)["image"]

    statuses = [erp_client.get(address).status_code for _ in range(60)]
    assert set(statuses) == {200}, statuses


def test_clearing_the_photo_still_removes_it(erp_client):
    name = _unique_name("Bell")
    _save(erp_client, {"itemName": name, "itemImage": PHOTO})

    _save(
        erp_client,
        {"itemName": name, "itemImage": "", "originalName": name, "originalSize": ""},
    )
    assert _stored_item(name)["image"] == ""
    assert _listed(erp_client, name)["image"] == ""


def test_save_item_without_image_defaults_to_empty_string(erp_client):
    name = _unique_name("PlainBolt")
    resp = _rpc(
        erp_client,
        "saveItem",
        [{"itemName": name, "itemBaseUnit": "Pcs"}],
        mutation=True,
    )
    assert resp.get_json()["data"]["item"]["image"] == ""


def test_save_item_rejects_oversized_image(erp_client):
    name = _unique_name("HugePhoto")
    oversized = "x" * 3_000_001
    resp = _rpc(
        erp_client,
        "saveItem",
        [{"itemName": name, "itemBaseUnit": "Pcs", "itemImage": oversized}],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "too large" in body["message"].lower()


def test_save_item_update_message_names_item_without_size(erp_client):
    """A sizeless item's toast omits the size parenthetical entirely rather
    than printing an empty "()" -- mirrors the reference's
    `${size ? ` (${size})` : ''}` conditional.
    """
    name = _unique_name("HubBearing")
    create_resp = _rpc(
        erp_client,
        "saveItem",
        [{"itemName": name, "itemSize": "", "itemBaseUnit": "Pcs"}],
        mutation=True,
    )
    assert create_resp.get_json()["message"] == f'Item "{name}" added successfully.'

    update_resp = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "originalName": name,
                "originalSize": "",
                "itemName": name,
                "itemSize": "",
                "itemBaseUnit": "Pcs",
                "itemRemarks": "updated",
            }
        ],
        mutation=True,
    )
    assert update_resp.get_json()["message"] == f'Item "{name}" updated successfully.'


def test_get_items_data_hides_zero_rate_vendors(erp_client):
    """module_items.js's MIN_VENDOR_RATE (0.01) -- a vendor pair with no
    real rate entered (0, or saved as blank and coerced to 0) is stored
    (saveItem's own validation only rejects negative/non-numeric rates,
    matching the source), but must not show up in `vendors` as if it
    were a real quoted price. A real rate for a different vendor on the
    same item is unaffected. The unpriced vendor is still listed, by name,
    under `unpricedVendors`.
    """
    name = _unique_name("MixedRateItem")
    resp = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": name,
                "itemSize": "",
                "itemBaseUnit": "Pcs",
                "vendors": [
                    {"vendor": "Empty Slot Vendor", "rate": 0},
                    {"vendor": "Real Vendor", "rate": 8},
                ],
            }
        ],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    match = next(i for i in listed if i["name"] == name and i["size"] == "")
    assert match["vendors"] == [
        {"vendor": "Real Vendor", "rate": 8, "ratePerBaseUnit": 8}
    ]
    assert match["unpricedVendors"] == ["Empty Slot Vendor"]


def test_vendor_saved_without_a_rate_survives_the_next_edit(erp_client):
    """The rate is optional on the item form, so a vendor typed with no rate
    must come back when the item is next opened -- it used to be stored and
    then hidden, so the form showed no vendor, and because saveItem replaces
    the whole vendor list, the following save deleted it for good.

    Both reads carry it: getItemsData (what the list and the form load) and
    saveItem's own data.item (what the desktop patches into its list and
    reopens the form from).
    """
    name = _unique_name("NoRateVendorItem")
    created = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": name,
                "itemBaseUnit": "Pcs",
                "vendors": json.dumps([{"vendor": "Avon Cycles", "rate": 0}]),
            }
        ],
        mutation=True,
    ).get_json()
    assert created["success"] is True
    assert created["data"]["item"]["vendors"] == []
    assert created["data"]["item"]["unpricedVendors"] == ["Avon Cycles"]

    # The form sends the unpriced vendor back with a blank rate, as it
    # showed it, next to a newly priced one.
    edited = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "originalName": name,
                "originalSize": "",
                "itemName": name,
                "itemBaseUnit": "Pcs",
                "itemRemarks": "edited",
                "vendors": json.dumps(
                    [
                        {"vendor": "Avon Cycles", "rate": 0},
                        {"vendor": "Hero Parts", "rate": 12},
                    ]
                ),
            }
        ],
        mutation=True,
    ).get_json()
    assert edited["success"] is True

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    match = next(i for i in listed if i["name"] == name)
    assert match["unpricedVendors"] == ["Avon Cycles"]
    assert match["vendors"] == [
        {"vendor": "Hero Parts", "rate": 12, "ratePerBaseUnit": 12}
    ]


def test_merge_prompt_counts_vendors_saved_without_a_rate(erp_client):
    """The merge prompt says how many vendors the target already has. A
    vendor with no rate is one of them -- the item list shows it."""
    existing = _unique_name("CountTarget")
    other = _unique_name("CountRenamed")
    _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": existing,
                "vendors": [
                    {"vendor": "Priced Vendor", "rate": 5},
                    {"vendor": "Unpriced Vendor", "rate": 0},
                ],
            }
        ],
        mutation=True,
    )
    _rpc(erp_client, "saveItem", [{"itemName": other}], mutation=True)

    collide = _rpc(
        erp_client,
        "saveItem",
        [{"itemName": existing, "originalName": other, "originalSize": ""}],
        mutation=True,
    ).get_json()
    assert collide["data"]["mergeable"] is True
    assert collide["data"]["targetVendorCount"] == 2


def test_save_item_vendor_rate_converted_to_base_unit(erp_client):
    """Purchase Unit 'Gross' (factor 144, Count family) -> Base Unit 'Pcs'
    (factor 1) should divide the rate by 144, exercising the real
    conversion path (not an identity no-op).
    """
    unit_name = _unique_name("Gross")
    _rpc(
        erp_client,
        "saveUnit",
        [{"unitName": unit_name, "family": "Count", "factorToBase": 144}],
        mutation=True,
    )

    item_name = _unique_name("Screw")
    _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": item_name,
                "itemBaseUnit": "Pcs",
                "itemPurchaseUnit": unit_name,
                "vendors": [{"vendor": "Bolt Vendor", "rate": 144}],
            }
        ],
        mutation=True,
    )

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    match = next(i for i in listed if i["name"] == item_name)
    assert match["vendors"][0]["rate"] == 144
    assert match["vendors"][0]["ratePerBaseUnit"] == 1.0


def test_save_item_rejects_duplicate_name_and_size(erp_client):
    name = _unique_name("Duplicate")
    first = _rpc(
        erp_client, "saveItem", [{"itemName": name, "itemSize": "M"}], mutation=True
    )
    assert first.get_json()["success"] is True

    dupe = _rpc(
        erp_client, "saveItem", [{"itemName": name, "itemSize": "M"}], mutation=True
    )
    body = dupe.get_json()
    assert body["success"] is False
    assert "already exists" in body["message"]


def test_save_item_rename_moves_paired_stock_row(erp_client):
    original = _unique_name("Original")
    renamed = _unique_name("Renamed")

    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": original, "itemInitialStock": 25}],
        mutation=True,
    )

    edit = _rpc(
        erp_client,
        "saveItem",
        [{"itemName": renamed, "originalName": original, "originalSize": ""}],
        mutation=True,
    )
    body = edit.get_json()
    assert body["success"] is True
    assert body["data"]["name"] == renamed
    assert body["data"]["size"] == ""

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    names = [i["name"] for i in listed]
    assert renamed in names
    assert original not in names


def test_save_item_rename_collision_offers_merge(erp_client):
    existing = _unique_name("ExistingTarget")
    other = _unique_name("ToBeRenamed")

    _rpc(erp_client, "saveItem", [{"itemName": existing}], mutation=True)
    _rpc(erp_client, "saveItem", [{"itemName": other}], mutation=True)

    collide = _rpc(
        erp_client,
        "saveItem",
        [{"itemName": existing, "originalName": other, "originalSize": ""}],
        mutation=True,
    )
    body = collide.get_json()
    assert body["success"] is False
    assert body["data"]["mergeable"] is True
    assert body["data"]["targetName"] == existing


def test_delete_item_success_and_not_found(erp_client):
    name = _unique_name("Deletable")
    _rpc(erp_client, "saveItem", [{"itemName": name}], mutation=True)

    deleted = _rpc(erp_client, "deleteItem", [name, ""], mutation=True)
    assert deleted.get_json()["success"] is True

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    assert name not in [i["name"] for i in listed]

    missing = _rpc(erp_client, "deleteItem", [name, ""], mutation=True)
    assert missing.get_json()["success"] is False


def test_delete_items_bulk_deletes_requested_set(erp_client):
    a = _unique_name("BulkA")
    b = _unique_name("BulkB")
    _rpc(erp_client, "saveItem", [{"itemName": a}], mutation=True)
    _rpc(erp_client, "saveItem", [{"itemName": b}], mutation=True)

    resp = _rpc(
        erp_client,
        "deleteItemsBulk",
        [[{"name": a, "size": ""}, {"name": b, "size": ""}]],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert len(body["data"]["deletedItems"]) == 2
    assert body["data"]["skipped"] == []

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    names = [i["name"] for i in listed]
    assert a not in names
    assert b not in names


def test_unit_rename_cascades_into_items_base_and_purchase_unit(erp_client):
    """Confirms Phase 1a's guarded rename cascade actually activates now
    that ITEMS is registered in config_maps.TABLE_NAMES -- not just that it
    doesn't crash (Phase 1a could only prove the latter).
    """
    old_unit = _unique_name("OldUnit")
    new_unit = _unique_name("NewUnit")
    _rpc(
        erp_client,
        "saveUnit",
        [{"unitName": old_unit, "family": "Count", "factorToBase": 1}],
        mutation=True,
    )

    item_name = _unique_name("UnitCascadeItem")
    _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": item_name,
                "itemBaseUnit": old_unit,
                "itemPurchaseUnit": old_unit,
            }
        ],
        mutation=True,
    )

    rename = _rpc(
        erp_client,
        "saveUnit",
        [
            {
                "unitName": new_unit,
                "family": "Count",
                "factorToBase": 1,
                "originalUnitName": old_unit,
            }
        ],
        mutation=True,
    )
    assert rename.get_json()["success"] is True

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    match = next(i for i in listed if i["name"] == item_name)
    assert match["baseUnit"] == new_unit
    assert match["purchaseUnit"] == new_unit


def _soft_delete_item(name: str, size: str = "") -> None:
    """An item gone from Items Master with entries still naming it. deleteItem
    refuses that now; rows from before it did are what the drift report and
    its repair exist for."""
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.items SET deleted_at = NOW() WHERE lower(item_name) = lower(%s) "
            "AND lower(size) = lower(%s) AND deleted_at IS NULL",
            (name, size),
        )


def _soft_delete_stock_row(name: str, size: str) -> None:
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.stock SET deleted_at = NOW() WHERE lower(item_name) = lower(%s) AND lower(size) = lower(%s)",
            (name, size),
        )


def test_keep_orphan_item_creates_stock_row(erp_client):
    name = _unique_name("OrphanItem")
    _rpc(erp_client, "saveItem", [{"itemName": name, "itemSize": "M"}], mutation=True)
    _soft_delete_stock_row(name, "M")

    stock_before = _rpc(erp_client, "getStockData").get_json()["data"]
    assert not any(s["name"] == name for s in stock_before)

    resp = _rpc(erp_client, "keepOrphanItem", [name, "M", 7], mutation=True)
    assert resp.get_json()["success"] is True

    stock_after = _rpc(erp_client, "getStockData").get_json()["data"]
    match = next(s for s in stock_after if s["name"] == name and s["size"] == "M")
    assert match["initialStock"] == 7


def test_keep_orphan_item_rejects_unknown_item(erp_client):
    resp = _rpc(
        erp_client, "keepOrphanItem", [_unique_name("NoSuchItem"), "", 1], mutation=True
    )
    assert resp.get_json()["success"] is False


def test_keep_orphan_items_bulk_creates_stock_rows(erp_client):
    a = _unique_name("BulkOrphanA")
    b = _unique_name("BulkOrphanB")
    _rpc(erp_client, "saveItem", [{"itemName": a}], mutation=True)
    _rpc(erp_client, "saveItem", [{"itemName": b}], mutation=True)
    _soft_delete_stock_row(a, "")
    _soft_delete_stock_row(b, "")

    resp = _rpc(
        erp_client,
        "keepOrphanItemsBulk",
        [
            [
                {"name": a, "size": "", "initialStock": 3},
                {"name": b, "size": "", "initialStock": 4},
            ]
        ],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert body["data"]["created"] == 2

    stock = _rpc(erp_client, "getStockData").get_json()["data"]
    assert {s["name"]: s["initialStock"] for s in stock if s["name"] in (a, b)} == {
        a: 3,
        b: 4,
    }


def test_merge_selected_items_combines_stock_vendors_and_deletes_loser(erp_client):
    keep = _unique_name("KeepItem")
    remove = _unique_name("RemoveItem")
    _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": keep,
                "itemInitialStock": 10,
                "vendors": [{"vendor": "Vendor Keep", "rate": 5}],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": remove,
                "itemInitialStock": 4,
                "vendors": [{"vendor": "Vendor Remove", "rate": 8}],
            }
        ],
        mutation=True,
    )

    resp = _rpc(
        erp_client,
        "mergeSelectedItems",
        [[{"name": keep, "size": ""}, {"name": remove, "size": ""}]],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True
    assert body["data"] == {"name": keep, "size": ""}

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    names = [i["name"] for i in listed]
    assert keep in names
    assert remove not in names

    match = next(i for i in listed if i["name"] == keep)
    assert {v["vendor"] for v in match["vendors"]} == {"Vendor Keep", "Vendor Remove"}

    stock = _rpc(erp_client, "getStockData").get_json()["data"]
    stock_match = next(s for s in stock if s["name"] == keep)
    assert stock_match["initialStock"] == 14


def _group_with(client, items):
    resp = _rpc(
        client, "saveStockGroup", [{"name": _unique_name("Group")}], mutation=True
    )
    group_id = resp.get_json()["data"]["id"]
    _rpc(
        client,
        "setStockGroupItems",
        [{"groupId": group_id, "items": items}],
        mutation=True,
    )
    return group_id


def _group_members(client, group_id):
    groups = _rpc(client, "getStockGroupsData").get_json()["data"]
    group = next(g for g in groups if g["id"] == group_id)
    return sorted((i["name"].lower(), i["size"].lower()) for i in group["items"])


def test_merge_selected_items_when_both_share_a_stock_group(erp_client):
    """Production 2026-09-14, reference c32622e7: merging two items that were
    both in one Stock Group relabelled the loser's membership row onto the
    keeper's, hit ux_erp_stock_group_items_group_name_size_ci, and rolled
    the whole merge back behind "Something went wrong on our end".
    """
    keep = _unique_name("KeepGrouped")
    remove = _unique_name("RemoveGrouped")
    for name in (keep, remove):
        _rpc(
            erp_client,
            "saveItem",
            [{"itemName": name, "itemSize": "16 inch"}],
            mutation=True,
        )
    group_id = _group_with(
        erp_client,
        [{"name": keep, "size": "16 inch"}, {"name": remove, "size": "16 inch"}],
    )

    resp = _rpc(
        erp_client,
        "mergeSelectedItems",
        [[{"name": keep, "size": "16 inch"}, {"name": remove, "size": "16 inch"}]],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is True, body

    assert _group_members(erp_client, group_id) == [(keep.lower(), "16 inch")]


def test_merge_selected_items_moves_a_membership_only_the_loser_had(erp_client):
    keep = _unique_name("KeepUngrouped")
    remove = _unique_name("RemoveGrouped")
    for name in (keep, remove):
        _rpc(erp_client, "saveItem", [{"itemName": name}], mutation=True)
    group_id = _group_with(erp_client, [{"name": remove, "size": ""}])

    resp = _rpc(
        erp_client,
        "mergeSelectedItems",
        [[{"name": keep, "size": ""}, {"name": remove, "size": ""}]],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    assert _group_members(erp_client, group_id) == [(keep.lower(), "")]


def test_save_item_case_only_rename_keeps_stock_group_membership(erp_client):
    """The collision cleanup must not treat a row as colliding with itself:
    "widget" -> "WIDGET" matches its own membership row case-insensitively.
    """
    original = _unique_name("widget")
    _rpc(erp_client, "saveItem", [{"itemName": original}], mutation=True)
    group_id = _group_with(erp_client, [{"name": original, "size": ""}])

    resp = _rpc(
        erp_client,
        "saveItem",
        [{"itemName": original.upper(), "originalName": original, "originalSize": ""}],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    assert _group_members(erp_client, group_id) == [(original.lower(), "")]


def test_merge_selected_items_converts_vendor_rate_across_purchase_units(erp_client):
    """A vendor rate is quoted per the item's own Purchase Unit -- merging an
    item purchased by the Dozen into one purchased by the Pcs must convert
    the rate (120/Dozen -> 10/Pcs), not carry the raw number across.
    """
    dozen = _unique_name("Dozen")
    _rpc(
        erp_client,
        "saveUnit",
        [{"unitName": dozen, "family": "Count", "factorToBase": 12}],
        mutation=True,
    )

    keep = _unique_name("KeepPcsItem")
    remove = _unique_name("RemoveDozenItem")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": keep, "itemBaseUnit": "Pcs", "itemPurchaseUnit": "Pcs"}],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": remove,
                "itemBaseUnit": "Pcs",
                "itemPurchaseUnit": dozen,
                "vendors": [{"vendor": "Dozen Vendor", "rate": 120}],
            }
        ],
        mutation=True,
    )

    resp = _rpc(
        erp_client,
        "mergeSelectedItems",
        [[{"name": keep, "size": ""}, {"name": remove, "size": ""}]],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    match = next(i for i in listed if i["name"] == keep)
    dozen_vendor = next(v for v in match["vendors"] if v["vendor"] == "Dozen Vendor")
    assert dozen_vendor["rate"] == 10


def test_merge_selected_items_converts_stock_across_purchase_units(erp_client):
    """initial_stock is tracked in each item's own Base Unit -- merging an
    item base-tracked in Dozen into one base-tracked in Pcs must convert
    the old row's stock (2 Dozen = 24 Pcs) before summing, not add the raw
    numbers together.
    """
    dozen = _unique_name("StockDozen")
    _rpc(
        erp_client,
        "saveUnit",
        [{"unitName": dozen, "family": "Count", "factorToBase": 12}],
        mutation=True,
    )

    keep = _unique_name("KeepPcsStockItem")
    remove = _unique_name("RemoveDozenStockItem")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": keep, "itemBaseUnit": "Pcs", "itemInitialStock": 10}],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": remove, "itemBaseUnit": dozen, "itemInitialStock": 2}],
        mutation=True,
    )

    resp = _rpc(
        erp_client,
        "mergeSelectedItems",
        [[{"name": keep, "size": ""}, {"name": remove, "size": ""}]],
        mutation=True,
    )
    assert resp.get_json()["success"] is True

    stock = _rpc(erp_client, "getStockData").get_json()["data"]
    stock_match = next(s for s in stock if s["name"] == keep)
    assert stock_match["initialStock"] == 34  # 10 Pcs + (2 Dozen -> 24 Pcs)


def test_merge_selected_items_rejects_wrong_count(erp_client):
    only_one = _unique_name("Solo")
    _rpc(erp_client, "saveItem", [{"itemName": only_one}], mutation=True)
    resp = _rpc(
        erp_client,
        "mergeSelectedItems",
        [[{"name": only_one, "size": ""}]],
        mutation=True,
    )
    assert resp.get_json()["success"] is False


def test_merge_item_edit_after_duplicate_rejection(erp_client):
    target = _unique_name("MergeTarget")
    original = _unique_name("MergeOriginal")
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": target, "itemInitialStock": 6}],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveItem",
        [{"itemName": original, "itemInitialStock": 2}],
        mutation=True,
    )

    collide = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": target,
                "originalName": original,
                "originalSize": "",
                "vendors": [{"vendor": "Edit Vendor", "rate": 9}],
            }
        ],
        mutation=True,
    )
    body = collide.get_json()
    assert body["success"] is False
    assert body["data"]["mergeable"] is True

    merge = _rpc(
        erp_client,
        "mergeItemEdit",
        [
            {
                "itemName": target,
                "itemSize": "",
                "originalName": original,
                "originalSize": "",
                "vendors": [{"vendor": "Edit Vendor", "rate": 9}],
            }
        ],
        mutation=True,
    )
    merge_body = merge.get_json()
    assert merge_body["success"] is True
    assert merge_body["data"] == {"name": target, "size": ""}

    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    names = [i["name"] for i in listed]
    assert target in names
    assert original not in names

    match = next(i for i in listed if i["name"] == target)
    assert any(v["vendor"] == "Edit Vendor" for v in match["vendors"])

    stock = _rpc(erp_client, "getStockData").get_json()["data"]
    stock_match = next(s for s in stock if s["name"] == target)
    assert stock_match["initialStock"] == 8


# ─────────────────────────────────────────────────────────────────────────
# Merge Duplicates. It merged whatever looked alike, without showing it: Bolt
# M6 (500 on hand) and Bolt M6x2 (300) became one item with 800, and so did
# Tyre 26 and Tyre 26 BK, Chain and Chain 1/2. Now it lists the pairs, and
# merges the ones that come back ticked.
# ─────────────────────────────────────────────────────────────────────────


def _item_in_stock(client, name, size="", qty=0):
    """An item with `qty` on hand, off a Goods bill. Returns its name."""
    items = [{"name": name, "size": size, "unit": "Pcs", "qty": qty, "price": 5}]
    body = _rpc(
        client,
        "saveBill",
        [
            {
                "billNumber": _unique_name("DUP"),
                "vendor": "Duplicate Vendor",
                "billDate": "2026-12-20",
                "billType": "GOODS",
                "items": json.dumps(items),
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body
    return name


def _on_hand(client, *names) -> list:
    """Current Stock under each name, None where the Stock page has no such row."""
    stock = {
        s["name"]: s["currentStock"]
        for s in _rpc(client, "getStockData").get_json()["data"]
    }
    return [stock.get(name) for name in names]


def _pairs_with(client, *names) -> list:
    """The pairs Merge Duplicates lists with one of `names` in them."""
    body = _rpc(client, "getDuplicateItems").get_json()
    assert body["success"] is True
    return [
        p
        for p in body["data"]
        if {p["keep"]["name"].strip(), p["remove"]["name"].strip()} & set(names)
    ]


def _merge(client, pairs) -> dict:
    return _rpc(client, "runScheduledItemCleanup", [pairs], mutation=True).get_json()


def test_look_alikes_are_listed_and_left_alone(erp_admin_client):
    bolt = _item_in_stock(erp_admin_client, _unique_name("Bolt M6"), qty=500)
    longer = _item_in_stock(erp_admin_client, bolt + "x2", qty=300)

    [pair] = _pairs_with(erp_admin_client, bolt)

    assert pair["sameName"] is False
    assert [
        (p["name"], p["currentStock"], p["baseUnit"])
        for p in (pair["remove"], pair["keep"])
    ] == [(bolt, 500, "Pcs"), (longer, 300, "Pcs")]
    assert _on_hand(erp_admin_client, bolt, longer) == [500, 300]


def test_only_the_ticked_pairs_are_merged(erp_admin_client):
    bolt = _item_in_stock(erp_admin_client, _unique_name("Bolt M6"), qty=500)
    longer = _item_in_stock(erp_admin_client, bolt + "x2", qty=300)
    cut_off = _item_in_stock(erp_admin_client, _unique_name("Chain Cov"), qty=40)
    whole = _item_in_stock(erp_admin_client, cut_off + "er", qty=60)

    body = _merge(erp_admin_client, _pairs_with(erp_admin_client, cut_off))

    assert body["success"] is True
    assert body["data"] == {"merged": 1}
    assert body["message"] == f'Merged "{cut_off}" into "{whole}".'
    assert _on_hand(erp_admin_client, bolt, longer) == [500, 300]
    assert _on_hand(erp_admin_client, cut_off, whole) == [None, 100]
    assert len(_pairs_with(erp_admin_client, bolt, cut_off)) == 1


def test_a_page_from_before_the_list_merges_nothing(erp_admin_client):
    # It asks "Scan Item Master for duplicates?" and sends no pairs.
    bolt = _item_in_stock(erp_admin_client, _unique_name("Bolt M6"), qty=500)
    longer = _item_in_stock(erp_admin_client, bolt + "x2", qty=300)

    body = _rpc(
        erp_admin_client, "runScheduledItemCleanup", [], mutation=True
    ).get_json()

    assert body["success"] is False
    assert "Reload this page" in body["message"]
    assert _on_hand(erp_admin_client, bolt, longer) == [500, 300]


def test_a_list_gone_out_of_date_merges_nothing(erp_admin_client):
    cut_off = _item_in_stock(erp_admin_client, _unique_name("Chain Cov"), qty=40)
    whole = _item_in_stock(erp_admin_client, cut_off + "er", qty=60)
    bell = _item_in_stock(erp_admin_client, _unique_name("Bell"), qty=5)
    bell_xl = _item_in_stock(erp_admin_client, bell + " XL", qty=7)
    ticked = _pairs_with(erp_admin_client, cut_off, bell)
    assert len(ticked) == 2

    # Somebody renames one of the four while the list is open.
    renamed = _unique_name("Horn")
    body = _rpc(
        erp_admin_client,
        "saveItem",
        [
            {
                "originalName": bell_xl,
                "originalSize": "",
                "itemName": renamed,
                "itemSize": "",
            }
        ],
        mutation=True,
    ).get_json()
    assert body["success"] is True, body
    body = _merge(erp_admin_client, ticked)

    assert body["success"] is False
    assert "Open Merge Duplicates again" in body["message"]
    assert _on_hand(erp_admin_client, cut_off, whole, bell, renamed) == [40, 60, 5, 7]


def test_a_look_alike_of_a_look_alike_arrives_whole(erp_admin_client):
    # "Fork" goes into "Fork Bl", which goes into "Fork Black".
    first = _item_in_stock(erp_admin_client, _unique_name("Fork"), qty=1)
    second = _item_in_stock(erp_admin_client, first + " Bl", qty=20)
    third = _item_in_stock(erp_admin_client, second + "ack", qty=300)
    ticked = _pairs_with(erp_admin_client, first, second)
    assert len(ticked) == 2

    # Sent the wrong way round: "Fork Bl" must not go before "Fork" is in it.
    assert _merge(erp_admin_client, ticked[::-1])["success"] is True

    assert _on_hand(erp_admin_client, first, second, third) == [None, None, 321]


def test_rows_of_one_name_merge_without_adding_the_stock_twice(erp_admin_client):
    """erp.items' own unique index (ux_erp_items_name_size_ci) is on
    lower(item_name)/lower(size) WITHOUT trimming whitespace, so a
    whitespace-padded name bypasses it at the DB level while still being a
    real duplicate once compared the way the app itself does (.strip()
    everywhere). Both rows then stand on the same entries: 100 on hand became
    200, the bill counted once for each.
    """
    name = _item_in_stock(erp_admin_client, _unique_name("ExactDup"), "L", 100)
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO erp.items (item_name, size, remarks) VALUES (%s, 'L', 'spare')",
            (f" {name} ",),
        )
        cur.execute(
            "INSERT INTO erp.stock (item_name, size, initial_stock) VALUES (%s, 'L', 7)",
            (f" {name} ",),
        )

    [pair] = _pairs_with(erp_admin_client, name)
    assert pair["sameName"] is True
    assert (pair["keep"]["name"], pair["remove"]["name"]) == (name, f" {name} ")
    body = _merge(erp_admin_client, [pair])

    assert body["success"] is True
    assert body["data"] == {"merged": 1}
    assert _on_hand(erp_admin_client, name, f" {name} ") == [107, None]
    listed = _rpc(erp_admin_client, "getItemsData").get_json()["data"]
    [match] = [i for i in listed if i["name"].strip() == name]
    assert match["remarks"] == "spare"


def test_a_merge_brings_the_photo_the_kept_item_lacks(erp_admin_client):
    cut_off, with_own = _unique_name("Chain Cov"), _unique_name("Bell")
    photos = {}
    for name in (cut_off, cut_off + "er", with_own, with_own + " XL"):
        photos[name] = "data:image/png;base64," + base64.b64encode(
            name.encode()
        ).decode("ascii")
        _item_in_stock(erp_admin_client, name, qty=1)
    with database.get_conn() as (_conn, cur):
        for name in (cut_off, with_own, with_own + " XL"):
            cur.execute(
                "UPDATE erp.items SET image = %s WHERE item_name = %s",
                (photos[name], name),
            )

    ticked = _pairs_with(erp_admin_client, cut_off, with_own)
    assert _merge(erp_admin_client, ticked)["data"] == {"merged": 2}

    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT item_name, image FROM erp.items WHERE deleted_at IS NULL AND item_name IN %s",
            ((cut_off + "er", with_own + " XL"),),
        )
        assert dict(cur.fetchall()) == {
            cut_off + "er": photos[cut_off],
            with_own + " XL": photos[with_own + " XL"],
        }


# ─────────────────────────────────────────────────────────────────────────
# Item identity drift diagnostic ("Check Reference Integrity"), ported
# behavior from module_items.js's getItemIdentityDriftReport /
# fixItemIdentityDriftReference.
# ─────────────────────────────────────────────────────────────────────────


def test_get_item_identity_drift_report_no_drift_on_clean_state(erp_client):
    resp = _rpc(erp_client, "getItemIdentityDriftReport")
    body = resp.get_json()
    assert body["success"] is True
    assert isinstance(body["data"], list)
    # Not asserting an empty list -- other tests in a full run may leave
    # their own items in place -- just that the RPC itself behaves.
    assert "message" in body


def test_get_item_identity_drift_report_finds_stale_bill_reference(erp_client):
    vendor = _unique_name("DriftVendor")
    bill_number = _unique_name("INV")
    item = _unique_name("DriftBillItem")

    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": item, "qty": 1, "price": 10}],
            }
        ],
        mutation=True,
    )
    # Auto-extraction creates the item in Items Master on save -- remove it
    # to manufacture a genuine stale reference.
    _soft_delete_item(item)

    drift = _rpc(erp_client, "getItemIdentityDriftReport").get_json()["data"]
    match = next(d for d in drift if d["itemName"] == item)
    assert match["sheet"] == "Bill Ledger"
    assert bill_number in match["context"]


def test_get_item_identity_drift_report_finds_stale_po_reference(erp_client):
    vendor = _unique_name("DriftVendor")
    item = _unique_name("DriftPoItem")

    create = _rpc(
        erp_client,
        "savePO",
        [{"vendor": vendor, "items": [{"name": item, "qty": 1, "price": 10}]}],
        mutation=True,
    ).get_json()
    po_number = create["data"]["poNumber"]

    _soft_delete_item(item)

    drift = _rpc(erp_client, "getItemIdentityDriftReport").get_json()["data"]
    match = next(d for d in drift if d["itemName"] == item)
    assert match["sheet"] == "PO Tracker"
    assert po_number in match["context"]


def test_get_item_identity_drift_report_finds_return_wastage_and_issue_references(
    erp_client,
):
    """Return/Wastage/Issue never auto-extract into Items Master (a genuine
    behavioral difference from PO/Bill -- see return_service.py's module
    docstring), so before they refused an item that isn't there, an entry
    could name one that never was."""
    return_item = item_on_file(erp_client, "DriftReturnItem")
    wastage_item = item_on_file(erp_client, "DriftWastageItem")
    issue_item = item_on_file(erp_client, "DriftIssueItem")

    _rpc(
        erp_client,
        "saveReturn",
        [
            {
                "vendor": "V",
                "returnDate": "01/01/2026",
                "items": [
                    {"name": return_item, "qty": 1, "price": 1, "reason": "Defective"}
                ],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveWastage",
        [
            {
                "date": "01/01/2026",
                "items": [
                    {"name": wastage_item, "qty": 1, "unit": "Pcs", "reason": "Damaged"}
                ],
            }
        ],
        mutation=True,
    )
    _rpc(
        erp_client,
        "saveIssueStock",
        [
            {
                "date": "01/01/2026",
                "issuedTo": "Contractor A",
                "items": [{"name": issue_item, "qty": 1, "unit": "Pcs"}],
            }
        ],
        mutation=True,
    )

    take_off_file(return_item, wastage_item, issue_item)

    drift = _rpc(erp_client, "getItemIdentityDriftReport").get_json()["data"]
    sheets_by_item = {d["itemName"]: d["sheet"] for d in drift}
    assert sheets_by_item.get(return_item) == "Return Ledger"
    assert sheets_by_item.get(wastage_item) == "Wastage Log"
    assert sheets_by_item.get(issue_item) == "Issued Stock Log"


def test_get_item_identity_drift_report_finds_production_components_consumed_but_skips_pool(
    erp_client,
):
    item_drift = _unique_name("DriftProdItem")
    pool_shared_name = _unique_name("DriftPoolOutput")

    process_payload = {
        "processName": _unique_name("Process"),
        "lotPrefix": uuid.uuid4().hex[:6].upper(),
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
    process_resp = _rpc(
        erp_client, "saveProcess", [process_payload], mutation=True
    ).get_json()
    assert process_resp["success"] is True, process_resp["message"]
    process_id = process_resp["data"]["processId"]

    lot = _rpc(
        erp_client,
        "saveProduction",
        [
            {
                "processId": process_id,
                "assignedTo": "Worker A",
                "qty": 1,
                "componentsConsumed": [
                    {"itemName": item_drift, "qty": 1, "sourceType": "ITEM"},
                    {"itemName": pool_shared_name, "qty": 1, "sourceType": "POOL"},
                ],
            }
        ],
        mutation=True,
    ).get_json()
    assert lot["success"] is True

    drift = _rpc(erp_client, "getItemIdentityDriftReport").get_json()["data"]
    items_flagged = {d["itemName"] for d in drift}
    assert item_drift in items_flagged
    # The POOL row's itemName is an upstream process's Output Item Name
    # (Warehouse Pool identity), not an Items Master reference -- must
    # never be flagged just because it also isn't in Items Master.
    assert pool_shared_name not in items_flagged


def test_fix_item_identity_drift_reference_repoints_bill_ledger_row(erp_client):
    vendor = _unique_name("DriftVendor")
    bill_number = _unique_name("INV")
    stale_item = _unique_name("StaleItem")
    target_item = _unique_name("TargetItem")

    _rpc(
        erp_client,
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": bill_number,
                "billDate": "01/01/2026",
                "items": [{"name": stale_item, "qty": 1, "price": 10}],
            }
        ],
        mutation=True,
    )
    _soft_delete_item(stale_item)
    _rpc(erp_client, "saveItem", [{"itemName": target_item}], mutation=True)

    fix = _rpc(
        erp_client,
        "fixItemIdentityDriftReference",
        [stale_item, "", target_item, ""],
        mutation=True,
    )
    body = fix.get_json()
    assert body["success"] is True
    assert stale_item in body["message"]
    assert target_item in body["message"]

    bills = _rpc(erp_client, "getBillData").get_json()["data"]
    match = next(b for b in bills if b["billNumber"] == bill_number)
    assert match["items"][0]["name"] == target_item

    drift = _rpc(erp_client, "getItemIdentityDriftReport").get_json()["data"]
    assert not any(d["itemName"] == stale_item for d in drift)


def test_fix_item_identity_drift_reference_rejects_unknown_target(erp_client):
    resp = _rpc(
        erp_client,
        "fixItemIdentityDriftReference",
        ["SomeStaleItem", "", "NoSuchTarget", ""],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "not found in Items Master" in body["message"]


def test_fix_item_identity_drift_reference_requires_stale_name(erp_client):
    resp = _rpc(
        erp_client,
        "fixItemIdentityDriftReference",
        ["", "", "AnyTarget", ""],
        mutation=True,
    )
    body = resp.get_json()
    assert body["success"] is False
    assert "required" in body["message"]


# ── An item with entries stays, and keeps its Base Unit ────────────────────


def _ok(resp):
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return body


def _with_bill(client, item):
    _ok(
        _rpc(
            client,
            "saveBill",
            [
                {
                    "vendor": _unique_name("Vendor"),
                    "billNumber": _unique_name("BILL"),
                    "billDate": "01/01/2026",
                    "items": [{"name": item, "qty": 9, "price": 5, "unit": "Pcs"}],
                }
            ],
            mutation=True,
        )
    )


def _with_po(client, item):
    _ok(
        _rpc(
            client,
            "savePO",
            [
                {
                    "vendor": _unique_name("Vendor"),
                    "items": [{"name": item, "qty": 1, "price": 10, "unit": "Pcs"}],
                }
            ],
            mutation=True,
        )
    )


def _with_return(client, item):
    _ok(
        _rpc(
            client,
            "saveReturn",
            [
                {
                    "vendor": _unique_name("Vendor"),
                    "returnDate": "01/01/2026",
                    "items": [{"name": item, "qty": 1, "price": 5}],
                }
            ],
            mutation=True,
        )
    )


def _with_issue(client, item):
    _ok(
        _rpc(
            client,
            "saveIssueStock",
            [
                {
                    "issuedTo": "Line 1",
                    "date": "01/01/2026",
                    "items": [{"name": item, "qty": 1, "unit": "Pcs"}],
                }
            ],
            mutation=True,
        )
    )


def _with_wastage(client, item):
    _ok(
        _rpc(
            client,
            "saveWastage",
            [
                {
                    "date": "01/01/2026",
                    "items": [
                        {"name": item, "qty": 1, "unit": "Pcs", "reason": "Bent"}
                    ],
                }
            ],
            mutation=True,
        )
    )


def _with_lot(client, item):
    process = _ok(
        _rpc(
            client,
            "saveProcess",
            [
                {
                    "processName": _unique_name("Process"),
                    "lotPrefix": uuid.uuid4().hex[:6].upper(),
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
            ],
            mutation=True,
        )
    )
    _ok(
        _rpc(
            client,
            "saveProduction",
            [
                {
                    "processId": process["data"]["processId"],
                    "assignedTo": "Worker A",
                    "qty": 1,
                    "componentsConsumed": [
                        {"itemName": item, "qty": 1, "sourceType": "ITEM"}
                    ],
                }
            ],
            mutation=True,
        )
    )


def _with_count(client, item):
    _ok(_rpc(client, "adjustStockManually", [item, "", 5, "count"], mutation=True))


ENTRIES = [
    _with_bill,
    _with_po,
    _with_return,
    _with_issue,
    _with_wastage,
    _with_lot,
    _with_count,
]


def _plain_item(client, **form):
    name = _unique_name("EntryItem")
    _ok(
        _rpc(
            client,
            "saveItem",
            [{"itemName": name, "itemBaseUnit": "Pcs", **form}],
            mutation=True,
        )
    )
    return name


def _edit_base_unit(client, item, unit, **form):
    return _rpc(
        client,
        "saveItem",
        [
            {
                "itemName": item,
                "originalName": item,
                "itemBaseUnit": unit,
                **form,
            }
        ],
        mutation=True,
    ).get_json()


@pytest.mark.parametrize("entry", ENTRIES, ids=lambda fn: fn.__name__)
def test_an_item_with_an_entry_cannot_be_deleted(erp_client, entry):
    item = _plain_item(erp_client)
    entry(erp_client, item)

    refused = _rpc(erp_client, "deleteItem", [item, ""], mutation=True).get_json()

    assert refused["success"] is False
    assert "its own stock and entries" in refused["message"]
    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    assert item in [i["name"] for i in listed]
    stock = _rpc(erp_client, "getStockData").get_json()["data"]
    assert item in [s["name"] for s in stock]


def test_an_item_with_opening_stock_cannot_be_deleted(erp_client):
    item = _plain_item(erp_client, itemInitialStock=5)

    refused = _rpc(erp_client, "deleteItem", [item, ""], mutation=True).get_json()

    assert refused["success"] is False


def test_bulk_delete_skips_an_item_with_entries_and_deletes_the_rest(erp_client):
    used = _plain_item(erp_client)
    _with_bill(erp_client, used)
    unused = _plain_item(erp_client)

    body = _ok(
        _rpc(
            erp_client,
            "deleteItemsBulk",
            [[{"name": used, "size": ""}, {"name": unused, "size": ""}]],
            mutation=True,
        )
    )

    assert [i["name"] for i in body["data"]["deletedItems"]] == [unused]
    assert [i["name"] for i in body["data"]["skipped"]] == [used]
    assert "its own stock and entries" in body["message"]


def test_an_entry_on_a_deleted_document_no_longer_holds_the_item(erp_client):
    item = _plain_item(erp_client)
    _with_bill(erp_client, item)
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.bill_headers SET deleted_at = NOW() WHERE id IN "
            "(SELECT header_id FROM erp.bill_lines WHERE item_name = %s)",
            (item,),
        )

    _ok(_rpc(erp_client, "deleteItem", [item, ""], mutation=True))


def test_a_lot_drawing_from_the_pool_does_not_hold_an_item_of_that_name(erp_client):
    item = _plain_item(erp_client)
    process = _ok(
        _rpc(
            erp_client,
            "saveProcess",
            [
                {
                    "processName": _unique_name("Process"),
                    "lotPrefix": uuid.uuid4().hex[:6].upper(),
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
            ],
            mutation=True,
        )
    )
    _ok(
        _rpc(
            erp_client,
            "saveProduction",
            [
                {
                    "processId": process["data"]["processId"],
                    "assignedTo": "Worker A",
                    "qty": 1,
                    "componentsConsumed": [
                        {"itemName": item, "qty": 1, "sourceType": "POOL"}
                    ],
                }
            ],
            mutation=True,
        )
    )

    _ok(_rpc(erp_client, "deleteItem", [item, ""], mutation=True))


@pytest.mark.parametrize("entry", ENTRIES, ids=lambda fn: fn.__name__)
def test_an_item_with_an_entry_keeps_its_base_unit(erp_client, entry):
    item = _plain_item(erp_client)
    entry(erp_client, item)

    refused = _edit_base_unit(erp_client, item, "Dozen")

    assert refused["success"] is False
    assert "Purchase Unit" in refused["message"]
    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    assert next(i for i in listed if i["name"] == item)["baseUnit"] == "Pcs"


def test_opening_stock_is_held_in_the_base_unit_too(erp_client):
    item = _plain_item(erp_client, itemInitialStock=5)

    assert _edit_base_unit(erp_client, item, "Dozen")["success"] is False


def test_an_item_with_no_entries_can_change_its_base_unit(erp_client):
    item = _plain_item(erp_client)

    _ok_body = _edit_base_unit(erp_client, item, "Dozen")

    assert _ok_body["success"] is True, _ok_body["message"]
    listed = _rpc(erp_client, "getItemsData").get_json()["data"]
    assert next(i for i in listed if i["name"] == item)["baseUnit"] == "Dozen"


def test_the_same_base_unit_in_other_case_is_not_a_change(erp_client):
    item = _plain_item(erp_client)
    _with_bill(erp_client, item)

    body = _edit_base_unit(erp_client, item, "PCS")

    assert body["success"] is True, body["message"]


def test_a_rename_cannot_carry_a_base_unit_change_past_the_guard(erp_client):
    item = _plain_item(erp_client)
    _with_bill(erp_client, item)

    refused = _rpc(
        erp_client,
        "saveItem",
        [
            {
                "itemName": _unique_name("Renamed"),
                "originalName": item,
                "itemBaseUnit": "Dozen",
            }
        ],
        mutation=True,
    ).get_json()

    assert refused["success"] is False
    assert "Purchase Unit" in refused["message"]
