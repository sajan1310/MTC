"""Items Master, ported from Apps_Script/module_items.js.

Vendor storage is NOT a JSON-in-cell blob in the source -- it's adjacent grid
column pairs, a spreadsheet-export concern that doesn't apply here. The
{vendor, rate} JSON shape only exists at the RPC boundary; erp.item_vendors
is a normal child table, rewritten wholesale on every saveItem (matching the
source's own "clear vendor columns, write fresh" behavior).

saveItem's `formData` keys (itemName/itemSize/itemRemarks/itemNarration/
itemSpec/itemInitialStock/itemBaseUnit/itemPurchaseUnit/
itemWeightPerBaseUnit/vendors/originalName/originalSize) are a *different*
naming convention than getItemsData's response fields (name/size/remarks/
narration/specification/baseUnit/purchaseUnit/weightPerBaseUnit/vendors) --
both preserved exactly as in the source for frontend compatibility.

Deliberately not ported: Apps Script's sanitizeString() call on every string
field exists to guard against Sheets formula injection (a value starting
with '=' being interpreted as a spreadsheet formula) -- meaningless for a
Postgres text column, which is never evaluated as a formula. Plain
str().strip() is used instead; all values are still sent through
parameterized queries, so there's no SQL-injection concern either.

mergeItemEdit, mergeSelectedItems, keepOrphanItem(sBulk), and
runScheduledItemCleanup (data hygiene tooling) are ported below too.
autoMergeDuplicateItems/autoFixTruncatedDuplicateItems aren't their own RPC
methods: getDuplicateItems lists what both looked for, and
runScheduledItemCleanup merges what is ticked on that list. importItemsFromStock (module_items.js:1928) is ported below,
now that erp.stock is real (Phase 1c). _propagateItemIdentityChange
(module_items.js:1125) is ported below too, now that erp.po_lines is real
(Phase 2b) -- guarded per target table exactly like every other rename
cascade, so its still-missing targets (Bill/BOM/Process Components) stay
no-ops until their own rounds land, the same tolerance the source's own
`typeof fn !== 'function'` guard provides.
"""

from __future__ import annotations

import base64
import bisect
import io
import json
import math
import re
import threading
from collections import OrderedDict

import psycopg2.extras

import database
from . import edit_guard
from . import production_service
from . import rename_utils
from . import stock_rows
from . import units_service
from .current_user import get_current_user_id
from .. import config_maps
from .. import date_utils
from ..envelope import build_response
from ..registry import rpc_method

# Minimum vendor rate to surface -- prevents an empty/zero rate (a vendor
# pair slot with no real rate entered) from showing up as if it were a
# real quoted price. Matches module_items.js's own MIN_VENDOR_RATE exactly.
MIN_VENDOR_RATE = 0.01


# ─────────────────────────────────────────────────────────────────────────
# Validators (module_items.js's _validate*)
# ─────────────────────────────────────────────────────────────────────────


def _validate_item_name(name) -> str:
    s = str(name or "").strip()
    if not s:
        raise ValueError("Item name must not be empty.")
    return s


def _validate_vendor_rate(rate) -> float:
    try:
        r = float(rate)
    except (TypeError, ValueError):
        r = math.nan
    if not math.isfinite(r) or r < 0:
        raise ValueError("Vendor rate must be a non-negative number.")
    return r


def _validate_base_unit(value) -> str:
    s = str(value or "").strip()
    return s or "Pcs"


def _validate_purchase_unit(value, base_unit: str) -> str:
    s = str(value or "").strip()
    return s or base_unit


def _validate_weight_per_base_unit(value) -> float:
    if value in (None, ""):
        return 0.0
    try:
        n = float(value)
    except (TypeError, ValueError):
        raise ValueError("Weight per Base Unit must be a non-negative number.")
    if not math.isfinite(n) or n < 0:
        raise ValueError("Weight per Base Unit must be a non-negative number.")
    return n


def _validate_initial_stock(value) -> float:
    # Negative allowed on purpose -- an over-consumed item (e.g. production
    # issued more than was on hand) can leave stock negative; the user
    # should see and correct that, not be blocked from saving.
    if value in (None, ""):
        return 0.0
    try:
        n = float(value)
    except (TypeError, ValueError):
        raise ValueError("Initial stock must be a valid number.")
    if not math.isfinite(n):
        raise ValueError("Initial stock must be a valid number.")
    return n


# ─────────────────────────────────────────────────────────────────────────
# Lookups
# ─────────────────────────────────────────────────────────────────────────


def _find_item(cur, name: str, size: str):
    cur.execute(
        "SELECT id FROM erp.items WHERE lower(item_name) = lower(%s) AND lower(size) = lower(%s) AND deleted_at IS NULL",
        (name, size),
    )
    row = cur.fetchone()
    return row["id"] if row else None


def _item_name_size_still_exists(cur, name: str, size: str) -> bool:
    return _find_item(cur, name, size) is not None


def _count_vendors(cur, item_id) -> int:
    # Every vendor mapped, with a rate or without -- the item list and the
    # edit form show both, so the merge prompt's count must agree with them.
    cur.execute(
        "SELECT COUNT(*) AS n FROM erp.item_vendors WHERE item_id = %s",
        (item_id,),
    )
    return cur.fetchone()["n"]


def _get_stock_initial(cur, name: str, size: str) -> float:
    cur.execute(
        "SELECT initial_stock FROM erp.stock WHERE lower(item_name) = lower(%s) AND lower(size) = lower(%s) AND deleted_at IS NULL",
        (name, size),
    )
    row = cur.fetchone()
    return float(row["initial_stock"]) if row else 0.0


def get_item_unit_info_map(cur) -> dict:
    """{name_lower|size_lower: {"baseUnit", "purchaseUnit", "weightPerBaseUnit"}}
    for every active item -- ports _getItemUnitInfoMap. Not an RPC method;
    for PO/Bill's _normalizeItems-equivalent to resolve an item's Base Unit
    for qty/rate conversion.
    """
    cur.execute(
        "SELECT item_name, size, base_unit, purchase_unit, weight_per_base_unit FROM erp.items WHERE deleted_at IS NULL"
    )
    result = {}
    for row in cur.fetchall():
        name = (row["item_name"] or "").strip()
        if not name:
            continue
        size = (row["size"] or "").strip()
        base_unit = (row["base_unit"] or "").strip() or "Pcs"
        purchase_unit = (row["purchase_unit"] or "").strip() or base_unit
        result[f"{name.lower()}|{size.lower()}"] = {
            "baseUnit": base_unit,
            "purchaseUnit": purchase_unit,
            "weightPerBaseUnit": float(row["weight_per_base_unit"] or 0),
        }
    return result


def refuse_unknown_items(cur, lines, already=(), pool_lines=False) -> None:
    """Raises for the first of `lines`, (name, size) each, that Items Master
    doesn't have. Stock is kept per item and size: a return of "Rim Stel", or
    of a rim without its size, was saved and took nothing off any shelf.

    `already` are the lines the record held before an edit. They may stay, so
    that a record from before this check can still be corrected. `pool_lines`
    says that the form can also take goods from the Warehouse Pool.
    """

    def key(line) -> tuple:
        return tuple(str(part or "").strip().lower() for part in line)

    kept = {key(line) for line in already}
    asked = [line for line in lines if key(line) not in kept]
    if not asked:
        return

    cur.execute(
        """
        SELECT lower(btrim(item_name)) AS name_k, btrim(COALESCE(size, '')) AS size
          FROM erp.items
         WHERE deleted_at IS NULL AND lower(btrim(item_name)) = ANY(%s)
         ORDER BY length(btrim(COALESCE(size, ''))), size
        """,
        ([key(line)[0] for line in asked],),
    )
    sizes_of: dict = {}
    for row in cur.fetchall():
        sizes_of.setdefault(row["name_k"], []).append(row["size"])

    for line in asked:
        name, size = line
        name_k, size_k = key(line)
        sizes = sizes_of.get(name_k)
        if sizes is None:
            cur.execute(
                "SELECT 1 FROM erp.process_master WHERE deleted_at IS NULL "
                "AND lower(btrim(output_item_name)) = %s LIMIT 1",
                (name_k,),
            )
            if cur.fetchone():
                raise ValueError(
                    f'"{name}" is made here and kept in the Warehouse Pool, not in '
                    "Items Stock. "
                    + (
                        "Add it from the Warehouse Pool instead."
                        if pool_lines
                        else "Only items of Items Master can be used here."
                    )
                )
            raise ValueError(
                f'"{name}" is not in Items Master, so its stock would not change. '
                "Pick the item from the list, or add it in Items first."
            )
        if size_k in (s.lower() for s in sizes):
            continue
        listed = ", ".join(s or "no size" for s in sizes[:12])
        if len(sizes) > 12:
            listed += "…"
        if not size_k:
            raise ValueError(f'Choose the size of "{name}": {listed}.')
        raise ValueError(
            f'"{name}" has no size "{size}" in Items Master, so its stock would '
            f"not change. On file: {listed}."
        )


def lookup_item_unit_info(unit_map: dict, name: str, size: str) -> dict:
    """Falls back to Pcs/Pcs/0 for an item not yet registered -- matches
    _lookupItemUnitInfo.
    """
    key = f"{str(name or '').strip().lower()}|{str(size or '').strip().lower()}"
    return unit_map.get(key) or {
        "baseUnit": "Pcs",
        "purchaseUnit": "Pcs",
        "weightPerBaseUnit": 0,
    }


def pool_unit_info(unit_map: dict, units_map: dict, name: str) -> dict:
    """What a quantity of a Warehouse Pool item converts by: always to
    pieces. A lot, a count and a write-off are pieces with no unit at all, so
    the Base Unit its name may have in Items Master is not the pool's. With
    "Painted Frame" on file in Dozen, 24 frames billed came in as 2 and a lot
    that used 36 took off 3. Only the item's weight is read from there, as
    the weight of one piece."""
    info = lookup_item_unit_info(unit_map, name, "")
    pieces = {"baseUnit": "Pcs", "purchaseUnit": "Pcs", "weightPerBaseUnit": 0}
    if not info["weightPerBaseUnit"]:
        return pieces
    try:
        per_base = units_service.convert_qty_to_base_unit(
            1, info["baseUnit"], pieces, units_map
        )
    except ValueError:  # An item kept by weight: a piece of it has none.
        return pieces
    return {**pieces, "weightPerBaseUnit": info["weightPerBaseUnit"] / per_base}


def unit_info_for_purchase_line(
    unit_map: dict, name: str, size: str, unit: str
) -> dict:
    """lookup_item_unit_info for a PO or bill line, which may introduce the
    item: one Items Master doesn't have yet is taken to be counted in the
    line's own unit, the Base Unit the save then creates it with
    (_auto_extract_item). Converted against the "Pcs" fallback instead, 10
    Gross of a new spoke was stored as 1,440 and read as 1,440 Gross.

    Registered in `unit_map`, so the document's later lines for the same new
    item convert against the same Base Unit, as the item will have."""
    key = f"{str(name or '').strip().lower()}|{str(size or '').strip().lower()}"
    info = unit_map.get(key)
    if info is None:
        unit = str(unit or "").strip() or "Pcs"
        info = unit_map[key] = {
            "baseUnit": unit,
            "purchaseUnit": unit,
            "weightPerBaseUnit": 0,
        }
    return info


def get_item_narration_map(cur) -> dict:
    """{name_lower|size_lower: narration} for every item with a non-blank
    narration -- ports _getItemNarrationMap. Only non-blank narrations are
    included: a blank one carries no information and must never overwrite a
    note somebody typed by hand into a consumer, so "absent from the map"
    reads as "keep what you have" everywhere this is used, with no second
    check needed.
    """
    cur.execute(
        "SELECT item_name, size, narration FROM erp.items WHERE deleted_at IS NULL"
    )
    result = {}
    for row in cur.fetchall():
        name = (row["item_name"] or "").strip()
        narration = (row["narration"] or "").strip()
        if not name or not narration:
            continue
        size = (row["size"] or "").strip()
        result[f"{name.lower()}|{size.lower()}"] = narration
    return result


def get_item_master_refresh_map(cur) -> dict:
    """{name_lower|size_lower: {"canonicalName", "narration", "baseUnit"}}
    for every item -- ports _getItemMasterRefreshMap. Combines the 3 fields
    production_service.refresh_production_components_from_items_master
    resyncs onto every already-logged lot's stored components.
    canonicalName and baseUnit are always included (a blank Base Unit still
    defaults to 'Pcs', same as get_item_unit_info_map); narration is blank
    when Items Master has none, same non-blank-wins semantics as
    get_item_narration_map.
    """
    cur.execute(
        "SELECT item_name, size, narration, base_unit FROM erp.items WHERE deleted_at IS NULL"
    )
    result = {}
    for row in cur.fetchall():
        name = (row["item_name"] or "").strip()
        if not name:
            continue
        size = (row["size"] or "").strip()
        result[f"{name.lower()}|{size.lower()}"] = {
            "canonicalName": name,
            "narration": (row["narration"] or "").strip(),
            "baseUnit": (row["base_unit"] or "").strip() or "Pcs",
        }
    return result


def _propagate_item_identity_change(
    cur,
    old_name: str,
    old_size: str,
    new_name: str,
    new_size: str,
    *,
    carry_counts: bool = False,
) -> None:
    """Re-points every reference to (old_name, old_size) at (new_name,
    new_size). Shared by a rename, a merge and a stale-reference repair.

    `carry_counts` moves the item's stock counts (erp.stock_adjustments) as
    well, and only a RENAME passes it. A renamed item is the same shelf
    under a new name, so its counts go with it -- left behind, the renamed
    item would lose the count its Current Stock starts from and jump to an
    uncounted figure (stock_service._get_stock_terms). A merge or a repair
    is a different item's history arriving: its counts were never counts of
    this shelf and must never become its anchor, so they stay where they
    were (_merge_stock_and_delete marks them) and the stock is carried across
    instead.
    """
    if carry_counts:
        rename_utils.rename_composite_key(
            cur,
            "erp.stock_adjustments",
            "item_name",
            "size",
            old_name,
            old_size,
            new_name,
            new_size,
        )

    for sheet_key in (
        "PO_LINES",
        "BILL_LINES",
        "BOM_LINES",
        "ISSUE_LINES",
    ):
        table = config_maps.TABLE_NAMES.get(sheet_key)
        if table:
            rename_utils.rename_composite_key(
                cur, table, "item_name", "size", old_name, old_size, new_name, new_size
            )

    # Returns and Wastage: only ITEM lines, for the reason Process Components
    # below gives -- a line that takes goods off the Warehouse Pool
    # (migrations 048 and 062) names an upstream process's Output Item Name,
    # which process_service's _rename_pool_output_item_name_everywhere
    # renames.
    for sheet_key in ("RETURN_LINES", "WASTAGE_LINES"):
        if table := config_maps.TABLE_NAMES.get(sheet_key):
            rename_utils.rename_composite_key(
                cur,
                table,
                "item_name",
                "size",
                old_name,
                old_size,
                new_name,
                new_size,
                extra_where=" AND source_type != 'POOL'",
            )

    # Stock Group membership is a set, one row per item/size per group, and
    # the only rename target here with a unique index on the key. Merging two
    # items that sit in the same group -- the usual case, since near-
    # duplicates get grouped together -- would relabel the loser's row onto
    # the keeper's, collide on ux_erp_stock_group_items_group_name_size_ci,
    # and roll back the whole merge. Drop the loser's row wherever the keeper
    # is already a member first; the group still lists the item, once.
    group_items_table = config_maps.TABLE_NAMES.get("STOCK_GROUP_ITEMS")
    if group_items_table:
        rename_utils.drop_composite_key_collisions(
            cur,
            group_items_table,
            "group_id",
            "item_name",
            "size",
            old_name,
            old_size,
            new_name,
            new_size,
        )
        rename_utils.rename_composite_key(
            cur,
            group_items_table,
            "item_name",
            "size",
            old_name,
            old_size,
            new_name,
            new_size,
        )

    # Process Components: only ITEM-sourced rows -- a POOL row's item_name is
    # a different identity space (an upstream process's Output Item Name),
    # handled by process_service's own _rename_pool_output_item_name_everywhere,
    # and must never be touched by an Items Master rename even on a
    # name+size coincidence (backfillProcessComponentItemRefs).
    comp_table = config_maps.TABLE_NAMES.get("PROCESS_COMPONENTS")
    if comp_table:
        rename_utils.rename_composite_key(
            cur,
            comp_table,
            "item_name",
            "size",
            old_name,
            old_size,
            new_name,
            new_size,
            extra_where=" AND source_type != 'POOL'",
        )

    # Production's Components Consumed / Production Sheet custom components
    # live as JSONB, not a plain column -- can't go through rename_utils'
    # SQL-only helpers. Guarded the same way as every other target here:
    # a no-op until erp.production exists.
    if config_maps.TABLE_NAMES.get("PRODUCTION"):
        production_service.backfill_production_consumed_item_refs(
            cur, old_name, old_size, new_name, new_size
        )


_ITEM_IN_USE = (
    "referenced by a Product's BOM, a Process recipe, a Stock Group, "
    "or its own stock and entries"
)


def _get_item_keys_with_entries(cur, keys: set, in_base_unit_only: bool = False) -> set:
    """Which of `keys` ("nameLower|sizeLower") a live document or stock figure
    stands on: a bill, PO, issue, ITEM return or wastage, ITEM lot component,
    a stock adjustment, or opening stock. POOL rows name a Warehouse Pool
    bucket, not an item. Every one of these is a quantity in the item's Base
    Unit or a reason its row must stay on the Stock page.

    `in_base_unit_only` leaves out the one that is not such a quantity: a
    Labor line outside Items Stock, which is in pieces (pool_unit_info).
    """
    if not keys:
        return set()
    cur.execute(
        """
        WITH entry AS (
            SELECT l.item_name, l.size FROM erp.bill_lines l
              JOIN erp.bill_headers h ON h.id = l.header_id
             WHERE h.deleted_at IS NULL
               AND NOT (%s AND l.bill_type = 'LABOR' AND NOT l.affects_stock)
            UNION ALL
            SELECT l.item_name, l.size FROM erp.po_lines l
              JOIN erp.po_headers h ON h.id = l.header_id
             WHERE h.deleted_at IS NULL
            UNION ALL
            SELECT l.item_name, l.size FROM erp.return_lines l
              JOIN erp.return_headers h ON h.id = l.header_id
             WHERE h.deleted_at IS NULL AND l.source_type != 'POOL'
            UNION ALL
            SELECT l.item_name, l.size FROM erp.issue_lines l
              JOIN erp.issue_headers h ON h.id = l.header_id
             WHERE h.deleted_at IS NULL
            UNION ALL
            SELECT l.item_name, l.size FROM erp.wastage_lines l
              JOIN erp.wastage_headers h ON h.id = l.header_id
             WHERE h.deleted_at IS NULL AND l.source_type != 'POOL'
            UNION ALL
            SELECT c ->> 'itemName', c ->> 'size' FROM erp.production p
             CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(p.components_consumed) = 'array'
                    THEN p.components_consumed ELSE '[]'::jsonb END) c
             WHERE p.deleted_at IS NULL
               AND upper(btrim(COALESCE(c ->> 'sourceType', ''))) != 'POOL'
            UNION ALL
            SELECT item_name, size FROM erp.stock_adjustments
             WHERE deleted_at IS NULL
            UNION ALL
            SELECT item_name, size FROM erp.stock
             WHERE deleted_at IS NULL AND initial_stock <> 0
        )
        SELECT DISTINCT
               lower(btrim(item_name)) || '|' || lower(btrim(COALESCE(size, ''))) AS key
          FROM entry
         WHERE lower(btrim(item_name)) || '|' || lower(btrim(COALESCE(size, ''))) = ANY(%s)
        """,
        (in_base_unit_only, sorted(keys)),
    )
    return {row["key"] for row in cur.fetchall()}


def _refuse_base_unit_change(
    cur, item_id: int, name: str, size: str, base_unit: str
) -> None:
    """Saved bills, returns, wastage, issues and counts hold their quantity in
    the Base Unit they were saved under, while lots convert into the current
    one on every read: an edit from Pcs to Dozen moved Stock from 108 to 119
    with nothing to show why. A new item has nothing to move, so it can."""
    cur.execute("SELECT base_unit FROM erp.items WHERE id = %s", (item_id,))
    current = str(cur.fetchone()["base_unit"] or "").strip() or "Pcs"
    if current.lower() == base_unit.lower():
        return
    if _get_item_keys_with_entries(
        cur, {f"{name.lower()}|{size.lower()}"}, in_base_unit_only=True
    ):
        raise ValueError(
            f'"{name}" already has stock or entries in {current}, so its Base Unit '
            f"can't change to {base_unit}: saved quantities would stay in {current}, "
            "lots would be re-read, and Stock would move. Keep the Base Unit and "
            f"set {base_unit} as the Purchase Unit instead."
        )


def _get_item_keys_in_use(cur, items: list) -> set:
    """ "nameLower|sizeLower" keys referenced by a BOM component row, an
    ITEM-sourced Process Components row, a saved Stock Group, or entries of
    the item's own (_get_item_keys_with_entries) -- unsafe to delete: the
    item would leave the Stock page with its stock and entries still there.
    Guarded via config_maps.TABLE_NAMES exactly like Phase 1a's
    rename cascades; all three targets are real as of Phase 3c (BOM),
    Phase 3a (Process Components), and this round (Stock Groups).
    """
    requested = {
        f"{str(it.get('name') or '').strip().lower()}|{str(it.get('size') or '').strip().lower()}"
        for it in items
        if str(it.get("name") or "").strip()
    }
    in_use: set = set()
    if not requested:
        return in_use

    bom_lines_table = config_maps.TABLE_NAMES.get("BOM_LINES")
    bom_products_table = config_maps.TABLE_NAMES.get("BOM_PRODUCTS")
    if bom_lines_table and bom_products_table:
        # erp.bom_lines has no deleted_at of its own -- same join-through-
        # the-parent treatment as the PROCESS_COMPONENTS branch below.
        cur.execute(
            f"""
            SELECT bl.item_name, bl.size
            FROM {bom_lines_table} bl
            JOIN {bom_products_table} bp ON bp.id = bl.header_id
            WHERE bp.deleted_at IS NULL
            """
        )
        for row in cur.fetchall():
            key = f"{(row['item_name'] or '').strip().lower()}|{(row['size'] or '').strip().lower()}"
            if key in requested:
                in_use.add(key)

    comp_table = config_maps.TABLE_NAMES.get("PROCESS_COMPONENTS")
    master_table = config_maps.TABLE_NAMES.get("PROCESS_MASTER")
    if comp_table and master_table:
        # erp.process_components has no deleted_at of its own (a child with
        # no independent lifecycle, same as erp.po_lines) -- visibility
        # comes from its parent's deleted_at via this join, not a direct
        # column reference.
        cur.execute(
            f"""
            SELECT pc.item_name, pc.size
            FROM {comp_table} pc
            JOIN {master_table} pm ON pm.id = pc.master_id
            WHERE pm.deleted_at IS NULL AND upper(pc.source_type) != 'POOL'
            """
        )
        for row in cur.fetchall():
            key = f"{(row['item_name'] or '').strip().lower()}|{(row['size'] or '').strip().lower()}"
            if key in requested:
                in_use.add(key)

    group_items_table = config_maps.TABLE_NAMES.get("STOCK_GROUP_ITEMS")
    if group_items_table:
        # erp.stock_group_items has no deleted_at of its own (rewritten
        # wholesale alongside its parent group, same as erp.item_vendors) --
        # visibility comes from the parent group's deleted_at via this join.
        cur.execute(
            f"""
            SELECT gi.item_name, gi.size
            FROM {group_items_table} gi
            JOIN erp.stock_group_master gm ON gm.id = gi.group_id
            WHERE gm.deleted_at IS NULL
            """
        )
        for row in cur.fetchall():
            key = f"{(row['item_name'] or '').strip().lower()}|{(row['size'] or '').strip().lower()}"
            if key in requested:
                in_use.add(key)

    return in_use | _get_item_keys_with_entries(cur, requested)


# ─────────────────────────────────────────────────────────────────────────
# Item identity drift diagnostic ("Check Reference Integrity")
# ─────────────────────────────────────────────────────────────────────────
#
# Read-only diagnostic -- never blocks a save, never auto-fixes anything.
# Verifies that every (Item Name, Size) reference outside Items Master
# still resolves to a row that actually exists there.
#
# Exists because a rename/merge cascade (_propagate_item_identity_change)
# only knows how to repoint the sheets it's explicitly wired to backfill --
# a sheet added later without a matching backfill, or historical rows
# saved before a given backfill existed, would otherwise drift silently
# out of sync with Items Master and nobody would notice until Stock math
# went wrong. This scans every table that stores an Items Master (name,
# size) reference and flags any that don't currently resolve to a real
# item -- whether that's leftover damage from before a fix existed, or a
# brand new gap in a cascade that hasn't been added yet.
#
# POOL-sourced rows (Process Components / Production Components Consumed /
# Wastage written off the pool) are skipped -- their "item name" is an
# upstream process's Output Item Name (Warehouse Pool), not an Items Master
# reference.


def _get_valid_item_identity_keys(cur) -> set:
    cur.execute("SELECT item_name, size FROM erp.items WHERE deleted_at IS NULL")
    keys = set()
    for row in cur.fetchall():
        name = (row["item_name"] or "").strip().lower()
        if not name:
            continue
        size = (row["size"] or "").strip().lower()
        keys.add(f"{name}|{size}")
    return keys


@rpc_method("getItemIdentityDriftReport")
def get_item_identity_drift_report():
    findings: list = []

    def check(sheet_label: str, context: str, item_name, size, valid_keys: set) -> None:
        name = str(item_name or "").strip()
        if not name:
            return
        key = f"{name.lower()}|{str(size or '').strip().lower()}"
        if key in valid_keys:
            return
        findings.append(
            {
                "sheet": sheet_label,
                "context": context,
                "itemName": name,
                "size": str(size or "").strip(),
            }
        )

    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        valid_keys = _get_valid_item_identity_keys(cur)

        cur.execute(
            """
            SELECT h.bill_number, l.item_name, l.size
            FROM erp.bill_lines l JOIN erp.bill_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL
            """
        )
        for row in cur.fetchall():
            check(
                "Bill Ledger",
                f"Bill #{row['bill_number'] or ''}",
                row["item_name"],
                row["size"],
                valid_keys,
            )

        cur.execute(
            """
            SELECT h.po_number, l.item_name, l.size
            FROM erp.po_lines l JOIN erp.po_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL
            """
        )
        for row in cur.fetchall():
            check(
                "PO Tracker",
                f"PO #{row['po_number'] or ''}",
                row["item_name"],
                row["size"],
                valid_keys,
            )

        cur.execute(
            """
            SELECT bp.product_name, bp.product_id, l.item_name, l.size
            FROM erp.bom_lines l JOIN erp.bom_products bp ON bp.id = l.header_id
            WHERE bp.deleted_at IS NULL
            """
        )
        for row in cur.fetchall():
            context = f"{row['product_name'] or ''} ({row['product_id'] or ''})"
            check("BOM", context, row["item_name"], row["size"], valid_keys)

        cur.execute(
            """
            SELECT pm.process_id, pc.item_name, pc.size
            FROM erp.process_components pc JOIN erp.process_master pm ON pm.id = pc.master_id
            WHERE pm.deleted_at IS NULL AND upper(pc.source_type) != 'POOL'
            """
        )
        for row in cur.fetchall():
            check(
                "Process Components",
                f"Process {row['process_id'] or ''}",
                row["item_name"],
                row["size"],
                valid_keys,
            )

        cur.execute(
            """
            SELECT h.return_number, l.item_name, l.size
            FROM erp.return_lines l JOIN erp.return_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL AND l.source_type != 'POOL'
            """
        )
        for row in cur.fetchall():
            check(
                "Return Ledger",
                f"Return #{row['return_number'] or ''}",
                row["item_name"],
                row["size"],
                valid_keys,
            )

        cur.execute(
            """
            SELECT h.wastage_id, l.item_name, l.size
            FROM erp.wastage_lines l JOIN erp.wastage_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL AND l.source_type != 'POOL'
            """
        )
        for row in cur.fetchall():
            check(
                "Wastage Log",
                f"Wastage {row['wastage_id'] or ''}",
                row["item_name"],
                row["size"],
                valid_keys,
            )

        cur.execute(
            """
            SELECT h.issue_id, l.item_name, l.size
            FROM erp.issue_lines l JOIN erp.issue_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL
            """
        )
        for row in cur.fetchall():
            check(
                "Issued Stock Log",
                f"Issue {row['issue_id'] or ''}",
                row["item_name"],
                row["size"],
                valid_keys,
            )

        cur.execute(
            """
            SELECT id, lot_number, components_consumed
            FROM erp.production
            WHERE deleted_at IS NULL AND components_consumed IS NOT NULL
            """
        )
        for row in cur.fetchall():
            components = row["components_consumed"] or []
            if not isinstance(components, list):
                continue
            lot_label = row["lot_number"] or f"(row id {row['id']})"
            context = f"Lot {lot_label}"
            for comp in components:
                comp = comp or {}
                if str(comp.get("sourceType") or "").strip().upper() == "POOL":
                    continue
                check(
                    "Production (Components Consumed)",
                    context,
                    comp.get("itemName"),
                    comp.get("size"),
                    valid_keys,
                )

        cur.execute(
            """
            SELECT gm.name AS group_name, gi.item_name, gi.size
            FROM erp.stock_group_items gi JOIN erp.stock_group_master gm ON gm.id = gi.group_id
            WHERE gm.deleted_at IS NULL
            """
        )
        for row in cur.fetchall():
            check(
                "Stock Groups",
                f'Group "{row["group_name"] or ""}"',
                row["item_name"],
                row["size"],
                valid_keys,
            )

    counts: dict = {}
    for f in findings:
        counts[f["sheet"]] = counts.get(f["sheet"], 0) + 1
    message = (
        "No drift found -- every Item Name/Size reference resolves to a current Items Master row."
        if not findings
        else f"{len(findings)} stale reference(s) found: "
        + ", ".join(f"{v} in {k}" for k, v in counts.items())
    )

    return build_response(True, findings, message)


@rpc_method("fixItemIdentityDriftReference", mutation=True)
@database.transactional
def fix_item_identity_drift_reference(
    conn, cur, stale_name, stale_size="", target_name="", target_size=""
):
    """Repairs one distinct stale reference surfaced by
    getItemIdentityDriftReport by repointing EVERY row across EVERY
    referencing table from the stale (name, size) to a real,
    currently-existing Items Master (name, size) that the caller
    identifies -- the system cannot infer this on its own, since Items
    Master keeps no rename history, so the target must be a deliberate
    human choice from the "Check Reference Integrity" dialog.

    Reuses the exact same backfill (_propagate_item_identity_change) the
    rename/merge cascade already relies on -- a stale reference and a
    normal rename are the same repair, just with the "before" identity
    sourced from the drift report instead of a live save_item() call.

    No Stock recalculation step follows this (unlike the source's own
    recalculateStock() call): Stock here is always computed live from the
    ledger tables at read time (see stock_service.get_stock_data), not
    cached, so there's nothing to invalidate.
    """
    valid_stale_name = str(stale_name or "").strip()
    if not valid_stale_name:
        raise ValueError("A stale item name is required.")
    valid_stale_size = str(stale_size or "").strip()

    valid_target_name = _validate_item_name(target_name)
    valid_target_size = str(target_size or "").strip()

    if _find_item(cur, valid_target_name, valid_target_size) is None:
        size_suffix = f' (size: "{valid_target_size}")' if valid_target_size else ""
        raise ValueError(
            f'Target item "{valid_target_name}"{size_suffix} was not found in Items Master. '
            "Pick an item that currently exists."
        )

    _propagate_item_identity_change(
        cur, valid_stale_name, valid_stale_size, valid_target_name, valid_target_size
    )

    stale_display = f" ({valid_stale_size})" if valid_stale_size else ""
    target_display = f" ({valid_target_size})" if valid_target_size else ""
    message = f'Repointed all references from "{valid_stale_name}"{stale_display} to "{valid_target_name}"{target_display}.'
    return build_response(True, None, message)


# ─────────────────────────────────────────────────────────────────────────
# RPC methods
# ─────────────────────────────────────────────────────────────────────────


def _row_to_item_record(row, vendor_rows, units_map) -> dict:
    base_unit = row["base_unit"] or "Pcs"
    purchase_unit = row["purchase_unit"] or base_unit
    weight_per_base_unit = float(row["weight_per_base_unit"] or 0)
    item_for_conversion = {
        "baseUnit": base_unit,
        "weightPerBaseUnit": weight_per_base_unit,
    }

    vendors = []
    # A vendor saved with no rate is still this item's vendor -- the rate is
    # optional on the form. It stays out of `vendors`, whose every entry is
    # read as a real quoted price (BOM costing, bill and PO rate fill), and is
    # listed by name here so the edit form can show it. Left off the form,
    # the next save would delete it: saveItem replaces the whole vendor list.
    unpriced_vendors = []
    for v in vendor_rows:
        rate = float(v["rate"])
        if rate < MIN_VENDOR_RATE:
            unpriced_vendors.append(v["vendor"])
            continue
        try:
            rate_per_base_unit = units_service.convert_rate_to_base_unit(
                rate, purchase_unit, item_for_conversion, units_map
            )
        except ValueError:
            rate_per_base_unit = rate
        vendors.append(
            {"vendor": v["vendor"], "rate": rate, "ratePerBaseUnit": rate_per_base_unit}
        )

    return {
        "name": row["item_name"],
        "size": row["size"] or "",
        "remarks": row["remarks"] or "",
        "narration": row["narration"] or "",
        "specification": row["specification"] or "",
        "baseUnit": base_unit,
        "purchaseUnit": purchase_unit,
        "weightPerBaseUnit": weight_per_base_unit,
        # The photo's address, not the photo: see _photo_link.
        "image": _photo_link(row),
        "vendors": vendors,
        "unpricedVendors": unpriced_vendors,
        "version": _item_version(row, vendor_rows),
    }


def _item_version(row, vendor_rows) -> str:
    """edit_guard's, of what the item form sends back. Of the photo, only
    whether there is one: the form returns a photo's address, and the server
    keeps whichever photo is there by then."""
    said = {k: v for k, v in row.items() if k != "row_version"}
    said["photo_head"] = bool(row.get("photo_head"))
    return edit_guard.version_of(
        [said, [(v["vendor"], v["rate"]) for v in vendor_rows]]
    )


# ── An item's photo, by its own address ───────────────────────────────────
#
# A photo is a base64 data: URL in erp.items.image (migration 024), about
# 100,000 characters for a phone camera shot, and getItemsData sends every
# one of them inline. A screen that shows a few photos among many rows -- an
# inspection checklist -- asks for them one at a time instead, at
# /erp/item-photo/<id>?v=<photo_version>, so each is fetched only when shown
# and the browser keeps it.

# Raster types only. saveItem accepts any data:image/ URL, and SVG served
# from this origin could carry script, so an SVG "photo" is never served.
_SERVABLE_PHOTO_TYPES = frozenset(
    {"image/jpeg", "image/png", "image/webp", "image/gif"}
)


def check_servable_photo(image: str) -> str:
    """`image` as a photo that /erp/item-photo can serve, or ValueError.
    The limits saveItem applies, and a raster type: a photo set from an
    inspection is shown from that address straight away."""
    image = str(image or "").strip()
    if not image:
        raise ValueError("Take or choose a photo first.")
    if len(image) > 3_000_000:
        raise ValueError("Item photo is too large. Please choose a smaller image.")
    header = image.partition(",")[0]
    mimetype = header[len("data:") :].split(";", 1)[0].strip().lower()
    if (
        not image.startswith("data:image/")
        or ";base64" not in header
        or mimetype not in _SERVABLE_PHOTO_TYPES
    ):
        raise ValueError("Item photo is not a valid image.")
    return image


def photo_version(row_version) -> str:
    """What an item photo's address carries so a changed photo is a new
    address: the item's row_version, bumped by every save of the item."""
    return str(row_version or 0)


def photo_url(item_id, row_version) -> str:
    return f"/erp/item-photo/{int(item_id)}?v={photo_version(row_version)}"


# ── The item list carries photo addresses, not photos ─────────────────────
#
# getItemsData used to send every photo inline. Once inspectors began
# photographing items from the checklist (2026-11-02), the list went from
# 28 KB to 6 MB gzipped in two days, about a hundred photos, and kept
# growing. Every desktop page and phone screen that needs items (fourteen
# phone screens, all of Stock, PO, Bill, Log Lot) downloaded it, and phones
# parsed it and copied it into the offline cache on the main thread: 600-700
# ms blocked per load at budget-phone speed, so taps waited (INP "poor").
# Reading every photo also made the list's own query 1.5-4.7 s whenever the
# server was busy.
#
# So `image` is the photo's address, /erp/item-photo/<id>?v=<row_version>,
# which the browser fetches only for a photo on screen and then keeps (see
# pages._photo_response). The key keeps its name, and both apps already use
# it only as an <img src> and send it back unchanged on save, so a phone
# still running the previous build shows photos and saves items correctly:
# save_item reads a returned address as "keep this photo".
#
# Whether a row has a servable photo is judged from the stored value's first
# characters (left(image, ...)), which PostgreSQL reads without loading the
# rest of the photo.
_PHOTO_HEAD_SQL = "left(image, 64) AS photo_head"

# What saveItem is sent back for an unchanged photo. Absolute too: a client
# may hand over an <img>'s resolved src.
_PHOTO_LINK = re.compile(r"^(?:https?://[^/?#]+)?/erp/item-photo/(\d+)(?:\?v=[^&#]*)?$")


def _photo_link(row) -> str:
    """The item's photo address, or "" when it has no photo the address
    would serve (none, or not a raster image -- see decode_photo)."""
    head = row.get("photo_head") or ""
    header, sep, _ = head.partition(",")
    mimetype = header[len("data:") :].split(";", 1)[0].strip().lower()
    if (
        not sep
        or not head.startswith("data:image/")
        or ";base64" not in header
        or mimetype not in _SERVABLE_PHOTO_TYPES
    ):
        return ""
    return photo_url(row["id"], row["row_version"])


def _photo_link_item_id(value: str):
    """The item id a photo address names, or None when `value` is not one."""
    match = _PHOTO_LINK.match(value)
    return int(match.group(1)) if match else None


def _stored_photo(cur, item_id) -> str:
    """A live item's stored photo, "" when it has none or is gone."""
    cur.execute(
        "SELECT image FROM erp.items WHERE id = %s AND deleted_at IS NULL",
        (item_id,),
    )
    row = cur.fetchone()
    return (row["image"] or "") if row else ""


def decode_photo(image):
    """(mimetype, bytes) for a stored photo, or None when it is not a raster
    image. Also serves the Warehouse Pool's photos (warehouse_service)."""
    header, sep, data = str(image or "").partition(",")
    mimetype = header[len("data:") :].split(";", 1)[0].strip().lower()
    if not sep or ";base64" not in header or mimetype not in _SERVABLE_PHOTO_TYPES:
        return None
    try:
        payload = base64.b64decode(data, validate=False)
    except ValueError:  # binascii.Error, a malformed payload
        return None
    return mimetype, payload


def get_item_photo(item_id: int):
    """(mimetype, bytes, version) for a live item's photo, or None when it
    has none, is deleted, or holds something that is not a raster image."""
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute(
            "SELECT image, row_version FROM erp.items "
            "WHERE id = %s AND deleted_at IS NULL AND image <> ''",
            (item_id,),
        )
        row = cur.fetchone()
    if row is None:
        return None
    decoded = decode_photo(row["image"])
    if decoded is None:
        return None
    return decoded[0], decoded[1], photo_version(row["row_version"])


def get_item_photo_version(item_id: int):
    """The version get_item_photo would answer with, read without the photo
    itself, or None when the item has none. Lets the photo route answer a
    browser that already holds this version ("304 Not Modified") from one
    small read instead of the whole photo."""
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT row_version FROM erp.items "
            "WHERE id = %s AND deleted_at IS NULL AND octet_length(image) > 0",
            (item_id,),
        )
        row = cur.fetchone()
    return None if row is None else photo_version(row[0])


# ── A list's copy of a photo ───────────────────────────────────────────────
#
# Lists show a photo at 32-48 px (Items, the inspection checklist, the
# Warehouse Pool, the phone's cards), and used to download the whole photo
# for it: 800 px on its longest side, 69 KB at the median (2026-11-23), and
# about 1.8 MB of memory once a phone has decoded it. A list asks for
# ?size=thumb instead and gets this: at most THUMB_PX on its longest side --
# enough for 48 px on a 3x phone screen -- about a tenth of the bytes and a
# twentieth of the memory. The viewer still opens the full photo.
#
# Made on first request and kept per worker, newest first, keyed by the
# photo's version, so a changed photo is a new entry and the browser keeps
# what it was sent for good. Without Pillow (it comes with WeasyPrint) the
# full photo is sent, as before.
THUMB_PX = 192
_THUMB_CACHE_SIZE = 512
_thumbs: OrderedDict = OrderedDict()
_thumbs_lock = threading.Lock()


def photo_thumbnail(key, mimetype: str, payload: bytes) -> tuple[str, bytes]:
    """(mimetype, bytes) of the list's copy of a photo. `key` names the
    photo and its version, e.g. ("item", 41, "117330")."""
    with _thumbs_lock:
        hit = _thumbs.get(key)
        if hit is not None:
            _thumbs.move_to_end(key)
            return hit
    try:
        from PIL import Image, ImageOps
    except ImportError:
        return mimetype, payload
    try:
        with Image.open(io.BytesIO(payload)) as image:
            # A JPEG decodes straight at 1/2-1/8 scale: most of the speed.
            image.draft("RGB", (THUMB_PX, THUMB_PX))
            image = ImageOps.exif_transpose(image)
            if max(image.size) <= THUMB_PX:
                return mimetype, payload
            image.thumbnail((THUMB_PX, THUMB_PX), Image.Resampling.LANCZOS)
            if image.mode in ("RGBA", "LA", "P"):
                image = image.convert("RGBA")
                flat = Image.new("RGB", image.size, (255, 255, 255))
                flat.paste(image, mask=image.getchannel("A"))
                image = flat
            elif image.mode != "RGB":
                image = image.convert("RGB")
            out = io.BytesIO()
            image.save(out, "JPEG", quality=80, optimize=True)
    except Exception:  # noqa: BLE001 -- a photo Pillow can't read is sent whole
        return mimetype, payload
    small = out.getvalue()
    if len(small) >= len(payload):
        return mimetype, payload
    result = ("image/jpeg", small)
    with _thumbs_lock:
        _thumbs[key] = result
        _thumbs.move_to_end(key)
        while len(_thumbs) > _THUMB_CACHE_SIZE:
            _thumbs.popitem(last=False)
    return result


@rpc_method("getItemsData")
def get_items_data():
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute(
            """
            SELECT id, item_name, size, remarks, narration, specification,
                   base_unit, purchase_unit, weight_per_base_unit,
                   row_version, """
            + _PHOTO_HEAD_SQL
            + """
            FROM erp.items
            WHERE deleted_at IS NULL
            ORDER BY lower(item_name)
            """
        )
        item_rows = cur.fetchall()

        vendors_by_item: dict = {}
        if item_rows:
            cur.execute(
                "SELECT item_id, vendor, rate FROM erp.item_vendors WHERE item_id = ANY(%s) ORDER BY item_id, id",
                ([row["id"] for row in item_rows],),
            )
            for v in cur.fetchall():
                vendors_by_item.setdefault(v["item_id"], []).append(v)

        # Inside the connection block: `cur` is closed once the `with` exits
        # (PERF-003 -- this used to open a second connection out here).
        units_map = units_service.get_units_map(cur)

    items = [
        _row_to_item_record(row, vendors_by_item.get(row["id"], []), units_map)
        for row in item_rows
    ]
    return build_response(True, items)


def _fetch_item_record(cur, item_id):
    """Reads one freshly-written item + its vendors back by id, so
    save_item can hand it to the client for an in-place row-patch instead
    of a full reload."""
    cur.execute(
        """
        SELECT id, item_name, size, remarks, narration, specification,
               base_unit, purchase_unit, weight_per_base_unit,
               row_version, """
        + _PHOTO_HEAD_SQL
        + """
        FROM erp.items WHERE id = %s
        """,
        (item_id,),
    )
    row = cur.fetchone()
    if row is None:
        return None
    cur.execute(
        "SELECT item_id, vendor, rate FROM erp.item_vendors WHERE item_id = %s ORDER BY id",
        (item_id,),
    )
    vendor_rows = cur.fetchall()
    units_map = units_service.get_units_map(cur)
    return _row_to_item_record(row, vendor_rows, units_map)


@rpc_method("saveItem", mutation=True)
@database.transactional
def save_item(conn, cur, form_data):
    form_data = form_data or {}

    vendors_raw = form_data.get("vendors")
    if isinstance(vendors_raw, str):
        try:
            vendors = json.loads(vendors_raw) if vendors_raw else []
        except ValueError:
            raise ValueError("Invalid vendors data: could not parse JSON.")
    else:
        vendors = vendors_raw or []
    if not isinstance(vendors, list):
        vendors = []

    new_name = _validate_item_name(form_data.get("itemName"))
    new_size = str(form_data.get("itemSize") or "").strip()
    remarks = str(form_data.get("itemRemarks") or "").strip()
    narration = str(form_data.get("itemNarration") or "").strip()
    spec = str(form_data.get("itemSpec") or "").strip()
    image = str(form_data.get("itemImage") or "").strip()
    # The item's own photo address, as getItemsData sent it, is "unchanged":
    # the client never held the photo itself (see _photo_link). Resolved
    # once the item being saved is known, below.
    photo_from = _photo_link_item_id(image)
    if photo_from is not None:
        image = None
    elif len(image) > 3_000_000:
        # Client-side resize (items.js, same canvas-resize approach as the
        # company logo) targets well under this -- a value this large means
        # something bypassed that resize, not a legitimate photo.
        raise ValueError("Item photo is too large. Please choose a smaller image.")
    elif image and not image.startswith("data:image/"):
        # The only legitimate producer is canvas-resize, which always emits
        # a data:image/... URI -- anything else is not a photo (and, since
        # this value is rendered into an <img src="..."> on mobile, letting
        # arbitrary strings through here is a stored-XSS vector).
        raise ValueError("Item photo is not a valid image.")
    initial_stock = _validate_initial_stock(form_data.get("itemInitialStock"))
    base_unit = _validate_base_unit(form_data.get("itemBaseUnit"))
    purchase_unit = _validate_purchase_unit(
        form_data.get("itemPurchaseUnit"), base_unit
    )
    weight_per_base_unit = _validate_weight_per_base_unit(
        form_data.get("itemWeightPerBaseUnit")
    )

    is_edit = bool(form_data.get("originalName"))
    original_name = (
        _validate_item_name(form_data.get("originalName")) if is_edit else new_name
    )
    original_size = (
        str(form_data.get("originalSize") or "").strip() if is_edit else new_size
    )

    existing_id = _find_item(cur, original_name, original_size)
    if is_edit and existing_id is not None:
        cur.execute("SELECT id FROM erp.items WHERE id = %s FOR UPDATE", (existing_id,))
        edit_guard.refuse_if_changed(
            cur,
            "erp.items",
            existing_id,
            form_data,
            lambda: [_fetch_item_record(cur, existing_id)],
            f'Item "{original_name}"'
            + (f" ({original_size})" if original_size else ""),
        )

    # Identity-changed decisions use an exact (case-sensitive) compare,
    # matching the source -- a pure-casing rename ("Widget" -> "widget")
    # still counts as a rename, distinct from the case-insensitive
    # duplicate/lookup checks above and below.
    identity_changed = new_name != original_name or new_size != original_size

    if identity_changed:
        dupe_id = _find_item(cur, new_name, new_size)
        if dupe_id is not None and dupe_id != existing_id:
            dupe_msg = f'Duplicate: "{new_name}" with size "{new_size}" already exists.'
            if is_edit:
                # buildResponse() always nulls `data` on failure -- bypassed
                # here (matches the source) so the client can offer a
                # "merge into existing item" confirmation instead of just
                # blocking the save. targetStock sources from
                # erp.stock.initial_stock -- the best number available until
                # the real Current Stock view exists.
                return {
                    "success": False,
                    "data": {
                        "mergeable": True,
                        "targetName": new_name,
                        "targetSize": new_size,
                        "targetStock": _get_stock_initial(cur, new_name, new_size),
                        "targetVendorCount": _count_vendors(cur, dupe_id),
                    },
                    "message": dupe_msg,
                }
            raise ValueError(dupe_msg)
    elif not is_edit and existing_id is not None:
        raise ValueError(
            f'Duplicate: "{new_name}" with size "{new_size}" already exists.'
        )

    if is_edit and existing_id is None:
        raise ValueError(
            f'Item "{original_name}" (size: "{original_size}") not found. '
            f"Edit aborted to prevent data inconsistency."
        )

    if is_edit:
        _refuse_base_unit_change(
            cur, existing_id, original_name, original_size, base_unit
        )

    user_id = get_current_user_id()

    # A returned address keeps the photo where it is: the edited item's own
    # stays in the row untouched (never read out and written back). Any other
    # item's -- not something either app sends -- is copied, so what was on
    # screen is what is saved.
    keep_photo = image is None and is_edit and photo_from == existing_id
    if image is None and not keep_photo:
        image = _stored_photo(cur, photo_from)

    if is_edit:
        item_id = existing_id
        cur.execute(
            """
            UPDATE erp.items
            SET item_name = %s, size = %s, remarks = %s, narration = %s, specification = %s,
                base_unit = %s, purchase_unit = %s, weight_per_base_unit = %s,
                image = CASE WHEN %s THEN image ELSE %s END, updated_by = %s
            WHERE id = %s
            """,
            (
                new_name,
                new_size,
                remarks,
                narration,
                spec,
                base_unit,
                purchase_unit,
                weight_per_base_unit,
                keep_photo,
                image or "",
                user_id,
                item_id,
            ),
        )
        cur.execute("DELETE FROM erp.item_vendors WHERE item_id = %s", (item_id,))
    else:
        cur.execute(
            """
            INSERT INTO erp.items (item_name, size, remarks, narration, specification,
                base_unit, purchase_unit, weight_per_base_unit, image, updated_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING id
            """,
            (
                new_name,
                new_size,
                remarks,
                narration,
                spec,
                base_unit,
                purchase_unit,
                weight_per_base_unit,
                image,
                user_id,
            ),
        )
        item_id = cur.fetchone()["id"]

    for v in vendors:
        v = v or {}
        vendor_name = str(v.get("vendor") or "").strip()
        if not vendor_name:
            continue
        rate = _validate_vendor_rate(v.get("rate") or 0)
        cur.execute(
            "INSERT INTO erp.item_vendors (item_id, vendor, rate) VALUES (%s, %s, %s)",
            (item_id, vendor_name, rate),
        )

    # Keep Stock in sync (Item Name + Size as common key).
    if not is_edit:
        stock_rows.sync_stock_for_item(
            cur,
            "ensure",
            {"name": new_name, "size": new_size, "initialStock": initial_stock},
        )
    elif identity_changed:
        # The edited item itself still answers to the old name when only its
        # capitals changed.
        if _find_item(cur, original_name, original_size) not in (None, item_id):
            stock_rows.sync_stock_for_item(
                cur,
                "ensure",
                {"name": new_name, "size": new_size, "initialStock": initial_stock},
            )
        else:
            stock_rows.sync_stock_for_item(
                cur,
                "rename",
                {
                    "oldName": original_name,
                    "oldSize": original_size,
                    "newName": new_name,
                    "newSize": new_size,
                },
            )
            _propagate_item_identity_change(
                cur,
                original_name,
                original_size,
                new_name,
                new_size,
                carry_counts=True,
            )
    else:
        # Plain edit (identity unchanged) -- backfills a missing Stock row
        # for orphaned items. No-ops if a Stock row already exists.
        stock_rows.sync_stock_for_item(
            cur,
            "ensure",
            {"name": new_name, "size": new_size, "initialStock": initial_stock},
        )

    # Include the item's identity in the toast so the user can tell which row
    # was affected -- plain "Item updated successfully." was ambiguous on a
    # page with a freshly-patched list of many items (reference: module_items.js
    # saveItem, commit e37529e).
    item_label = f'"{new_name}"' + (f" ({new_size})" if new_size else "")
    message = (
        f"Item {item_label} updated successfully."
        if is_edit
        else f"Item {item_label} added successfully."
    )

    # Read this item's own just-written row back so the client can patch it
    # into an already-loaded list in place instead of a full reload.
    fresh_item = _fetch_item_record(cur, item_id)

    return build_response(
        True, {"name": new_name, "size": new_size, "item": fresh_item}, message
    )


@rpc_method("deleteItem", mutation=True)
@database.transactional
def delete_item(conn, cur, name, size=""):
    valid_name = _validate_item_name(name)
    valid_size = str(size or "").strip()

    item_id = _find_item(cur, valid_name, valid_size)
    if item_id is None:
        raise ValueError(f'Item "{valid_name}" (size: "{valid_size}") not found.')

    in_use_key = f"{valid_name.lower()}|{valid_size.lower()}"
    if in_use_key in _get_item_keys_in_use(
        cur, [{"name": valid_name, "size": valid_size}]
    ):
        size_suffix = f" ({valid_size})" if valid_size else ""
        raise ValueError(
            f'Cannot delete "{valid_name}"{size_suffix}: {_ITEM_IN_USE}. '
            "Rename it to the right item to merge the two instead."
        )

    cur.execute(
        "UPDATE erp.items SET deleted_at = NOW(), updated_by = %s WHERE id = %s",
        (get_current_user_id(), item_id),
    )

    if not _item_name_size_still_exists(cur, valid_name, valid_size):
        stock_rows.sync_stock_for_item(
            cur, "remove", {"name": valid_name, "size": valid_size}
        )

    return build_response(True, None, f'Item "{valid_name}" deleted successfully.')


@rpc_method("deleteItemsBulk", mutation=True)
@database.transactional
def delete_items_bulk(conn, cur, items):
    requested = [
        {
            "name": str((it or {}).get("name") or "").strip(),
            "size": str((it or {}).get("size") or "").strip(),
        }
        for it in (items or [])
    ]
    requested = [it for it in requested if it["name"]]

    if not requested:
        return build_response(True, None, "No items to delete.")

    def key_of(it: dict) -> str:
        return f"{it['name'].lower()}|{it['size'].lower()}"

    in_use_keys = _get_item_keys_in_use(cur, requested)
    skipped = [it for it in requested if key_of(it) in in_use_keys]
    deletable = [it for it in requested if key_of(it) not in in_use_keys]

    user_id = get_current_user_id()
    deleted_items = []
    for it in deletable:
        item_id = _find_item(cur, it["name"], it["size"])
        if item_id is None:
            continue
        cur.execute(
            "UPDATE erp.items SET deleted_at = NOW(), updated_by = %s WHERE id = %s",
            (user_id, item_id),
        )
        deleted_items.append(it)

    for it in deleted_items:
        if not _item_name_size_still_exists(cur, it["name"], it["size"]):
            stock_rows.sync_stock_for_item(
                cur, "remove", {"name": it["name"], "size": it["size"]}
            )

    message = f"Successfully deleted {len(deleted_items)} item(s) from master."
    if skipped:
        labels = [
            f"{it['name']} ({it['size']})" if it["size"] else it["name"]
            for it in skipped
        ]
        message += (
            f" Skipped {len(skipped)} item(s) {_ITEM_IN_USE}: {', '.join(labels)}."
        )

    return build_response(
        True, {"deletedItems": deleted_items, "skipped": skipped}, message
    )


def _import_items_from_stock(cur) -> dict:
    """Reads erp.stock, inserts a vendor-less erp.items row for any
    (name,size) not already present -- the reverse direction of
    stock_rows.sync_stock_for_item.

    Plain cur-based helper, not its own transaction, so callers already
    holding a transaction (e.g. stock_service.import_stock_data) see rows
    they just inserted in the same call. The RPC-exposed
    import_items_from_stock() below wraps this with its own transaction for
    standalone calls.
    """
    cur.execute("SELECT item_name, size FROM erp.stock WHERE deleted_at IS NULL")
    stock_rows_ = cur.fetchall()

    cur.execute(
        "SELECT lower(item_name) AS name, lower(size) AS size FROM erp.items WHERE deleted_at IS NULL"
    )
    existing_keys = {f"{r['name']}|{r['size']}" for r in cur.fetchall()}

    added = 0
    skipped = 0
    user_id = get_current_user_id()

    for row in stock_rows_:
        name = str(row["item_name"] or "").strip()
        size = str(row["size"] or "").strip()
        if not name:
            continue

        key = f"{name.lower()}|{size.lower()}"
        if key in existing_keys:
            skipped += 1
            continue

        cur.execute(
            "INSERT INTO erp.items (item_name, size, updated_by) VALUES (%s, %s, %s)",
            (name, size, user_id),
        )
        existing_keys.add(key)
        added += 1

    if added > 0:
        message = f"Imported {added} item(s) from Stock. {skipped} already existed and were skipped."
    else:
        message = f"All {skipped} Stock item(s) already exist in Item Master. Nothing new to import."

    return build_response(True, {"added": added, "skipped": skipped}, message)


@rpc_method("importItemsFromStock", mutation=True)
@database.transactional
def import_items_from_stock(conn, cur):
    return _import_items_from_stock(cur)


def _auto_extract_item(
    cur, name: str, size: str, narration: str, unit: str, vendor_name: str, rate
) -> int:
    """The item-upsert half of module_vendors.js's autoExtractFromPoOrBill.
    Plain cur-based helper (not its own transaction) -- callers (PO/Bill
    save) run this inside their own transaction.

    - New item: created with `unit` as both Base Unit and Purchase Unit (no
      prior Base Unit to convert against, so this is an identity no-op until
      the user edits it) plus this vendor/rate pair, and a Stock row is
      ensured for it. `narration` seeds the item's own Narration -- it would
      otherwise have none at all for Production to resolve against.
    - Existing item: `narration` overwrites the item's REMARKS (not its
      Narration), so Remarks always reflects the latest purchase-side
      description -- Narration is the hand-maintained note Production prints
      and resolves against, and a vendor's wording overwriting it would
      change printed production sheets. Purchase Unit is kept synced to
      whatever unit was actually used on this line; this vendor's rate is
      inserted or updated (existing rates for other vendors are untouched).
      `rate` must be quoted per that same unit -- the line's own price --
      because every reader takes a vendor rate as per the Purchase Unit
      (_row_to_item_record's ratePerBaseUnit, BOM costing, rate fill).

    Returns the item's id.
    """
    name = (name or "").strip()
    size = (size or "").strip()
    narration = (narration or "").strip()
    unit = (unit or "").strip() or "Pcs"
    vendor_name = (vendor_name or "").strip()

    item_id = _find_item(cur, name, size)

    if item_id is None:
        cur.execute(
            """
            INSERT INTO erp.items (item_name, size, narration, base_unit, purchase_unit)
            VALUES (%s, %s, %s, %s, %s)
            RETURNING id
            """,
            (name, size, narration, unit, unit),
        )
        item_id = cur.fetchone()["id"]
        stock_rows.sync_stock_for_item(cur, "ensure", {"name": name, "size": size})
    else:
        cur.execute(
            "SELECT remarks, purchase_unit FROM erp.items WHERE id = %s", (item_id,)
        )
        row = cur.fetchone()
        if narration and narration != (row["remarks"] or "").strip():
            cur.execute(
                "UPDATE erp.items SET remarks = %s WHERE id = %s", (narration, item_id)
            )
        if unit and unit != (row["purchase_unit"] or ""):
            cur.execute(
                "UPDATE erp.items SET purchase_unit = %s WHERE id = %s", (unit, item_id)
            )

    if vendor_name:
        cur.execute(
            "SELECT id FROM erp.item_vendors WHERE item_id = %s AND lower(vendor) = lower(%s)",
            (item_id, vendor_name),
        )
        vendor_row = cur.fetchone()
        if vendor_row is None:
            cur.execute(
                "INSERT INTO erp.item_vendors (item_id, vendor, rate) VALUES (%s, %s, %s)",
                (item_id, vendor_name, rate),
            )
        else:
            cur.execute(
                "UPDATE erp.item_vendors SET rate = %s WHERE id = %s",
                (rate, vendor_row["id"]),
            )


def labor_rate_as_filed(
    unit_map: dict, units_map: dict, name: str, size: str, unit: str, price: float
) -> tuple[str, float]:
    """The unit and rate _auto_extract_item is to file a Labor line under:
    the unit the item already has, or Pcs for a new one, and the line's price
    in it. A job worker charging by the dozen says nothing about the unit our
    goods are kept in; filed as billed, it made Dozen the item's Base Unit."""
    info = lookup_item_unit_info(unit_map, name, size)
    filed_in = info["purchaseUnit"]
    try:
        rate = units_service.convert_rate_to_base_unit(
            price, unit, info, units_map
        ) * units_service.convert_qty_to_base_unit(1, filed_in, info, units_map)
    except ValueError:
        return filed_in, price
    return filed_in, round(rate, 4)


# ─────────────────────────────────────────────────────────────────────────
# Data hygiene: orphan Stock rows + duplicate/merge tooling
# ─────────────────────────────────────────────────────────────────────────


def newer_purchase_exists(
    cur, vendor: str, name: str, size: str, *, bill_header_id=None, po_header_id=None
) -> bool:
    """Whether this vendor has a live bill or PO for name+size that is newer
    than the document being saved (`bill_header_id` or `po_header_id`) --
    later dated, or dated the same day and entered later.

    Items Master keeps a vendor's CURRENT rate, and every PO and bill save
    files its own price there (_auto_extract_item). Saving an older document
    -- correcting a remark on a July bill, or entering a backlog invoice --
    used to put its old price back as the current rate, and its unit back as
    the Purchase Unit. Only a document nothing newer has superseded gets to
    do that now. A newer line priced below the vendor-rate floor never filed
    a rate, so it does not count.
    """
    cur.execute(
        """
        WITH me AS (
            SELECT bill_date AS day, created_at AS at
              FROM erp.bill_headers WHERE id = %(bill_id)s
            UNION ALL
            SELECT po_date, created_at FROM erp.po_headers WHERE id = %(po_id)s
        )
        SELECT EXISTS (
            SELECT 1
              FROM erp.bill_lines l
              JOIN erp.bill_headers h ON h.id = l.header_id
              CROSS JOIN me
             WHERE h.deleted_at IS NULL AND h.id IS DISTINCT FROM %(bill_id)s
               AND lower(h.vendor) = lower(%(vendor)s)
               AND lower(l.item_name) = lower(%(name)s)
               AND lower(COALESCE(l.size, '')) = lower(%(size)s)
               AND l.base_rate >= %(floor)s
               AND (h.bill_date, h.created_at) > (me.day, me.at)
            UNION ALL
            SELECT 1
              FROM erp.po_lines l
              JOIN erp.po_headers h ON h.id = l.header_id
              CROSS JOIN me
             WHERE h.deleted_at IS NULL AND h.id IS DISTINCT FROM %(po_id)s
               AND lower(h.vendor) = lower(%(vendor)s)
               AND lower(l.item_name) = lower(%(name)s)
               AND lower(COALESCE(l.size, '')) = lower(%(size)s)
               AND l.base_rate >= %(floor)s
               AND (h.po_date, h.created_at) > (me.day, me.at)
        ) AS newer
        """,
        {
            "bill_id": bill_header_id,
            "po_id": po_header_id,
            "vendor": str(vendor or "").strip(),
            "name": str(name or "").strip(),
            "size": str(size or "").strip(),
            "floor": MIN_VENDOR_RATE,
        },
    )
    return bool(cur.fetchone()["newer"])


def _convert_vendor_rate_across_items(
    rate, source_info: dict, target_info: dict, units_map: dict
) -> float:
    """A vendor rate is quoted per the item's Purchase Unit -- carrying it
    across a merge/edit-collision without conversion silently misreads it
    when the two items don't share a Purchase Unit (e.g. a per-Dozen rate
    copied onto a per-Pcs row is read 12x wrong). Converts `rate` (quoted
    per source_info['purchaseUnit']) into a rate quoted per
    target_info['purchaseUnit'].
    """
    if source_info.get("purchaseUnit") == target_info.get("purchaseUnit"):
        return float(rate or 0)
    rate_per_target_base_unit = units_service.convert_rate_to_base_unit(
        rate, source_info.get("purchaseUnit"), target_info, units_map
    )
    base_units_per_target_purchase_unit = units_service.convert_qty_to_base_unit(
        1, target_info.get("purchaseUnit"), target_info, units_map
    )
    return rate_per_target_base_unit * base_units_per_target_purchase_unit


def _add_vendors_skip_existing(
    cur,
    item_id,
    vendors: list,
    *,
    source_info: dict | None = None,
    target_info: dict | None = None,
) -> None:
    """Adds each of `vendors` ({"vendor", "rate"}) to `item_id`, skipping any
    vendor name already present (case-insensitive) -- shared by every merge
    path below so a merge never clobbers an existing vendor's rate with an
    incoming one.

    When `source_info`/`target_info` are given, each rate is first converted
    from the source item's Purchase Unit into the target's (see
    _convert_vendor_rate_across_items) so a merge across items with
    different Purchase Units doesn't silently attach a misscaled rate.
    """
    cur.execute("SELECT vendor FROM erp.item_vendors WHERE item_id = %s", (item_id,))
    existing = {(row["vendor"] or "").strip().lower() for row in cur.fetchall()}
    units_map = (
        units_service.get_units_map(cur) if source_info and target_info else None
    )
    for v in vendors or []:
        v = v or {}
        vendor_name = str(v.get("vendor") or "").strip()
        if not vendor_name or vendor_name.lower() in existing:
            continue
        rate = _validate_vendor_rate(v.get("rate") or 0)
        if source_info and target_info:
            rate = _validate_vendor_rate(
                _convert_vendor_rate_across_items(
                    rate, source_info, target_info, units_map
                )
            )
        cur.execute(
            "INSERT INTO erp.item_vendors (item_id, vendor, rate) VALUES (%s, %s, %s)",
            (item_id, vendor_name, rate),
        )
        existing.add(vendor_name.lower())


def _merge_stock_and_delete(
    cur, keep_name: str, keep_size: str, remove_name: str, remove_size: str, remove_id
) -> None:
    """The tail every merge shares once vendors/text fields are settled:
    combine Stock (stock_rows' own "merge" action), re-point PO/Bill/BOM/
    Process Component references via the same cascade saveItem's own
    identity-change path uses, then soft-delete the losing item row.

    A merge must leave the kept item holding exactly what the two held
    between them, and the fold of initial_stock alone no longer guarantees
    that. Current Stock starts from an item's newest count when it has one
    (stock_service._get_stock_terms), so for a kept item that has been
    counted the folded initial_stock is never read -- and the merged-in
    item's own count, if it had one, does not carry across either (see
    _propagate_item_identity_change's carry_counts). So both figures are
    read before the merge and the kept item's after it, and any difference
    is booked as a MERGE row: a movement dated at the merge, never an
    anchor, since nobody counted anything. For the common case -- neither
    item ever counted, both in one base unit -- the fold already balances
    and no row is written. Nor for two rows of one name, a stray space
    apart: they stand on the same entries, and the difference would add
    those a second time.
    """
    from . import stock_service

    keep_key = stock_service._stock_key(keep_name, keep_size)
    remove_key = stock_service._stock_key(remove_name, remove_size)

    before = stock_service._get_stock_terms(
        cur, [tuple(keep_key.split("|", 1)), tuple(remove_key.split("|", 1))]
    )
    keep_before = before.current(
        keep_key, _get_stock_initial(cur, keep_name, keep_size)
    )
    remove_before = before.current(
        remove_key, _get_stock_initial(cur, remove_name, remove_size)
    )

    # Counted in the merged-in item's own Base Unit -- convert it into the
    # kept item's, exactly as stock_rows' fold converts initial_stock.
    unit_info_map = get_item_unit_info_map(cur)
    remove_info = lookup_item_unit_info(unit_info_map, remove_name, remove_size)
    keep_info = lookup_item_unit_info(unit_info_map, keep_name, keep_size)
    if remove_info["baseUnit"] != keep_info["baseUnit"]:
        try:
            remove_before = units_service.convert_qty_to_base_unit(
                remove_before,
                remove_info["baseUnit"],
                keep_info,
                units_service.get_units_map(cur),
            )
        except ValueError:
            pass

    stock_rows.sync_stock_for_item(
        cur,
        "merge",
        {
            "oldName": remove_name,
            "oldSize": remove_size,
            "newName": keep_name,
            "newSize": keep_size,
        },
    )
    _propagate_item_identity_change(cur, remove_name, remove_size, keep_name, keep_size)
    if keep_key != remove_key:
        # Its counts are over with it. Left live, they would be the starting
        # point of the next item to have this name (migration 063).
        cur.execute(
            """
            UPDATE erp.stock_adjustments SET deleted_at = NOW()
             WHERE deleted_at IS NULL AND lower(btrim(item_name)) = %s
               AND lower(btrim(COALESCE(size, ''))) = %s
            """,
            tuple(remove_key.split("|", 1)),
        )

    after = stock_service._get_stock_terms(cur, [tuple(keep_key.split("|", 1))])
    keep_after = after.current(keep_key, _get_stock_initial(cur, keep_name, keep_size))
    shortfall = keep_before + remove_before - keep_after
    if keep_key != remove_key and abs(shortfall) > 1e-9:
        cur.execute(
            """
            INSERT INTO erp.stock_adjustments (item_name, size, action, old_value, new_value, reason, created_by)
            VALUES (%s, %s, 'MERGE', %s, %s, %s, %s)
            """,
            (
                keep_name,
                keep_size,
                keep_after,
                keep_after + shortfall,
                f'Merged in "{remove_name}"'
                + (f" ({remove_size})" if remove_size else "")
                + f", {remove_before:g} on hand",
                get_current_user_id(),
            ),
        )
    cur.execute(
        "UPDATE erp.items SET deleted_at = NOW(), updated_by = %s WHERE id = %s",
        (get_current_user_id(), remove_id),
    )


def _merge_item_records(
    cur,
    keep_id,
    keep_name: str,
    keep_size: str,
    remove_id,
    remove_name: str,
    remove_size: str,
    *,
    merge_text_fields: bool,
) -> None:
    """Folds `remove` into `keep`: optionally fills any of keep's blank
    remarks/narration/specification, and a missing photo, from remove's,
    merges vendors, merges Stock, re-points references, then soft-deletes
    `remove`.
    """
    if merge_text_fields:
        cur.execute(
            "SELECT remarks, narration, specification FROM erp.items WHERE id = %s",
            (keep_id,),
        )
        keep_row = cur.fetchone()
        cur.execute(
            "SELECT remarks, narration, specification FROM erp.items WHERE id = %s",
            (remove_id,),
        )
        remove_row = cur.fetchone()
        cur.execute(
            """
            UPDATE erp.items SET remarks = %s, narration = %s, specification = %s,
                   image = COALESCE(NULLIF(image, ''),
                                    (SELECT image FROM erp.items WHERE id = %s)),
                   updated_by = %s
            WHERE id = %s
            """,
            (
                (keep_row["remarks"] or "").strip()
                or (remove_row["remarks"] or "").strip(),
                (keep_row["narration"] or "").strip()
                or (remove_row["narration"] or "").strip(),
                (keep_row["specification"] or "").strip()
                or (remove_row["specification"] or "").strip(),
                remove_id,
                get_current_user_id(),
                keep_id,
            ),
        )

    unit_map = get_item_unit_info_map(cur)
    source_info = lookup_item_unit_info(unit_map, remove_name, remove_size)
    target_info = lookup_item_unit_info(unit_map, keep_name, keep_size)

    cur.execute(
        "SELECT vendor, rate FROM erp.item_vendors WHERE item_id = %s", (remove_id,)
    )
    _add_vendors_skip_existing(
        cur, keep_id, cur.fetchall(), source_info=source_info, target_info=target_info
    )

    _merge_stock_and_delete(
        cur, keep_name, keep_size, remove_name, remove_size, remove_id
    )


@rpc_method("keepOrphanItem", mutation=True)
@database.transactional
def keep_orphan_item(conn, cur, name, size="", initial_stock=0):
    """An orphan is an Item Master row with no matching Stock row (by Name +
    Size) -- "Keep" just backfills that missing Stock row via the same
    stock_rows "ensure" action saveItem itself uses for a plain edit.
    """
    valid_name = _validate_item_name(name)
    valid_size = str(size or "").strip()
    if _find_item(cur, valid_name, valid_size) is None:
        raise ValueError(
            f'Item "{valid_name}" (size: "{valid_size}") not found in Item Master.'
        )

    stock_rows.sync_stock_for_item(
        cur,
        "ensure",
        {
            "name": valid_name,
            "size": valid_size,
            "initialStock": _validate_initial_stock(initial_stock),
        },
    )
    return build_response(True, None, f'Stock row created for "{valid_name}".')


@rpc_method("keepOrphanItemsBulk", mutation=True)
@database.transactional
def keep_orphan_items_bulk(conn, cur, rows):
    requested = [
        {
            "name": str((r or {}).get("name") or "").strip(),
            "size": str((r or {}).get("size") or "").strip(),
            "initialStock": _validate_initial_stock((r or {}).get("initialStock")),
        }
        for r in (rows or [])
    ]
    requested = [r for r in requested if r["name"]]
    if not requested:
        return build_response(True, None, "No items to keep.")

    created = 0
    for r in requested:
        if _find_item(cur, r["name"], r["size"]) is None:
            continue
        stock_rows.sync_stock_for_item(cur, "ensure", r)
        created += 1

    return build_response(
        True, {"created": created}, f"Created {created} Stock row(s)."
    )


@rpc_method("mergeSelectedItems", mutation=True)
@database.transactional
def merge_selected_items(conn, cur, selected):
    """selected = [keep, remove] (exactly 2, in that order -- matches the
    frontend's own `const [keep, remove] = selected`). `keep` survives with
    combined Stock/vendors/remarks/narration/spec; `remove` is deleted and
    any PO/Bill/BOM rows referencing it are re-pointed to `keep`.
    """
    selected = selected or []
    if len(selected) != 2:
        raise ValueError("Exactly 2 items must be selected to merge.")

    keep_in, remove_in = selected[0] or {}, selected[1] or {}
    keep_name = _validate_item_name(keep_in.get("name"))
    keep_size = str(keep_in.get("size") or "").strip()
    remove_name = _validate_item_name(remove_in.get("name"))
    remove_size = str(remove_in.get("size") or "").strip()

    keep_id = _find_item(cur, keep_name, keep_size)
    remove_id = _find_item(cur, remove_name, remove_size)
    if keep_id is None:
        raise ValueError(f'Item "{keep_name}" (size: "{keep_size}") not found.')
    if remove_id is None:
        raise ValueError(f'Item "{remove_name}" (size: "{remove_size}") not found.')
    if keep_id == remove_id:
        raise ValueError("Cannot merge an item into itself.")

    _merge_item_records(
        cur,
        keep_id,
        keep_name,
        keep_size,
        remove_id,
        remove_name,
        remove_size,
        merge_text_fields=True,
    )

    return build_response(
        True,
        {"name": keep_name, "size": keep_size},
        f'Merged "{remove_name}" into "{keep_name}".',
    )


@rpc_method("mergeItemEdit", mutation=True)
@database.transactional
def merge_item_edit(conn, cur, form_data):
    """Called after saveItem rejects an edit as a duplicate (its `mergeable`
    response) -- the item being edited (originalName/originalSize) is merged
    into the pre-existing target it collided with (itemName/itemSize). Only
    "this edit's vendors" (the submitted form's list, not the original's own
    stored vendors) are added to the target, matching the confirm dialog's
    exact promise; Stock is combined and references are re-pointed the same
    way every other merge here does it.
    """
    form_data = form_data or {}

    vendors_raw = form_data.get("vendors")
    if isinstance(vendors_raw, str):
        try:
            vendors = json.loads(vendors_raw) if vendors_raw else []
        except ValueError:
            raise ValueError("Invalid vendors data: could not parse JSON.")
    else:
        vendors = vendors_raw or []
    if not isinstance(vendors, list):
        vendors = []

    target_name = _validate_item_name(form_data.get("itemName"))
    target_size = str(form_data.get("itemSize") or "").strip()
    original_name = _validate_item_name(form_data.get("originalName"))
    original_size = str(form_data.get("originalSize") or "").strip()

    target_id = _find_item(cur, target_name, target_size)
    if target_id is None:
        raise ValueError(f'Item "{target_name}" (size: "{target_size}") not found.')

    original_id = _find_item(cur, original_name, original_size)
    if original_id is None:
        raise ValueError(f'Item "{original_name}" (size: "{original_size}") not found.')
    if original_id == target_id:
        raise ValueError("Cannot merge an item into itself.")

    unit_map = get_item_unit_info_map(cur)
    source_info = lookup_item_unit_info(unit_map, original_name, original_size)
    target_info = lookup_item_unit_info(unit_map, target_name, target_size)

    _add_vendors_skip_existing(
        cur, target_id, vendors, source_info=source_info, target_info=target_info
    )
    _merge_stock_and_delete(
        cur, target_name, target_size, original_name, original_size, original_id
    )

    return build_response(
        True,
        {"name": target_name, "size": target_size},
        f'Merged into "{target_name}".',
    )


# A shorter name may be a longer one cut off or mistyped when the pairing
# can't be confused with anything else in the same size group (small length
# gap, exactly one candidate on each side). That is all a name can say: "Bolt
# M6" and "Bolt M6x2" fit it too, so a look-alike is only ever listed for
# somebody to tick (getDuplicateItems), never merged on this alone.
_TRUNCATION_MAX_LENGTH_GAP = 4
_TRUNCATION_MIN_PREFIX_LENGTH = 3


def _find_unambiguous_truncated_pairs(cur) -> list:
    """[(shorter_row, longer_row), ...] for every (name, size) pair in the
    same size group where the shorter name is a case-insensitive prefix of
    the longer one, the length gap is small, and neither row participates
    in any other such pairing.
    """
    cur.execute(
        "SELECT id, item_name, size FROM erp.items WHERE deleted_at IS NULL ORDER BY lower(size), length(item_name)"
    )
    by_size: dict = {}
    for row in cur.fetchall():
        by_size.setdefault((row["size"] or "").strip().lower(), []).append(row)

    pairs = []
    for rows in by_size.values():
        if len(rows) < 2:
            continue
        shorter_matches: dict = {}
        longer_matches: dict = {}
        for a in rows:
            name_a = (a["item_name"] or "").strip()
            if len(name_a) < _TRUNCATION_MIN_PREFIX_LENGTH:
                continue
            for b in rows:
                if a["id"] == b["id"]:
                    continue
                name_b = (b["item_name"] or "").strip()
                if (
                    len(name_b) <= len(name_a)
                    or len(name_b) - len(name_a) > _TRUNCATION_MAX_LENGTH_GAP
                ):
                    continue
                if not name_b.lower().startswith(name_a.lower()):
                    continue
                shorter_matches.setdefault(a["id"], []).append(b)
                longer_matches.setdefault(b["id"], []).append(a)

        for short_id, candidates in shorter_matches.items():
            if len(candidates) != 1:
                continue
            long_row = candidates[0]
            if len(longer_matches.get(long_row["id"], [])) != 1:
                continue
            pairs.append((next(r for r in rows if r["id"] == short_id), long_row))

    return pairs


def _find_duplicate_pairs(cur) -> list:
    """[(keep_row, remove_row, same_name), ...]: the look-alikes above, the
    longer name kept, then the rows that share a Name + Size but for a stray
    space, the oldest kept. No row is in both kinds, but a look-alike can
    be the one kept in one pair and removed in the next, so the pairs come
    shortest removed name first: whatever goes into a row is in it before
    that row goes.
    """
    pairs = [
        (long_row, short_row, False)
        for short_row, long_row in _find_unambiguous_truncated_pairs(cur)
    ]
    pairs.sort(key=lambda pair: len((pair[1]["item_name"] or "").strip()))

    # Ordered by id (creation order), not name -- a whitespace-padded
    # duplicate (e.g. " Foo " vs "Foo", both invisible to the DB's own
    # untrimmed unique index but the same item once app-level .strip() is
    # applied) must never win survivorship over the clean original just
    # because leading whitespace sorts first alphabetically.
    cur.execute(
        "SELECT id, item_name, size FROM erp.items WHERE deleted_at IS NULL ORDER BY id"
    )
    seen: dict = {}
    for row in cur.fetchall():
        key = f"{(row['item_name'] or '').strip().lower()}|{(row['size'] or '').strip().lower()}"
        if key in seen:
            pairs.append((seen[key], row, True))
        else:
            seen[key] = row
    return pairs


@rpc_method("getDuplicateItems", roles=frozenset({"admin"}))
def get_duplicate_items():
    """What Merge Duplicates lists for ticking: each pair _find_duplicate_pairs
    finds, with what is on hand of both, which often tells two real items
    from one written twice. Changes nothing."""
    from . import stock_service

    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        pairs = _find_duplicate_pairs(cur)
        rows = [row for keep, remove, _same in pairs for row in (keep, remove)]
        on_hand = stock_service.current_stock_of(
            cur, [(row["item_name"], row["size"]) for row in rows]
        )
        unit_map = get_item_unit_info_map(cur) if rows else {}

    def item(row) -> dict:
        name, size = row["item_name"] or "", row["size"] or ""
        return {
            "id": row["id"],
            "name": name,
            "size": size,
            "currentStock": on_hand.get(stock_service._stock_key(name, size)),
            "baseUnit": lookup_item_unit_info(unit_map, name, size)["baseUnit"],
        }

    listed = [
        {"keep": item(keep), "remove": item(remove), "sameName": same_name}
        for keep, remove, same_name in pairs
    ]
    listed.sort(key=lambda p: (p["remove"]["name"].lower(), p["remove"]["size"]))
    return build_response(
        True,
        listed,
        None if listed else "No duplicates found. Item Master is already clean.",
    )


@rpc_method("runScheduledItemCleanup", mutation=True, roles=frozenset({"admin"}))
@database.transactional
def run_scheduled_item_cleanup(conn, cur, pairs=None):
    """Merges the pairs ticked on getDuplicateItems' list, each as
    {"keep", "remove"} of {"id", "name", "size"}, and nothing else.

    It used to take no list and merge whatever it found, look-alikes
    included: "Bolt M6" (500 on hand) and "Bolt M6x2" (300) became one item
    with 800, unseen and with no way back. A page still open from then sends
    no list, and is told so.
    """
    if pairs is None:
        raise ValueError(
            "Reload this page, then press Merge Duplicates again. It now lists "
            "what it found, and merges only what you tick."
        )

    def ident(item) -> tuple:
        item = item or {}
        return (item.get("id"), item.get("name") or "", item.get("size") or "")

    def as_listed(row) -> tuple:
        return (row["id"], row["item_name"] or "", row["size"] or "")

    ticked = {
        (ident((p or {}).get("keep")), ident((p or {}).get("remove"))) for p in pairs
    }
    found = [
        (keep, remove)
        for keep, remove, _same_name in _find_duplicate_pairs(cur)
        if (as_listed(keep), as_listed(remove)) in ticked
    ]
    if len(found) != len(ticked):
        raise ValueError(
            "Items were changed since this list was opened, so nothing was "
            "merged. Open Merge Duplicates again."
        )

    for keep, remove in found:
        _merge_item_records(
            cur,
            keep["id"],
            keep["item_name"],
            keep["size"] or "",
            remove["id"],
            remove["item_name"],
            remove["size"] or "",
            merge_text_fields=True,
        )

    if len(found) == 1:
        keep, remove = found[0]
        message = f'Merged "{remove["item_name"]}" into "{keep["item_name"]}".'
    else:
        message = f"Merged {len(found)} pairs of items."
    return build_response(True, {"merged": len(found)}, message)


# ─────────────────────────────────────────────────────────────────────────
# Item Ledger
# ─────────────────────────────────────────────────────────────────────────


def _ledger_entry(
    date_value, entry_type, kind, ref, party, size, narration, **kwargs
) -> dict:
    entry = {
        "date": date_utils.to_display_string(date_value) or "",
        "dateRaw": date_utils.to_iso_string(date_value) or "",
        "type": entry_type,
        "kind": kind,
        "ref": ref or "",
        "party": party or "",
        "size": size or "",
        "narration": narration or "",
        "orderQty": 0.0,
        "incomingQty": 0.0,
        "outgoingQty": 0.0,
        "price": None,
        "unit": "",
        "enteredQty": None,
        # Stock on hand for this size immediately after this row, filled in
        # by get_item_ledger_data once every entry is known and ordered.
        # None on a row that moves no stock: a PO or a "Ledger only" bill.
        "balance": None,
        # Whether this row is part of today's Current Stock: the size's
        # newest count, or a movement that took effect after it. False for a
        # PO (an order, not a receipt), a "Ledger only" bill, and anything a
        # later count already holds -- see `superseded`.
        "countsTowardStock": True,
        # A later count already holds this row. It happened, and it moves
        # the running balance up to that count, but it can never move the
        # stock again -- see get_item_ledger_data.
        "superseded": False,
        # When the row takes effect against a count (ISO) -- the moment the
        # Stock formula judges it by. A bill's is when it was entered, and a
        # lot marked Completed on or before its own date takes effect at
        # that click (stock_service._LOT_STOCK_MOMENT_SQL), which is why
        # either can sit later in the ledger than its own date.
        "effectiveAt": "",
        # The date (ISO) of a count this row is dated on or before but took
        # effect after -- an invoice delivered after the shelf was counted,
        # or a lot marked Completed after a count taken that day. Such a row
        # sits after that count, out of date order; "" otherwise.
        "arrivedAfterCount": "",
    }
    entry.update(kwargs)
    return entry


@rpc_method("getItemLedgerData")
def get_item_ledger_data(item_name):
    return build_item_ledger(item_name)


def build_item_ledger(item_name, production=None, terms=None):
    """Every stock movement for one Items Master name, across all its size
    variants, in BASE UNITS -- computed server-side from the exact same
    terms, signs, unit conversions and count anchors as Current Stock
    (stock_service._get_stock_terms), so the ledger reconciles with the
    Stock page by construction rather than by two implementations happening
    to agree.

    This exists because the Item Ledger was previously assembled entirely
    client-side (items.js#getLedgerData) from whatever collections the
    browser happened to have loaded, which made it wrong in three ways at
    once: Production consumption was reconstructed from the BOM recipe
    instead of the lot's real components_consumed (see
    _iter_completed_production_components), Wastage and Issue -- two full
    terms of the Stock formula -- were missing from the history entirely,
    and quantities were shown as-entered rather than in base units, so a
    line entered in Dozen displayed 1 while moving 12 units of stock.

    A stock count -- an ADJUST row from adjustStockManually, or a RESET from
    importStockData -- is where the stock starts from, not a correction laid
    on top of it (migration 049). So each size is replayed in the order its
    rows took effect: every movement moves the running balance, and every
    count RESETS it to what was counted, entering the ledger as the variance
    between the counted figure and the balance the book had reached -- the
    number a stocktake exists to produce, and the same layout
    getWarehousePoolLedger gives a recounted bucket. A count's `bookAtCount`
    is what the Stock page showed when it was entered; where it differs from
    `computedBalance`, something dated before the count reached the books
    after it.

    Rows a later count already holds are `superseded`: listed, and moving
    the running balance up to that count, but outside today's Current Stock,
    because nothing that predates a count may move it again however late it
    arrives. That is the defect migration 049 closes -- lots completed after
    a count but dated before it used to come off a counted figure a second
    time.

    `countsTowardStock` marks the rows Current Stock is made of: the size's
    newest count and every movement after it. Never counted:

    - a Bill line with affects_stock = FALSE ("Ledger only", chosen in the
      stock-count conflict flow) -- shown with no balance, matching the
      Stock formula's own affects_stock filter;
    - a PO row -- an order, not a movement, shown in the Order Qty column;
    - anything superseded by a later count.

    The returned `reconciliation` block proves the arithmetic per size
    variant: the counted figure (initial_stock, for a size nobody has
    counted) + incoming - outgoing over the counted rows must equal the
    currentStock the Stock page shows, and `balanced` reports whether it
    does.

    The audit reads every item's ledger, and this is slow for one reason: it
    walks every lot, and works out Current Stock's terms, for each item in
    turn. So `production` ({lower-cased item name: components}) and `terms`
    (the whole of stock_service._get_stock_terms) let a caller reading many
    items hand in those two once. What comes back is the same.
    """
    # Local import: stock_service imports THIS module, so a module-level
    # import would be circular -- same precedent as stock_rows.py's own
    # deferred items_service/units_service imports.
    from . import stock_service

    target = str(item_name or "").strip()
    if not target:
        return build_response(
            True, {"itemName": "", "entries": [], "reconciliation": []}
        )
    target_lower = target.lower()

    entries: list = []

    # `_at` (when the row takes effect) and `_moves` (whether it is a
    # movement at all) drive the replay below and are stripped before the
    # entries are returned. Every `_at` comes from stock_service's moment
    # expressions, the same ones the Stock formula filters on.
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        # Bill: the one term that ADDS to stock, effective when entered.
        cur.execute(
            f"""
            SELECT h.bill_number, h.bill_date, h.vendor, l.size, l.narration,
                   l.qty, l.unit, l.base_qty, l.base_rate, l.affects_stock,
                   {stock_service._BILL_MOMENT_SQL} AS stock_at
            FROM erp.bill_lines l
            JOIN erp.bill_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL AND lower(btrim(l.item_name)) = %s
            """,
            (target_lower,),
        )
        for row in cur.fetchall():
            affects_stock = bool(row["affects_stock"])
            entries.append(
                _ledger_entry(
                    row["bill_date"],
                    "Bill Received" if affects_stock else "Bill (Ledger only)",
                    "BILL",
                    row["bill_number"],
                    row["vendor"],
                    row["size"],
                    row["narration"],
                    incomingQty=float(row["base_qty"] or 0),
                    price=float(row["base_rate"] or 0),
                    unit=row["unit"] or "",
                    enteredQty=float(row["qty"] or 0),
                    _at=row["stock_at"],
                    _moves=affects_stock,
                )
            )

        # Return / Wastage / Issue: all three DEBIT stock, same direction.
        cur.execute(
            f"""
            SELECT h.return_number, h.return_date, h.vendor, l.size, l.narration,
                   l.qty, l.unit, l.base_qty, l.base_rate,
                   {stock_service._doc_moment_sql("h.return_date", "h.created_at")} AS stock_at
            FROM erp.return_lines l
            JOIN erp.return_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL AND lower(btrim(l.item_name)) = %s
              AND l.source_type != 'POOL'
            """,
            (target_lower,),
        )
        for row in cur.fetchall():
            entries.append(
                _ledger_entry(
                    row["return_date"],
                    "Goods Returned",
                    "RETURN",
                    row["return_number"],
                    row["vendor"],
                    row["size"],
                    row["narration"],
                    outgoingQty=float(row["base_qty"] or 0),
                    price=float(row["base_rate"] or 0),
                    unit=row["unit"] or "",
                    enteredQty=float(row["qty"] or 0),
                    _at=row["stock_at"],
                    _moves=True,
                )
            )

        cur.execute(
            f"""
            SELECT h.wastage_id, h.wastage_date, h.vendor, l.size, l.reason,
                   l.qty, l.unit, l.base_qty,
                   {stock_service._doc_moment_sql("h.wastage_date", "h.created_at")} AS stock_at
            FROM erp.wastage_lines l
            JOIN erp.wastage_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL AND lower(btrim(l.item_name)) = %s
              AND l.source_type != 'POOL'
            """,
            (target_lower,),
        )
        for row in cur.fetchall():
            entries.append(
                _ledger_entry(
                    row["wastage_date"],
                    "Wastage",
                    "WASTAGE",
                    row["wastage_id"],
                    row["vendor"],
                    row["size"],
                    row["reason"],
                    outgoingQty=float(row["base_qty"] or 0),
                    unit=row["unit"] or "",
                    enteredQty=float(row["qty"] or 0),
                    _at=row["stock_at"],
                    _moves=True,
                )
            )

        cur.execute(
            f"""
            SELECT h.issue_id, h.issue_date, h.issued_to, h.reference, l.size,
                   l.qty, l.unit, l.base_qty, l.rate,
                   {stock_service._doc_moment_sql("h.issue_date", "h.created_at")} AS stock_at
            FROM erp.issue_lines l
            JOIN erp.issue_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL AND lower(btrim(l.item_name)) = %s
            """,
            (target_lower,),
        )
        for row in cur.fetchall():
            entries.append(
                _ledger_entry(
                    row["issue_date"],
                    "Stock Issued",
                    "ISSUE",
                    row["issue_id"],
                    row["issued_to"],
                    row["size"],
                    row["reference"],
                    outgoingQty=float(row["base_qty"] or 0),
                    price=float(row["rate"] or 0),
                    unit=row["unit"] or "",
                    enteredQty=float(row["qty"] or 0),
                    _at=row["stock_at"],
                    _moves=True,
                )
            )

        # Production: the lot's OWN recorded consumption, every process
        # stage -- not a BOM estimate, and not final-stage lots only.
        components = (
            stock_service._iter_completed_production_components(cur)
            if production is None
            else production.get(target_lower, ())
        )
        for comp in components:
            if comp["itemName"].strip().lower() != target_lower:
                continue
            source = (
                comp["productName"]
                or comp["outputItemName"]
                or comp["processId"]
                or "Production"
            )
            entries.append(
                _ledger_entry(
                    comp["productionDate"],
                    "Production Consumption",
                    "PRODUCTION",
                    comp["lotNumber"],
                    source,
                    comp["size"],
                    " · ".join(filter(None, (comp["processId"], comp["remarks"]))),
                    outgoingQty=comp["baseQty"],
                    unit=comp["unit"],
                    enteredQty=comp["enteredQty"],
                    _at=comp["stockAt"],
                    _moves=True,
                )
            )

        # PO: informational only (an order, not a movement).
        cur.execute(
            f"""
            SELECT h.po_number, h.po_date, h.vendor, l.size, l.narration, l.qty, l.unit, l.base_qty, l.base_rate,
                   {stock_service._doc_moment_sql("h.po_date", "h.created_at")} AS stock_at
            FROM erp.po_lines l
            JOIN erp.po_headers h ON h.id = l.header_id
            WHERE h.deleted_at IS NULL AND lower(btrim(l.item_name)) = %s
            """,
            (target_lower,),
        )
        for row in cur.fetchall():
            entries.append(
                _ledger_entry(
                    row["po_date"],
                    "PO Issued",
                    "PO",
                    f"PO-{row['po_number']}",
                    row["vendor"],
                    row["size"],
                    row["narration"],
                    orderQty=float(row["base_qty"] or 0),
                    price=float(row["base_rate"] or 0),
                    unit=row["unit"] or "",
                    enteredQty=float(row["qty"] or 0),
                    countsTowardStock=False,
                    _at=row["stock_at"],
                    _moves=False,
                )
            )

        # Counts and merges. A count is replayed as a reset of the running
        # balance (see below). A MERGE row is an ordinary dated movement --
        # what _merge_stock_and_delete had to add to keep a merge from
        # losing stock -- and never an anchor.
        cur.execute(
            """
            SELECT sa.id, sa.size, sa.action, sa.old_value, sa.new_value, sa.reason, sa.created_at,
                   u.email AS user_email
            FROM erp.stock_adjustments sa
            LEFT JOIN public.users u ON u.user_id = sa.created_by
            WHERE lower(btrim(sa.item_name)) = %s AND sa.deleted_at IS NULL
            ORDER BY sa.created_at, sa.id
            """,
            (target_lower,),
        )
        for row in cur.fetchall():
            action = str(row["action"] or "").strip().upper()
            old_value = float(row["old_value"] or 0)
            new_value = float(row["new_value"] or 0)
            if action == "MERGE":
                delta = new_value - old_value
                entries.append(
                    _ledger_entry(
                        row["created_at"],
                        "Merged In",
                        "MERGE",
                        "-",
                        row["user_email"] or "System",
                        row["size"],
                        row["reason"],
                        incomingQty=delta if delta > 0 else 0.0,
                        outgoingQty=-delta if delta < 0 else 0.0,
                        _at=row["created_at"],
                        _moves=True,
                    )
                )
                continue
            entries.append(
                _ledger_entry(
                    row["created_at"],
                    "Stock Reset" if action == "RESET" else "Stock Count",
                    "ADJUSTMENT",
                    "-",
                    row["user_email"] or "System",
                    row["size"],
                    row["reason"],
                    countedQty=new_value,
                    # What the Stock page showed when the count was entered.
                    bookAtCount=old_value,
                    _at=row["created_at"],
                    _moves=False,
                    _count={
                        "id": row["id"],
                        "counted": new_value,
                        "recorded": new_value - old_value,
                    },
                )
            )

        cur.execute(
            """
            SELECT item_name, size, initial_stock, threshold
            FROM erp.stock
            WHERE deleted_at IS NULL AND lower(btrim(item_name)) = %s
            ORDER BY size
            """,
            (target_lower,),
        )
        stock_rows_found = cur.fetchall()

        # The very anchors and sums get_stock_data renders from, for this
        # item's sizes only.
        if terms is None:
            terms = stock_service._get_stock_terms(
                cur,
                [
                    (target_lower, (r["size"] or "").strip().lower())
                    for r in stock_rows_found
                ],
            )

    # One order per size, fixed before anything is accumulated, so the
    # display can be its exact reverse.
    #
    # Each count cuts a size's history into segments, and a row's segment is
    # decided by when it took effect -- the very comparison the Stock formula
    # makes, so a row sits on the same side of a count here as it does in
    # Current Stock. A row stamped at exactly a count's moment is inside that
    # count (the formula keeps only `at > count`); a row with no moment has
    # always been there. Each count closes its segment.
    #
    # WITHIN a segment, rows read in date order, as this ledger always has:
    # an item nobody has counted reads exactly as before, and the only rows
    # out of date order are the ones that mean something -- an invoice dated
    # before a count but delivered after it sits just after that count.
    #
    # This used to sort on (date, type) twice -- ascending to accumulate, then
    # `reverse=True` to display. `type` is the row's LABEL, so within a day
    # rows came out alphabetically, and Python's reverse sort keeps equal keys
    # in their original order, so each day ran the opposite way to the rest
    # of the list and the TOP row was not the current balance. Measured: on
    # 321 of 748 size variants the first balance a reader saw was not the
    # stock on hand. Within a day: movements, then rows that move nothing (a
    # PO, a "Ledger only" bill), then by time where it is known; the
    # insertion index keeps each source's own order beyond that.
    entries_by_size: dict = {}
    for index, entry in enumerate(entries):
        entry["_seq"] = index
        entries_by_size.setdefault((entry["size"] or "").strip().lower(), []).append(
            entry
        )

    for group in entries_by_size.values():
        counts = sorted(
            (e for e in group if e.get("_count")),
            key=lambda e: (e["_at"], e["_count"]["id"]),
        )
        count_moments = [e["_at"] for e in counts]
        for position, entry in enumerate(counts):
            entry["_segment"] = position
        for entry in group:
            if not entry.get("_count"):
                entry["_segment"] = (
                    bisect.bisect_left(count_moments, entry["_at"])
                    if entry["_at"] is not None
                    else 0
                )
                # Dated on or before the count it follows: it reached the
                # shelf after that count, which is why it sits after it.
                if entry["_segment"] > 0:
                    previous = counts[entry["_segment"] - 1]
                    if (entry["dateRaw"] or "") <= (previous["dateRaw"] or ""):
                        entry["arrivedAfterCount"] = previous["dateRaw"]
        group.sort(
            key=lambda e: (
                e["_segment"],
                1 if e.get("_count") else 0,
                e["dateRaw"] or "",
                0 if e["_moves"] else 1,
                e["_at"] is not None,
                e["_at"] if e["_at"] is not None else 0,
                e["_seq"],
            )
        )

    initial_by_size = {
        (row["size"] or "").strip().lower(): float(row["initial_stock"])
        for row in stock_rows_found
    }

    # Running stock balance, per size variant. Computed here rather than in
    # the browser for the reason the whole ledger moved server-side: it has
    # to apply the same anchors, rows and signs as Current Stock, or it is a
    # second implementation that merely happens to agree.
    for size_lower, group in entries_by_size.items():
        anchor = terms.anchors.get(f"{target_lower}|{size_lower}")
        anchor_at = anchor[0] if anchor else None
        anchor_id = anchor[2] if anchor else None

        # Where the size's history opens: initial_stock less every count's
        # recorded difference -- stock_service.adjust_stock_manually moves
        # initial_stock by exactly that, so this is the stock the item had
        # before anybody counted it. A size with movements but no erp.stock
        # row opens at zero, the honest reading of "no opening recorded".
        running = initial_by_size.get(size_lower, 0.0) - sum(
            e["_count"]["recorded"] for e in group if e.get("_count")
        )
        for entry in group:
            count = entry.get("_count")
            if count is not None:
                # The count enters as what it did to the book: the variance
                # between what was counted and the balance reached. That keeps
                # ONE running balance continuous from the first row to the
                # last -- computed + variance = counted.
                variance = count["counted"] - running
                entry["computedBalance"] = running
                entry["variance"] = variance
                entry["incomingQty"] = variance if variance > 0 else 0.0
                entry["outgoingQty"] = -variance if variance < 0 else 0.0
                running = count["counted"]
                entry["balance"] = running
                is_anchor = count["id"] == anchor_id
                entry["countsTowardStock"] = is_anchor
                # An earlier count is itself inside the newest one.
                entry["superseded"] = not is_anchor
            elif entry["_moves"]:
                running += entry["incomingQty"] - entry["outgoingQty"]
                entry["balance"] = running
                held = anchor is not None and (
                    entry["_at"] is None or entry["_at"] <= anchor_at
                )
                entry["superseded"] = held
                entry["countsTowardStock"] = not held
            else:
                # A PO or a "Ledger only" bill moved no stock, so it has no
                # balance to report. Deliberately None and not the
                # carried-forward figure: repeating the previous row's number
                # reads as "this row settled at that balance", which is the
                # one thing these rows did not do.
                entry["balance"] = None
                entry["countsTowardStock"] = False

    # Reconciliation, per size variant, against the very terms get_stock_data
    # renders from.
    reconciliation = []
    for row in stock_rows_found:
        size = (row["size"] or "").strip()
        size_lower = size.lower()
        key = f"{target_lower}|{size_lower}"
        initial = float(row["initial_stock"])
        current = terms.current(key, initial)
        anchor = terms.anchors.get(key)

        counted = [
            e
            for e in entries_by_size.get(size_lower, [])
            if e["countsTowardStock"] and not e.get("_count")
        ]
        incoming = sum(e["incomingQty"] for e in counted)
        outgoing = sum(e["outgoingQty"] for e in counted)
        computed = (anchor[1] if anchor else initial) + incoming - outgoing

        reconciliation.append(
            {
                "size": size,
                "initialStock": initial,
                # The count Current Stock starts from; None if never counted.
                "countedStock": anchor[1] if anchor else None,
                "countedAt": anchor[0].isoformat() if anchor else None,
                "incomingQty": incoming,
                "outgoingQty": outgoing,
                "computedStock": computed,
                "currentStock": current,
                "threshold": float(row["threshold"]),
                "isLowStock": current < float(row["threshold"]),
                # Any drift here means a movement exists that the Stock
                # formula counts (or doesn't) differently from this ledger --
                # surfaced rather than hidden, so it can't go unnoticed.
                "balanced": abs(computed - current) < 0.0001,
            }
        )

    # Newest-first for display: the EXACT reverse of the order just
    # accumulated, not a second sort. So the top row of every size is always
    # the last one accumulated, and reading down the column, each balance is
    # the row below it plus that row's movement -- or, on a count, the figure
    # counted. Sizes follow one another; both shells group them by size.
    entries = [
        entry
        for size_lower in sorted(entries_by_size)
        for entry in entries_by_size[size_lower]
    ]
    entries.reverse()
    for entry in entries:
        at = entry.pop("_at", None)
        entry["effectiveAt"] = at.isoformat() if at is not None else ""
        entry.pop("_moves", None)
        entry.pop("_count", None)
        entry.pop("_seq", None)
        entry.pop("_segment", None)

    return build_response(
        True, {"itemName": target, "entries": entries, "reconciliation": reconciliation}
    )
