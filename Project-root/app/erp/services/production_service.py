"""Production, ported from Apps_Script/module_production.js -- the
capstone of Phase 3 manufacturing.

Registering TABLE_NAMES["PRODUCTION"] (migrations/erp/015_production.sql)
activates several already-shipped guarded stubs with zero code changes,
verified by this module's own tests rather than by inspection alone:
contractors_service._contractor_in_use_message/_rename_contractor_everywhere
(a Contractor referenced by a lot can't be deleted; renaming a Contractor
reaches production.assigned_to) and bom_service's BOM Product delete-guard
(a Product referenced by a lot can't be deleted).

Color handling is the most intricate part of saveProduction: Process
Components + Warehouse Pool rows + Process Color Links are each read once
per save and reused for both process_service._compute_color_groups_for_process
(validsation of the submitted colorBreakdown) and
process_service._compute_color_axes_for_process (Primary Axis qty
resolution) -- both landed in Phase 3f specifically for this caller.

Unlike PO/Process/Product IDs (global business-ID sequences), lot numbers
stay a regex-scan-per-prefix (_generate_lot_number) -- see the approved
plan for the full reasoning (a per-prefix sequence would mean creating
Postgres sequences at runtime from a dynamic, user-defined Lot Prefix; the
source itself accepts the same low-concurrency race with no equivalent
replicated here).

Stock is this project's own live-computed view (never materialized) --
unlike the source's recalculateStock(), which had to be called explicitly
because Stock was a real cached sheet, nothing here needs to "trigger" a
Stock rebuild: the next getStockData call already reflects any Production
change via stock_service._get_stock_terms's PRODUCTION
term. Warehouse Pool, by contrast, IS a materialized table in this port
(same as source), so warehouse_service._recalculate_warehouse_pool(cur) is
called unconditionally after every mutating call here, matching source's
own unconditional recalculateWarehousePool() calls.

componentsConsumed is entirely client-submitted -- sanitized/filtered but
never re-derived or cross-validated against the process's actual Process
Components recipe, faithfully matching source's trust-the-client design.

getProductionData deliberately omits orderNumber from its response even
though the column exists -- a confirmed source gap (module_production.js
never includes it either), not fixed here.

saveProduction's edit path has no optimistic-concurrency check at all,
unlike deleteProduction/deleteProductionBulk/updateProductionStatus/
saveProductionSheet (all of which take optional expected* params) -- a
real asymmetry in the source, faithfully preserved.
"""

from __future__ import annotations

import json
import math
import re
from datetime import date

import psycopg2.extras

import database
from . import contractors_service
from . import edit_guard
from . import entry_time
from . import items_service
from . import locks
from . import lot_receipts
from . import lot_reference_service
from . import process_service
from . import tags_service
from . import units_service
from . import warehouse_service
from .current_user import get_current_user_id, get_current_user_name
from .. import config_maps
from .. import date_utils
from ..envelope import build_response
from ..registry import rpc_method

_PRODUCTION_STATUS_OPTIONS = ("Pending", "In Progress", "Completed", "Cancelled")

_COLOR_GROUP_COMMON = config_maps.COMPONENT_COLOR_GROUP_COMMON
_COLOR_COMBO_DELIMITER = config_maps.COLOR_COMBO_DELIMITER


def _completed_at_sql(clicked: str = "NOW()") -> str:
    """erp.production.completed_at (migration 051): the FIRST time a lot was
    marked Completed. warehouse_service judges a lot entered ahead of its date
    by it, so a pool count taken before the work was finished cannot swallow
    the lot.

    Every write of a lot's status uses this one expression; its placeholder is
    "will this write leave the lot Completed?". In an UPDATE the right-hand
    side reads the row as it was, so `status` here is the OLD status.
      - becoming Completed stamps `clicked`, once;
      - an edit that keeps a lot Completed keeps what it had -- NULL included,
        for a lot finished before the activity log began, which then goes on
        being judged by its date;
      - leaving Completed keeps the stamp, so switching a finished lot back
        and forth never turns it into new stock. A lot that has no stamp gets
        the moment it was being judged by, for the same reason.
    """
    return f"""
    CASE
        WHEN %s THEN COALESCE(
            completed_at,
            CASE WHEN lower(status) = 'completed' THEN NULL ELSE {clicked} END
        )
        WHEN lower(status) = 'completed' THEN COALESCE(
            completed_at,
            CASE WHEN created_at IS NOT NULL AND created_at::date = production_date
                 THEN created_at ELSE production_date::timestamptz END
        )
        ELSE completed_at
    END
"""


def _coerce_row_id(row_idx, message: str) -> int:
    """The `int(row_idx)` + try/except that each by-id entry point here
    opened with, four times over, differing only in wording. (The bulk
    delete keeps its own loop: an unparseable id there is one unselectable
    row to skip, not a reason to fail the whole request.)"""
    try:
        return int(row_idx)
    except (TypeError, ValueError):
        raise ValueError(message)


def _coerce_json_list(value, message: str) -> list:
    """A client-submitted JSON array that may arrive already decoded (JSON
    request body) or still as a string (form post) -- both shapes reach
    every one of these endpoints. Anything that is neither is treated as
    absent rather than rejected, which is what each of the three
    hand-rolled copies of this did.
    """
    if isinstance(value, str):
        try:
            value = json.loads(value) if value else []
        except ValueError:
            raise ValueError(message)
    return value if isinstance(value, list) else []


def _sanitize_color_splits(raw, color: str) -> list:
    """One primary colorBreakdown entry's cross-axis allocation cells --
    the operator's answer to "how much of THIS color went with which
    value of the other axis". Shape and rationale are documented on
    warehouse_service._explicit_split_cells, the only consumer.

    Stored verbatim rather than recomputed, because it is recorded fact
    about a physical run and not something the server can re-derive from
    the quantities -- which is the entire reason the field exists.
    """
    cells = []
    for raw_cell in _coerce_json_list(raw, f'Invalid colour allocation for "{color}".'):
        if not isinstance(raw_cell, dict):
            continue
        axes = {
            str(k or "").strip(): str(v or "").strip()
            for k, v in (raw_cell.get("axes") or {}).items()
            if str(k or "").strip() and str(v or "").strip()
        }
        if not axes:
            continue
        cells.append(
            {
                "qty": _validate_number(raw_cell.get("qty"), -10000000, 10000000),
                "axes": axes,
            }
        )
    return cells


def _validate_color_splits(color_breakdown: list) -> None:
    """A cross-axis allocation must describe the WHOLE lot or none of it.

    warehouse_service._lot_split_axis_keys already discards a half-filled
    allocation and falls back to inference, which keeps the pool safe --
    but it does so silently, and an operator who filled in most of a grid
    would never learn their work was dropped. Rejecting here turns that
    into an error at the point of entry, while the numbers are still on
    screen and still fixable.
    """
    primaries = [c for c in color_breakdown if c["countsTowardTotal"]]
    with_splits = [c for c in primaries if c.get("splits")]
    if not with_splits:
        return

    missing = [c for c in primaries if not c.get("splits")]
    if missing:
        listed = ", ".join(f'"{c["color"]}"' for c in missing[:5])
        raise ValueError(
            f"Colour allocation is incomplete -- nothing recorded for {listed}. "
            "Fill in every row of the allocation grid, or clear it entirely."
        )

    for c in with_splits:
        # A cell says how many of THIS colour's units went with one value of
        # the other axis, so it cannot run against the colour's own sign. A
        # row of 10 split as -5 and 15 adds up and would pass the sum check
        # below, and Pass 1 credits each cell as it stands: the lot put -5
        # into a real bucket -- a negative that reads as a recount owed when
        # it is only a mistyped cell. A correction lot (a negative colour
        # quantity) is the mirror image and is held to the mirror rule.
        for cell in c["splits"]:
            if (
                (c["qty"] > 0 and cell["qty"] < 0)
                or (c["qty"] < 0 and cell["qty"] > 0)
                or (c["qty"] == 0 and cell["qty"] != 0)
            ):
                against = ", ".join(cell["axes"].values())
                raise ValueError(
                    f'Colour allocation for "{c["color"]}" puts {cell["qty"]:g} against {against}, '
                    f"but that colour's quantity is {c['qty']:g}. "
                    "Each cell must run the same way as its colour's quantity -- correct it before saving."
                )
        total = sum(cell["qty"] for cell in c["splits"])
        if abs(total - c["qty"]) > 0.0001:
            raise ValueError(
                f'Colour allocation for "{c["color"]}" adds up to {total:g}, '
                f"but that colour's quantity is {c['qty']:g}. "
                "Adjust the allocation so each row matches its colour's quantity."
            )


def _matches_expected(
    product_id: str, qty: float, expected_product_id, expected_qty
) -> bool:
    """The optimistic-concurrency comparison shared by delete_production,
    delete_production_bulk and save_production_sheet. Both expectations
    must be supplied to be checked at all -- a caller that sends neither
    is opting out, which is why these params are optional.
    """
    if expected_product_id is None or expected_qty is None:
        return True
    return (
        product_id.strip().lower() == str(expected_product_id or "").strip().lower()
        and abs(qty - float(expected_qty)) <= 0.0001
    )


def _is_color_scoped(color_group: str) -> bool:
    """A component/pool bucket is scoped to one color only when it names a
    real color group -- blank and the COMMON sentinel both mean "applies to
    the whole lot", and must read against the pool's total rather than any
    one color's sub-total."""
    return bool(color_group) and color_group.upper() != _COLOR_GROUP_COMMON


def _pool_bucket_color(component) -> str:
    """Which Warehouse Pool bucket a POOL component draws FROM.

    `colorGroup` answers a different question -- which of the LOT's own
    output colours this consumption belongs to -- and for a recipe
    component the two coincide, which is why one field served both for so
    long. They come apart the moment a lot consumes a pool item in a colour
    it does not itself produce: a Blue mudguard fitted to a Purple-Wine
    lot. colorGroup must stay Purple-Wine there, or save_production's own
    filter drops the component outright; the debit still has to land on
    Blue. poolColor carries that second answer.

    Falls back to colorGroup whenever poolColor is absent -- which is every
    component written before this field existed, so their attribution is
    unchanged.
    """
    component = component or {}
    return (
        str(component.get("poolColor") or "").strip()
        or str(component.get("colorGroup") or "").strip()
    )


def _pool_available_qty(pool_entry, color_group: str) -> float:
    """One bucket's available quantity, read from the color sub-total or
    the total depending on whether the caller is asking about a
    color-scoped need. Shared by _validate_pool_availability and
    get_process_wip_data, which had drifted apart only in variable names.
    """
    if not pool_entry:
        return 0.0
    if _is_color_scoped(color_group):
        return pool_entry["byColor"].get(color_group.lower(), 0.0)
    return pool_entry["total"]


def _write_component_json(cur, row_id, consumed, custom) -> None:
    """Writes back whichever of a lot's two component arrays actually
    changed, leaving the other untouched via COALESCE. Shared by the two
    bulk rewriters (the rename cascade and the Items Master resync), which
    carried identical copies of this statement.
    """
    cur.execute(
        """
        UPDATE erp.production
        SET components_consumed = COALESCE(%s, components_consumed),
            custom_components = COALESCE(%s, custom_components)
        WHERE id = %s
        """,
        (
            json.dumps(consumed) if consumed is not None else None,
            json.dumps(custom) if custom is not None else None,
            row_id,
        ),
    )


def _validate_number(value, min_value: float, max_value: float) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(n) or n < min_value or n > max_value:
        return 0.0
    return n


def _is_blank_or_zero(value) -> bool:
    text = str(value if value is not None else "").strip()
    if not text:
        return True
    try:
        return float(text) == 0
    except ValueError:
        return False


def _find_bom_product_id(cur, product_id_str: str):
    if not product_id_str:
        return None
    cur.execute(
        "SELECT id FROM erp.bom_products WHERE lower(product_id) = lower(%s) AND deleted_at IS NULL",
        (product_id_str,),
    )
    row = cur.fetchone()
    return row["id"] if row else None


def _find_process_master_id(cur, process_id_str: str):
    if not process_id_str:
        return None
    cur.execute(
        "SELECT id FROM erp.process_master WHERE lower(process_id) = lower(%s) AND deleted_at IS NULL",
        (process_id_str,),
    )
    row = cur.fetchone()
    return row["id"] if row else None


def _find_contractor_id_by_name(cur, name: str):
    if not name:
        return None
    cur.execute(
        "SELECT id FROM erp.contractors WHERE lower(contractor_name) = lower(%s) AND deleted_at IS NULL",
        (name,),
    )
    row = cur.fetchone()
    return row["id"] if row else None


def _generate_lot_number(cur, lot_prefix: str) -> str:
    """Next free LOT-<prefix>-NNNN, scanning every lot that has ever held a
    number under this prefix -- SOFT-DELETED ONES INCLUDED.

    Excluding deleted rows (as this did) made the sequence rewind: delete
    the newest lot under a prefix and the next save is handed that exact
    same lot number, while the deleted row still sits in the table holding
    it (deletes here are soft -- see delete_production's `deleted_at =
    NOW()`, and ix_erp_production_lot_number is non-unique so nothing
    objects). Lot Number is the human identifier every printed Production
    Sheet, Work Order, Issue-Stock reference and audit message quotes, so
    two rows sharing one is a real ambiguity -- and restoring the deleted
    lot would leave two live rows with the same number.

    The prefix filter runs in SQL rather than over every lot in the table:
    lower(lot_number) LIKE lower(...) is exactly what
    ix_erp_production_lot_number indexes, and the regex below still has the
    final say on shape (LIKE can't express "digits only", and % would also
    match e.g. LOT-AB-01-REWORK).

    One lot at a time, whatever the prefix: two saves within the time one
    takes used to read the same highest number and both use the next. A
    PI/Estimate asks for one per product line, in the lines' order, so a
    lock per prefix could leave two of them waiting for each other.

    LIKE metacharacters in the prefix are escaped as defence in depth only:
    save_process already constrains Lot Prefix to 1-6 letters/digits, so
    none can occur today. It is one line because the failure it prevents is
    silent and expensive -- a trailing backslash would escape the pattern's
    own %, match nothing, and hand out a lot number already in use.
    """
    prefix = str(lot_prefix or "").strip().upper()
    pattern = re.compile(rf"^LOT-{re.escape(prefix)}-(\d+)$", re.IGNORECASE)
    like_prefix = prefix.replace("\\", r"\\").replace("%", r"\%").replace("_", r"\_")
    locks.lock_namespace(cur, locks.LOT_NUMBER)
    cur.execute(
        "SELECT lot_number FROM erp.production WHERE lower(lot_number) LIKE lower(%s)",
        (f"LOT-{like_prefix}-%",),
    )
    max_num = 0
    for row in cur.fetchall():
        match = pattern.match(str(row["lot_number"] or "").strip())
        if match:
            num = int(match.group(1))
            if num > max_num:
                max_num = num
    return f"LOT-{prefix}-{max_num + 1:04d}"


def _poolneed_key(item_name_lower: str, color_group: str) -> str:
    return f"{item_name_lower}||{color_group.lower() if _is_color_scoped(color_group) else ''}"


def _with_master_narration(cur, components: list) -> list:
    """Overwrites each component's `narration` with the current Items
    Master narration for its name+size, leaving it alone when Items Master
    doesn't know the item or has nothing set (see
    items_service.get_item_narration_map, which omits blanks for exactly
    this reason). Ports module_production.js#_withMasterNarration.

    Applied at the two points that WRITE a lot's component JSON --
    save_production and save_production_sheet -- so the snapshot is always
    stored fresh rather than persisting whatever the client happened to have
    on screen. Without this, a lot saved from a form still holding a stale
    narration (or an Edit Lot reopened long after the item's narration was
    corrected) would quietly write the stale text back and undo
    refresh_production_components_from_items_master.
    """
    if not components:
        return components
    narration_map = items_service.get_item_narration_map(cur)
    for comp in components:
        name = str(comp.get("itemName") or "").strip()
        if not name:
            continue
        master = narration_map.get(
            f"{name.lower()}|{str(comp.get('size') or '').strip().lower()}"
        )
        if master:
            comp["narration"] = master
    return components


def _check_item_sizes(cur, components: list) -> None:
    """Refuses a Stock line naming an Items Master item in a size Items
    Master does not have.

    Stock is kept per item and size, so such a line takes its parts off no
    Stock row at all: the size the lot really used keeps reading too high,
    and nothing says so. The desktop lot form wrote them until 2026-11-24 --
    swapping a recipe row's item kept the size of the item it replaced (see
    production.js _sizeAndUnitAfterPick) -- 11 lines on 5 lots between 17
    and 21/11/2026, 250 parts that never came off. A name Items Master does
    not know at all is left as it always was: there is no size to hold it
    to, and the Audit reports it.
    """
    names = sorted(
        {c["itemName"].strip().lower() for c in components if c["sourceType"] == "ITEM"}
    )
    if not names:
        return
    cur.execute(
        "SELECT lower(btrim(item_name)) AS k, COALESCE(btrim(size), '') AS size "
        "FROM erp.items WHERE deleted_at IS NULL AND lower(btrim(item_name)) = ANY(%s) "
        "ORDER BY 1, 2",
        (names,),
    )
    sizes: dict = {}
    for row in cur.fetchall():
        sizes.setdefault(row["k"], []).append(row["size"])
    wrong: list = []
    for c in components:
        if c["sourceType"] != "ITEM":
            continue
        known = sizes.get(c["itemName"].strip().lower())
        if not known or c["size"].strip().lower() in {s.lower() for s in known}:
            continue
        has = ", ".join(s or "no size" for s in known)
        size = f'size "{c["size"]}"' if c["size"] else "no size"
        line = f"{c['itemName']} is not in Items Master in {size} (it has {has})."
        if line not in wrong:
            wrong.append(line)
    if wrong:
        raise ValueError(
            " ".join(wrong)
            + " Change the size on that line to the one the lot used, then save again."
        )


def _consolidate_duplicate_components(components: list, in_base_unit=None) -> list:
    """Collapses more than one submitted line for the same physical
    consumption (same itemName+size+colorGroup) into one, instead of
    writing them as separate array entries that would each independently
    debit Stock (ITEM) or Warehouse Pool (POOL) for the same material --
    this is the guard against a lot's own components_consumed silently
    double-deducting, whatever client-side bug produced the duplicate (a
    stale row left behind after switching a component's source, a
    reconstruction bug in the Edit Lot form, a double-submitted add, ...).

    Two lines for the same item+size+colorGroup but DIFFERENT sourceType
    (one ITEM, one POOL) are refused outright rather than merged -- an
    ITEM qty and a POOL qty debit two different systems (Stock vs
    Warehouse Pool), so summing them would silently pick one meaning and
    discard the other. This is exactly the "changed a component's source
    from Stock to Warehouse Pool (or back) on an already-completed lot"
    case: if the old line wasn't actually replaced, both would otherwise
    fire, deducting the same material from both places for one lot.

    Two lines that agree on sourceType are safe to sum -- same system,
    same physical meaning, and summing is exactly what a lot that
    legitimately lists the same item twice (e.g. two recipe rows for one
    item) already implies. Summed in ONE unit: a quantity means nothing
    without its unit, and 1 Gross + 40 Pcs added as numbers under the
    first line's unit came to 41 Gross -- 5,904 spokes for 184. When the
    lines disagree on unit, `in_base_unit(component)` gives each one's
    (quantity in its item's Base Unit, that Base Unit), and the merged line
    is in the Base Unit. A unit that can't be converted is refused, as two
    different units for one consumption are something only the operator
    can settle.
    """
    order: list = []
    groups: dict = {}
    for c in components:
        key = (
            str(c.get("itemName") or "").strip().lower(),
            str(c.get("size") or "").strip().lower(),
            str(c.get("colorGroup") or "").strip().lower(),
            # Two rows for the same item under the same LOT colour that
            # draw on different pool buckets (20 Blue and 30 Red mudguards
            # both fitted to the Purple-Wine units) are not duplicates --
            # merging them would keep the total and silently lose one
            # bucket's share of it.
            str(c.get("poolColor") or "").strip().lower(),
        )
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(c)

    result = []
    for key in order:
        entries = groups[key]
        if len(entries) == 1:
            result.append(entries[0])
            continue

        source_types = {e["sourceType"] for e in entries}
        if len(source_types) > 1:
            raise ValueError(
                f'"{entries[0]["itemName"]}" is listed as consumed from both Stock and Warehouse Pool '
                "in this lot. Remove the duplicate line (keep only the correct source) before saving --"
                " saving both would deduct this item from both places for the same lot."
            )

        merged = dict(entries[0])
        units = {str(e.get("unit") or "").strip().lower() for e in entries}
        if len(units) == 1:
            merged["qty"] = sum(e["qty"] for e in entries)
        else:
            if in_base_unit is None:
                raise TypeError(
                    "in_base_unit is needed to add up lines in different units"
                )
            try:
                converted = [in_base_unit(e) for e in entries]
            except ValueError:
                listed = " and ".join(
                    sorted(
                        {
                            str(e.get("unit") or "").strip() or "base unit"
                            for e in entries
                        }
                    )
                )
                raise ValueError(
                    f'"{entries[0]["itemName"]}" is listed more than once in this lot, in '
                    f"{listed}, and those can't be added together. Use one unit for it."
                )
            merged["qty"] = sum(qty for qty, _unit in converted)
            merged["unit"] = converted[0][1]
        result.append(merged)

    return result


def _sheet_signature(components) -> list:
    """A lot's components as its Production Sheet shows them -- item, size,
    colour, pool bucket and quantity -- for telling whether an edit changed
    them. Narration and unit are left out: both are re-derived from Items
    Master on every save and every display, so a difference there is not a
    change anyone made to the lot.
    """
    rows = []
    for c in components or []:
        c = c or {}
        color_group = str(c.get("colorGroup") or "").strip()
        if not color_group or process_service._is_common_color_group(color_group):
            color_group = ""
        rows.append(
            (
                str(c.get("itemName") or "").strip().lower(),
                str(c.get("size") or "").strip().lower(),
                color_group.lower(),
                str(c.get("poolColor") or "").strip().lower(),
                round(_validate_number(c.get("qty"), -10000000, 10000000), 6),
            )
        )
    return sorted(rows)


def _dropped_component_warning(dropped: list) -> str | None:
    """The message for components save_production refused to record because
    they name a colour this lot does not produce. Names them -- up to three,
    then a count -- because "some components were not saved" is not
    something an operator can act on, and this is the only notice they get.
    """
    if not dropped:
        return None
    labels = [f"{c['itemName']} ({c['colorGroup']})" for c in dropped[:3]]
    listed = ", ".join(labels)
    if len(dropped) > 3:
        listed = f"{listed} and {len(dropped) - 3} more"
    return (
        f"Warning: {len(dropped)} component(s) were NOT recorded because they are scoped to a colour "
        f"this lot does not produce -- {listed}. Add that colour to the lot, or remove the component."
    )


def _receipt_line_label(color, size) -> str:
    color = str(color or "").strip() or "(no colour)"
    size = str(size or "").strip()
    return f"{color} ({size})" if size else color


def _check_lot_keeps_its_receipts(color_breakdown, qty, receipts) -> None:
    """Refuses a lot edit that would leave something it already received
    with no home: a colour taken off the lot, or cut below what came back
    of it. The receipts stay true -- the goods did arrive -- so the edit is
    what has to give, or the receipt is deleted first."""
    received = lot_receipts.received_amounts(receipts)
    if not any(qty_in > 0 for qty_in in received.values()):
        return
    labels = {
        lot_receipts.line_key(line["color"], line["size"]): _receipt_line_label(
            line["color"], line["size"]
        )
        for receipt in receipts or []
        for line in receipt["lines"]
    }
    shape = lot_receipts.LotShape(color_breakdown, qty)
    colourless = lot_receipts.line_key("", "")
    for key, got in received.items():
        if got <= 0:
            continue
        have = shape.qty_by_key.get(key)
        got_text = lot_receipts.fmt_qty(got)
        if have is None:
            if key == colourless:
                raise ValueError(
                    f"This lot has {got_text} received without a colour, so it can't "
                    "be split into colours now. Delete its receipts first."
                )
            raise ValueError(
                f"{labels.get(key, key)} has {got_text} received, so it can't be "
                "taken off this lot. Delete its receipts first."
            )
        if have < got - 1e-9:
            what = "This lot" if key == colourless else labels.get(key, key)
            raise ValueError(
                f"{what} has {got_text} received, so its quantity can't go below "
                f"{got_text}. Delete a receipt first if fewer really came back."
            )


def _build_pool_needed_map(components: list) -> dict:
    pool_needed: dict = {}
    for c in components or []:
        c = c or {}
        if str(c.get("sourceType") or "").strip().upper() != "POOL":
            continue
        item_name = str(c.get("itemName") or "").strip()
        if not item_name:
            continue
        color_group = _pool_bucket_color(c)
        is_color_scoped = _is_color_scoped(color_group)
        key = _poolneed_key(item_name.lower(), color_group)
        entry = pool_needed.setdefault(
            key,
            {
                "itemName": item_name,
                "colorGroup": color_group if is_color_scoped else "",
                "isColorScoped": is_color_scoped,
                "qty": 0.0,
            },
        )
        entry["qty"] += float(c.get("qty") or 0)
    return pool_needed


def _in_pool_units(cur, components: list) -> list:
    """`components` with each POOL quantity in the unit the pool counts in,
    ready for _build_pool_needed_map."""
    unit_maps: dict = {}
    converted = []
    for c in components or []:
        c = c or {}
        if str(c.get("sourceType") or "").strip().upper() == "POOL":
            qty = float(c.get("qty") or 0)
            c = {
                **c,
                "qty": warehouse_service.pool_component_qty(cur, c, qty, unit_maps),
            }
        converted.append(c)
    return converted


def _validate_pool_availability(
    cur, pool_needed: dict, already_consumed: dict = None
) -> list:
    """The draws in `pool_needed` that the pool row they name can't cover, as
    (need, what that row has for this lot). Read before the save; _rebuild_pool
    says after it whether the lot did go short."""
    # DATA-002. Same check-then-act as dispatch, one level up the process:
    # two operators completing lots that draw the same pooled component both
    # read the same availability and both pass, and the pool goes negative.
    #
    # Locked here, inside the validator, rather than at each of its callers:
    # this function is the single place pool availability is read for a
    # decision, so a caller cannot forget. Callers run under
    # @database.transactional, so `cur` is the deciding transaction and the
    # lock releases with it.
    #
    # POOL, not DISPATCH: a pool bucket and a ready-to-dispatch product are
    # different quantities. _recalculate_warehouse_pool takes the same
    # namespace lock, so a rebuild cannot interleave with a decision made
    # against what it is rebuilding.
    locks.lock_namespace(cur, locks.POOL)

    pool_available_map = warehouse_service._get_pool_available_qty_map(cur)
    already_consumed = already_consumed or {}
    short: list = []
    for key, need in pool_needed.items():
        current_available_qty = _pool_available_qty(
            pool_available_map.get(need["itemName"].lower()),
            need["colorGroup"] if need["isColorScoped"] else "",
        )
        available_for_this_lot = current_available_qty + already_consumed.get(key, 0)
        if need["qty"] > available_for_this_lot + 0.0001:
            short.append((need, available_for_this_lot))
    return short


def _rebuild_pool(cur, lot_number: str, short: list) -> str:
    """Rebuilds the Warehouse Pool after `lot_number` was saved, and returns
    the warning for the save's message: the first draw that went short, or "".

    `short` is _validate_pool_availability's answer. It goes by the row each
    draw names, and for a colour the rebuild has the last word: another row
    may pay (warehouse_service.color_row_that_pays), and each is judged on
    the lot's own day. So a colour went short only if a row that this lot was
    charged to is below zero now.
    """
    lines: list = []
    warehouse_service._recalculate_warehouse_pool(cur, lines if short else None)
    if not short:
        return ""

    pool = warehouse_service._get_pool_available_qty_map(cur)
    for need, available in short:
        item, color, elsewhere = need["itemName"], need["colorGroup"], ""
        label = item
        if need["isColorScoped"]:
            label = f'{item}" in color "{color}'
            named = set(warehouse_service._color_parts(color))
            balances = pool.get(item.lower(), {}).get("byColor", {})
            charged = {
                line["bucketKey"][2]
                for line in lines
                if line["ref"] == str(lot_number or "")
                and line["outQty"]
                and line["bucketKey"][:2] == (item.lower(), "")
            }
            if not any(
                balances.get(row, 0.0) < -0.0001
                for row in charged
                if named <= set(warehouse_service._color_parts(row))
            ):
                continue
            stock = warehouse_service.pool_stock_by_color(cur, item)
            fuller = warehouse_service.color_rows_naming_more(color, stock)
            if fuller:
                listed = " and ".join(
                    f'{lot_receipts.fmt_qty(stock[c])} under "{c}"' for c in fuller
                )
                elsewhere = (
                    f" Also in stock: {listed}. If the lot used any of those, "
                    "edit it and pick that colour."
                )
        return (
            f'Warning: Only {lot_receipts.fmt_qty(available)} unit(s) of "{label}" '
            "are available in the Warehouse Pool. Warehouse Pool stock will now "
            f"show negative for this item.{elsewhere}"
        )
    return ""


def backfill_production_consumed_item_refs(
    cur, old_name: str, old_size: str, new_name: str, new_size: str
) -> None:
    """Repoints an Items Master rename/merge into every lot's saved
    components_consumed/custom_components JSON -- called from
    items_service._propagate_item_identity_change. Ports
    backfillProductionConsumedItemRefs (module_production.js).

    components_consumed entries with sourceType 'POOL' are a different
    identity space (a Warehouse Pool bucket's Output Item Name, not an
    Items Master item) and must never be touched here, same rule as
    Process Components' ITEM-vs-POOL distinction. custom_components (the
    Production Sheet print customization list) has no sourceType marker at
    all -- every entry there is renamed unconditionally, matching source.

    A lot's inspection follows its rows (inspection_service.SheetRenames).
    """
    # Local import: inspection_service imports this module.
    from . import inspection_service

    def _repoint(components, match_source_type: bool):
        if not components:
            return None
        changed = False
        for comp in components:
            if (
                match_source_type
                and str(comp.get("sourceType") or "").strip().upper() == "POOL"
            ):
                continue
            row_name = str(comp.get("itemName") or "").strip().lower()
            row_size = str(comp.get("size") or "").strip().lower()
            if (
                row_name == old_name.strip().lower()
                and row_size == old_size.strip().lower()
            ):
                comp["itemName"] = new_name
                comp["size"] = new_size
                changed = True
        return components if changed else None

    cur.execute(
        "SELECT id, components_consumed, custom_components FROM erp.production WHERE deleted_at IS NULL"
    )
    rows = cur.fetchall()
    inspections = inspection_service.SheetRenames(cur)
    for row in rows:
        inspections.before(row)
        rewritten_consumed = _repoint(
            row["components_consumed"] or [], match_source_type=True
        )
        rewritten_custom = _repoint(
            row["custom_components"] or [], match_source_type=False
        )
        if rewritten_consumed is None and rewritten_custom is None:
            continue
        _write_component_json(cur, row["id"], rewritten_consumed, rewritten_custom)
        inspections.after(
            row["id"], row["custom_components"], row["components_consumed"]
        )


_PRODUCTION_SELECT_COLS = """
    id, production_date, product_id, product_name, qty, assigned_by, assigned_to,
    status, remarks, custom_components, sheet_remarks, process_id, lot_number,
    contractor_rate, contractor_payable, extra_charge_type, extra_charge_amount,
    output_item_name, components_consumed, color, color_breakdown, row_version
"""

# The list without what only one opened lot needs. The materials alone were
# 10 of the 12.8 MB every load of the list had grown to by 2026-12-26.
_PRODUCTION_LIST_COLS = """
    id, production_date, product_id, product_name, qty, assigned_by, assigned_to,
    status, remarks, process_id, lot_number, contractor_rate, contractor_payable,
    extra_charge_type, extra_charge_amount, output_item_name, color,
    color_breakdown, row_version
"""


def _receipt_fields(row, receipts) -> dict:
    """What a lot has received so far, and what it still has to come.

    The balance is only ever outstanding on an open lot. A Completed lot has
    no balance -- Completed counts the whole lot as received -- and a
    Cancelled one dropped its balance."""
    receipts = receipts or []
    balance = 0.0
    if lot_receipts.is_open(row["status"]):
        shape = lot_receipts.LotShape(row["color_breakdown"], row["qty"])
        balance = sum(shape.balance(lot_receipts.received_amounts(receipts)).values())
    return {
        "receivedQty": sum(r["qty"] for r in receipts),
        "balanceQty": balance,
        "receiptCount": len(receipts),
    }


def _inspection_stages(cur, rows) -> dict:
    """Each lot's inspection stage, by lot id (inspection_service.load_stages).
    Imported here: inspection_service imports this module."""
    from . import inspection_service

    return inspection_service.load_stages(cur, rows)


def _row_to_production_record(
    row, receipts=None, lot_refs=None, inspection_stage=None
) -> dict:
    """`inspection_stage` is inspection_service.stage()'s word, '' for a
    Cancelled lot never inspected -- the tag under the lot's status. Left out
    when it was not worked out (a receipts view, which reads no references
    either and so gives no version): a row patched in place keeps the one it
    had."""
    record = _production_record_fields(row, receipts, lot_refs)
    if inspection_stage is not None:
        record["inspectionStage"] = inspection_stage
        record["version"] = _lot_version(row, lot_refs)
        record["brief"] = False
        record["stamp"] = _stamp(row)
    return record


# What the lot form doesn't send back: the Production Sheet's own copy, saved
# apart from the lot, and the figures save_production works out itself.
_NOT_ON_THE_LOT_FORM = (
    "custom_components",
    "sheet_remarks",
    "contractor_rate",
    "contractor_payable",
    "extra_charge_amount",
    "row_version",
)


def _stamp(row) -> str:
    """Changes with every write to the lot. A phone keeps whole lots, and
    uses one only while the list still says the same."""
    return str(row["row_version"] or "")


def _lot_version(row, lot_refs) -> str:
    said = {k: v for k, v in row.items() if k not in _NOT_ON_THE_LOT_FORM}
    return edit_guard.version_of([said, [ref["rowIdx"] for ref in lot_refs or []]])


def _only_its_inspection_began(cur, lot_id: int, form_data: dict) -> bool:
    """Whether all that changed since the form was opened is that an inspector
    began on the lot: the first tick moves it from Pending to In Progress,
    the one write inspection_service makes to a lot.

    That tick used to refuse the save, and every save after it from the same
    form: LOT-PJKI26-0013 was refused six times on 2026-12-31. It undoes
    nothing the form says, so there is nothing to open the lot again for.
    With any other change beside it the save is refused as before, and so is
    one over a status somebody moved on a lot nobody is inspecting.
    """
    expected = str(form_data.get("expectedVersion") or "").strip()
    if not expected:
        return False
    cur.execute(
        f"SELECT {_PRODUCTION_SELECT_COLS} FROM erp.production p "
        "WHERE p.id = %s AND p.status = 'In Progress' AND EXISTS "
        "(SELECT 1 FROM erp.lot_inspections i WHERE i.production_id = p.id)",
        (lot_id,),
    )
    row = cur.fetchone()
    if row is None:
        return False
    refs = lot_reference_service.load_lot_refs(cur, [lot_id]).get(lot_id)
    return _lot_version({**row, "status": "Pending"}, refs) == expected


def _production_record_fields(row, receipts, lot_refs) -> dict:
    return {
        **_production_list_fields(row, receipts, lot_refs),
        "customComponents": row["custom_components"] or [],
        "sheetRemarks": row["sheet_remarks"] or "",
        "componentsConsumed": row["components_consumed"] or [],
    }


def _production_list_fields(row, receipts, lot_refs) -> dict:
    return {
        **_receipt_fields(row, receipts),
        "lotRefs": lot_refs or [],
        "rowIdx": row["id"],
        "date": date_utils.to_display_string(row["production_date"]) or "",
        "dateRaw": date_utils.to_iso_string(row["production_date"]) or "",
        "productId": row["product_id"] or "",
        "productName": row["product_name"] or "",
        "qty": float(row["qty"]),
        "assignedBy": row["assigned_by"] or "",
        "assignedTo": row["assigned_to"] or "",
        "status": row["status"] or "",
        "remarks": row["remarks"] or "",
        "processId": row["process_id"] or "",
        "lotNumber": row["lot_number"] or "",
        "contractorRate": float(row["contractor_rate"]),
        "contractorPayable": float(row["contractor_payable"]),
        "extraChargeType": row["extra_charge_type"] or "",
        "extraChargeAmount": float(row["extra_charge_amount"]),
        "outputItemName": row["output_item_name"] or "",
        "color": row["color"] or "",
        "colorBreakdown": row["color_breakdown"] or [],
    }


def _newest_first(records) -> list:
    records.sort(key=lambda r: (r["dateRaw"] or "", r["rowIdx"]), reverse=True)
    return records


@rpc_method("getProductionList")
def get_production_list():
    """Every lot as the Production list shows it, newest first.

    `brief` says that this is not the whole lot: its materials, its saved
    sheet and its `version` are left out, and getProductionLots has them.
    There is no version here on purpose. A form filled from a brief lot would
    save it without its materials, so one is never to be opened from it.
    """
    # Autocommit for the reason get_production_data gives.
    with database.get_conn(
        cursor_factory=psycopg2.extras.RealDictCursor, autocommit=True
    ) as (
        _conn,
        cur,
    ):
        cur.execute(
            f"SELECT {_PRODUCTION_LIST_COLS} FROM erp.production WHERE deleted_at IS NULL"
        )
        rows = cur.fetchall()
        receipts_by_lot = lot_receipts.load_receipts(cur)
        refs_by_lot = lot_reference_service.load_lot_refs(cur)
        stages = _inspection_stages(cur, rows)

    records = [
        {
            **_production_list_fields(
                row, receipts_by_lot.get(row["id"]), refs_by_lot.get(row["id"])
            ),
            "inspectionStage": stages.get(row["id"], ""),
            "brief": True,
            "stamp": _stamp(row),
        }
        for row in rows
    ]
    return build_response(True, _newest_first(records))


# The screens ask for 100 at a time; this only stops a call for everything.
_MAX_LOTS_IN_FULL = 500


@rpc_method("getProductionLots")
def get_production_lots(row_idxs):
    """The given lots in full, as getProductionData has them. One deleted
    since the list was read is not among them."""
    ids = sorted({int(i) for i in row_idxs or []})
    if len(ids) > _MAX_LOTS_IN_FULL:
        raise ValueError(f"Ask for at most {_MAX_LOTS_IN_FULL} lots at a time.")
    with database.get_conn(
        cursor_factory=psycopg2.extras.RealDictCursor, autocommit=True
    ) as (
        _conn,
        cur,
    ):
        cur.execute(
            f"SELECT {_PRODUCTION_SELECT_COLS} FROM erp.production "
            "WHERE id = ANY(%s) AND deleted_at IS NULL",
            (ids,),
        )
        records = _full_records(cur, cur.fetchall(), ids)
    return build_response(True, _newest_first(records))


def _full_records(cur, rows, lot_ids=None) -> list:
    """`rows` as whole lots. `lot_ids` narrows what is read beside them."""
    receipts_by_lot = lot_receipts.load_receipts(cur, lot_ids)
    refs_by_lot = lot_reference_service.load_lot_refs(cur, lot_ids)
    stages = _inspection_stages(cur, rows)
    return [
        _row_to_production_record(
            row,
            receipts_by_lot.get(row["id"]),
            refs_by_lot.get(row["id"]),
            stages.get(row["id"], ""),
        )
        for row in rows
    ]


@rpc_method("getProductionData")
def get_production_data():
    """Every lot in full. The screens read getProductionList since 2026-12-26;
    this stays for the audit, and for a page opened before then, which would
    save a lot without its materials if they were missing here."""
    # Autocommit: no transaction stays open while fetchall() turns every lot
    # and its components (8 MB of JSON by 2026-11) into Python. Postgres
    # ends a session left idle inside a transaction for 60 s, and on a cold
    # morning (2026-11-06) that conversion took longer: the receipts query
    # after it then failed with "SSL connection has been closed
    # unexpectedly", three times in two minutes. Nothing here needs one
    # transaction -- under READ COMMITTED each statement takes its own
    # snapshot either way.
    with database.get_conn(
        cursor_factory=psycopg2.extras.RealDictCursor, autocommit=True
    ) as (
        _conn,
        cur,
    ):
        cur.execute(
            f"SELECT {_PRODUCTION_SELECT_COLS} FROM erp.production WHERE deleted_at IS NULL"
        )
        records = _full_records(cur, cur.fetchall())
    return build_response(True, _newest_first(records))


def _fetch_production_record(cur, row_idx):
    """Reads one freshly-written production row back by id, so
    save_production can hand it to the client for an in-place row-patch
    instead of a full reload."""
    cur.execute(
        f"SELECT {_PRODUCTION_SELECT_COLS} FROM erp.production WHERE id = %s",
        (row_idx,),
    )
    row = cur.fetchone()
    if not row:
        return None
    return _full_records(cur, [row], [row["id"]])[0]


@rpc_method("getProcessWipData")
def get_process_wip_data(process_id):
    components = process_service.get_process_components_data(process_id)["data"]
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        pool_qty_map = warehouse_service._get_pool_available_qty_map(cur)

    records = []
    for c in components:
        if c["sourceType"] != "POOL":
            continue
        available_qty = _pool_available_qty(
            pool_qty_map.get(str(c["itemName"] or "").strip().lower()),
            str(c.get("colorGroup") or "").strip(),
        )
        records.append({"outputItemName": c["itemName"], "availableQty": available_qty})

    return build_response(True, records)


@rpc_method("saveProduction", mutation=True)
@database.transactional
def save_production(conn, cur, form_data):
    form_data = form_data or {}

    process_id = str(form_data.get("processId") or "").strip()
    if not process_id:
        raise ValueError("A Process must be selected for this lot.")

    assigned_to = str(form_data.get("assignedTo") or "").strip()
    if not assigned_to:
        raise ValueError("A Contractor (Assigned To) is required for this lot.")

    all_processes = process_service._get_all_processes(cur)
    process = warehouse_service._find_process_record(process_id, all_processes)
    if process is None:
        raise ValueError(
            f'Process "{process_id}" was not found. It may have been deleted.'
        )

    # Output Item Name defaults to the process's own -- editable per lot
    # (e.g. this run actually produced a variant/rework SKU) without
    # touching the process master, which every *other* lot still inherits.
    # On a final-stage lot a custom name gets a pool bucket of its own,
    # exactly scoped to this lot. On any other it is only a label: the goods
    # are credited to the process's own output, which is what the next stage
    # draws on (see _recalculate_warehouse_pool's Pass 1).
    output_item_name = (
        str(form_data.get("outputItemName") or "").strip() or process["outputItemName"]
    )

    # Read once, reused for both color-group validation and Primary Axis
    # qty resolution below -- avoids doubling reads on the busiest write path.
    color_components = process_service._fetch_process_components(cur, process_id)
    pool_rows = process_service._pool_rows_with_unfinished(cur, color_components)
    color_links = process_service._get_all_process_color_links(cur)
    color_master_names = process_service._get_color_master_names(cur)
    color_overrides = process_service._get_all_process_color_overrides(cur).get(
        process_id.lower()
    )
    # Logged colors are passed in for the same reason the checklist the
    # operator filled in includes them (getProcessColorGroups ->
    # _compute_known_colors_for_process): without them a process whose
    # color mode comes entirely from its own Production history validates
    # as non-color here, the else branch below reads the plain `qty` the
    # client already deleted, and the lot lands with qty 0. See
    # _compute_color_groups_with_overrides_for_process's own docstring.
    logged_colors = process_service._get_production_logged_colors_by_process(
        cur, process_id
    ).get(process_id.lower(), [])
    available_color_groups = (
        process_service._compute_color_groups_with_overrides_for_process(
            process_id,
            color_components,
            pool_rows,
            color_links,
            color_master_names,
            color_overrides,
            logged_colors,
        )
    )

    raw_breakdown = _coerce_json_list(
        form_data.get("colorBreakdown"), "Invalid color breakdown data format."
    )

    has_custom_breakdown = any((c or {}).get("isCustom") for c in raw_breakdown)

    qty = None
    color = ""
    color_breakdown = []

    if available_color_groups or has_custom_breakdown:
        for c in raw_breakdown:
            c = c or {}
            entry = {
                "color": str(c.get("color") or "").strip(),
                "size": str(c.get("size") or "").strip(),
                "qty": _validate_number(c.get("qty"), -10000000, 10000000),
                "isCustom": bool(c.get("isCustom")),
                "countsTowardTotal": c.get("countsTowardTotal") is not False,
                "axisKey": str(c.get("axisKey") or "").strip(),
            }
            # Only the quantity-bearing axis carries an allocation: a cell
            # says how much of ONE primary color went with a given value of
            # another axis, so the same field on a non-primary entry would
            # be describing a quantity that never counted toward the lot.
            if entry["countsTowardTotal"]:
                cells = _sanitize_color_splits(c.get("splits"), entry["color"])
                if cells:
                    entry["splits"] = cells
            if entry["color"]:
                color_breakdown.append(entry)

        _validate_color_splits(color_breakdown)

        if not color_breakdown:
            raise ValueError(
                "At least one Color is required for this lot "
                "(this process has color-specific components)."
            )

        invalid_color = next(
            (
                c
                for c in color_breakdown
                if not c["isCustom"]
                and not any(
                    ag.lower() == c["color"].lower() for ag in available_color_groups
                )
            ),
            None,
        )
        if invalid_color:
            raise ValueError(
                f'Color "{invalid_color["color"]}" is not a configured color sub-group for this process. '
                "It may have been removed -- refresh and re-select."
            )

        # Auto-register any genuinely new color the operator typed via
        # "+ Add Custom Sub-Group" into Color Master, so it's available
        # everywhere else Color Master feeds a picker instead of staying
        # invisible outside this one process's own logged history.
        custom_color_names = [c["color"] for c in color_breakdown if c["isCustom"]]
        if custom_color_names:
            tags_service.ensure_color_master_entries(cur, custom_color_names)

        color = ", ".join(
            f"{c['color']} ({c['size']})" if c["size"] else c["color"]
            for c in color_breakdown
        )

        # The operator can pick (or change) the Primary Axis directly on the
        # Production Lot form -- that choice arrives as
        # formData.primaryColorAxis and takes precedence over the process's
        # stored default for THIS lot. Neither picked here nor stored on the
        # process (and not a stale stored label either): the process still
        # falls back to its first axis in recipe order rather than to
        # legacy "sum every axis" summing, so a multi-axis lot can't
        # double-count just because nobody has been into the Process editor
        # yet (see process_service._default_primary_color_axis_label, which
        # resolves the identical default at save and read time). A process
        # with no axes at all resolves to none of this and keeps the legacy
        # branch below, unchanged.
        submitted_primary_color_axis = str(
            form_data.get("primaryColorAxis") or ""
        ).strip()
        # The Primary radio's own axis KEY, sent beside the label by clients
        # that know to. A label is not unique: a tag axis named after the
        # pool item it sits beside carries that item's name too, and a label
        # then resolves to whichever of the two comes first in recipe order --
        # the lot saved the OTHER group's quantity as its total. A key cannot
        # collide. Older clients, and mobile outbox entries queued before
        # them, send only the label and keep resolving exactly as before.
        submitted_primary_axis_key = str(
            form_data.get("primaryColorAxisKey") or ""
        ).strip()
        stored_primary_color_axis = str(process.get("primaryColorAxis") or "").strip()
        requested_primary_color_axis = (
            submitted_primary_color_axis or stored_primary_color_axis
        )
        axes = process_service._compute_color_axes_for_process(
            process_id, color_components, pool_rows, color_links
        )
        # A kit bag is in the same carton as its cycle, so kits are recorded
        # but are never the lot's quantity, whichever group they are in.
        countable_axes = process_service.set_kits_apart(axes)
        if any(
            a["kitsOnly"] and a["key"].lower() == submitted_primary_axis_key.lower()
            for a in axes
        ):
            raise ValueError(
                "Kit bags and small kits go in the same carton as the cycle, so they "
                "can't be this lot's quantity. Pick the frame colours as Primary, then save."
            )
        kits = [
            c
            for c in color_breakdown
            if process_service.is_kit_name(c["color"])
            and any(
                not process_service.is_kit_name(name)
                for a in axes
                for name in a["colors"]
            )
        ]
        for c in kits:
            c["countsTowardTotal"] = False
            c.pop("splits", None)

        # The real axis the operator picked on THIS lot, when the pick names one.
        if submitted_primary_axis_key:
            picked_axis = next(
                (
                    a
                    for a in countable_axes
                    if a["key"].lower() == submitted_primary_axis_key.lower()
                ),
                None,
            )
        elif submitted_primary_color_axis:
            picked_axis = next(
                (
                    a
                    for a in countable_axes
                    if a["label"].lower() == submitted_primary_color_axis.lower()
                ),
                None,
            )
        else:
            picked_axis = None

        # A pick that names NO real axis is the form's own-output group. A
        # sequence-1 process (Painted Frame consuming Mudguard ribs) resolves
        # only the rib it consumes as an axis, so the form offers the colours
        # the lot PRODUCES as a group of its own, keyed "own:<output item>"
        # (production.js#_outputItemColorAxis). Falling back to the first real
        # axis here, as an unresolved pick used to, made that axis primary by
        # identity -- and counted its rows ON TOP of the own-output rows the
        # operator's flags already counted: 20 frames saved as a lot of 40,
        # and the contractor paid for 40. No real axis is primary for such a
        # lot, so the rows the operator marked as counting ARE the lot,
        # exactly as the form totalled it.
        picked_unmodelled_group = (
            bool(axes)
            and picked_axis is None
            and bool(submitted_primary_axis_key or submitted_primary_color_axis)
        )

        # 2+ axes with NEITHER a per-lot pick NOR a process-level default is
        # the one case with nothing a human has ever actually decided --
        # save_process now requires a Primary Axis choice going forward (see
        # its own 2+ axes check), but a process saved before that existed can
        # still reach here with a blank stored value. Silently defaulting to
        # the first axis in recipe order is exactly the "nobody decided,
        # a reorder could flip it later" behavior this is meant to end, so
        # this is the one gap left for the operator to close right here on
        # the Production Lot form -- after which the write-back below
        # persists their pick as the process's default, so this only ever
        # blocks a given process's first lot post-migration.
        if (
            picked_axis is None
            and not picked_unmodelled_group
            and not requested_primary_color_axis
            and len(countable_axes) >= 2
        ):
            raise ValueError(
                'This process has more than one independent Color Axis. Pick which group is "Primary" on this '
                "lot (or set a default Primary Axis for this process in the Process editor) before saving."
            )

        if picked_unmodelled_group:
            primary_axis = None
        else:
            primary_axis = (
                picked_axis
                or (
                    next(
                        (
                            a
                            for a in countable_axes
                            if a["label"].lower()
                            == requested_primary_color_axis.lower()
                        ),
                        None,
                    )
                    if requested_primary_color_axis
                    else None
                )
                or (countable_axes[0] if countable_axes else None)
            )
        primary_color_axis = primary_axis["label"] if primary_axis else ""

        primary_axis_colors_lower = None
        primary_axis_key_lower = None
        real_axis_keys_lower = None
        if primary_axis:
            primary_axis_colors_lower = {c.lower() for c in primary_axis["colors"]}
            primary_axis_key_lower = primary_axis["key"].lower()
            real_axis_keys_lower = {a["key"].lower() for a in axes}

        if primary_axis_colors_lower is not None:
            # A submitted axisKey is only an AXIS identity when it's
            # actually one of this process's axis keys -- the same field
            # also carries a legacy pool-signature group id, the "Other
            # Colors" bucket, or a custom sub-group id. Comparing one of
            # those straight to the primary axis key would read every such
            # row as "not primary", zeroing the lot's quantity and then
            # failing the guard below outright. Those rows fall back to the
            # flag the client already computed for them instead -- the same
            # rule the no-primary-axis branch applies to every row.
            def _is_primary_axis_row(c):
                if c in kits:
                    return False
                axis_key_lower = c["axisKey"].lower() if c["axisKey"] else ""
                if axis_key_lower and axis_key_lower in real_axis_keys_lower:
                    return axis_key_lower == primary_axis_key_lower
                if axis_key_lower or c["isCustom"]:
                    return c["countsTowardTotal"] is not False
                return c["color"].lower() in primary_axis_colors_lower

            qty = sum(c["qty"] for c in color_breakdown if _is_primary_axis_row(c))

            # The total itself may legitimately be zero or negative (a
            # correction/reversal lot, or an explicit zero-output record).
            # What's still rejected is a Primary-Axis-configured process
            # where NO checked row actually belongs to the primary group at
            # all (e.g. only a non-primary "Mudguard Color" row was checked)
            # -- that's an operator forgetting to address the primary axis,
            # not a deliberate zero.
            if not any(_is_primary_axis_row(c) for c in color_breakdown):
                raise ValueError(
                    f'At least one "{primary_color_axis}" color is required for this lot.'
                )

            # The flag the form sent did not decide the quantity above, so
            # saved as sent the two can disagree: a lot of 20 whose colours
            # add up to 40, and a Receive form that allows the 40. Only the
            # quantity-bearing axis carries an allocation, as above.
            for c in color_breakdown:
                c["countsTowardTotal"] = _is_primary_axis_row(c)
                if not c["countsTowardTotal"]:
                    c.pop("splits", None)
        else:
            # The own-output group gets the same guard the primary-axis branch
            # above applies: a pick with nothing checked under it is an
            # operator who has not addressed the group they chose, not a
            # deliberate zero.
            if picked_unmodelled_group and not any(
                c["countsTowardTotal"] for c in color_breakdown
            ):
                raise ValueError(
                    f'At least one "{submitted_primary_color_axis or submitted_primary_axis_key}" '
                    "color is required for this lot."
                )
            qty = sum(c["qty"] for c in color_breakdown if c["countsTowardTotal"])

        # Write the resolved axis back onto the process when it isn't what's
        # stored, in the two cases where that's this lot's to decide: the
        # operator explicitly picked/changed it on this form and it resolved
        # to a real axis (adopt it as the process's default going forward),
        # or the process's own cell is still blank (fill it with the
        # default just used, so the column stops being blank without
        # waiting for a Process-editor save -- see
        # refresh_process_primary_color_axes for the same fill in bulk). A
        # stored label that no longer resolves is deliberately NOT
        # overwritten here: this lot falls back to the default for its own
        # quantity, but a stale client payload shouldn't silently rewrite a
        # configured choice. An own-output pick writes nothing back either:
        # it is not an axis the process has, and filling a blank cell with the
        # first real axis would record a choice nobody made.
        submitted_resolved = picked_axis is not None
        if (
            primary_axis
            and primary_color_axis.lower() != stored_primary_color_axis.lower()
            and (submitted_resolved or not stored_primary_color_axis)
        ):
            process_service._set_process_primary_color_axis(
                cur, process_id, primary_color_axis
            )
    else:
        # Zero and negative quantities are both allowed -- a lot can be
        # logged as a correction/reversal (e.g. a prior over-count) without
        # editing history, mirroring adjust_stock_manually/
        # adjust_warehouse_pool_manually.
        qty = _validate_number(form_data.get("qty"), -10000000, 10000000)

    raw_components = _coerce_json_list(
        form_data.get("componentsConsumed"), "Invalid components consumed data format."
    )

    clean_components = []
    for c in raw_components:
        c = c or {}
        item_name = str(c.get("itemName") or "").strip()
        # Zero and negative consumption are both allowed -- e.g. a
        # correction/reversal lot that credits stock/pool back, mirroring
        # the output qty's own zero/negative handling above.
        qty_c = _validate_number(c.get("qty"), -10000000, 10000000)
        if item_name:
            clean_components.append(
                {
                    "itemName": item_name,
                    "size": str(c.get("size") or "").strip(),
                    "narration": str(c.get("narration") or "").strip(),
                    "color": str(c.get("color") or "").strip(),
                    "sourceType": "POOL"
                    if str(c.get("sourceType") or "").strip().upper() == "POOL"
                    else "ITEM",
                    "qty": qty_c,
                    "colorGroup": str(c.get("colorGroup") or "").strip()
                    or _COLOR_GROUP_COMMON,
                    # Which pool bucket a POOL row draws from, when that is
                    # NOT the lot colour above -- see _pool_bucket_color.
                    # Blank for every ITEM row and for any POOL row taking
                    # its bucket from the lot colour, which is the norm.
                    "poolColor": str(c.get("poolColor") or "").strip(),
                    "unit": str(c.get("unit") or "").strip(),
                }
            )
    clean_components = _with_master_narration(cur, clean_components)
    _check_item_sizes(cur, clean_components)

    dropped_colour_warning = None
    if color_breakdown:
        breakdown_colors_lower = set()
        for c in color_breakdown:
            breakdown_colors_lower.add(c["color"].lower())
            for token in c["color"].split(_COLOR_COMBO_DELIMITER):
                breakdown_colors_lower.add(token.strip().lower())
        # process_service._is_common_color_group, not a bare == _COLOR_GROUP_
        # COMMON compare: a COMMON component's colorGroup is only guaranteed
        # to be that exact spelling when this save's own blank-defaulting
        # (above) set it -- a component whose colorGroup was submitted
        # non-blank as "Common"/"common" (typed that way on the recipe) is
        # just as much the sentinel, and a case-sensitive compare would drop
        # it out of clean_components entirely (a real consumption silently
        # never written, understating Warehouse Pool Pass 2's debit for it).
        # Ports GAS e37529e's isCommonColorGroup fix.
        # The exact/token compare above splits only on COLOR_COMBO_DELIMITER,
        # so it sees a composite lot colour's axis values ("Black" in
        # "Pink-White / Black") but NOT a hyphen segment of a single one:
        # a recipe row scoped to sub-group "Pink" against a lot logged as
        # "Pink-White" matched nothing and the component was dropped right
        # here -- a real consumption silently never written, and Warehouse
        # Pool Pass 2 never debited for it. When it was the lot's ONLY
        # component the save failed outright with "At least one component
        # consumed is required for this lot", which names the wrong cause.
        #
        # _color_names_match is the same hyphen/slash-segment heuristic Pass
        # 1 folds mirror axes with and Pass 2 resolves a recipe token to a
        # live bucket with, so all three now agree on when two colour names
        # describe the same thing. It stays a match against THIS lot's own
        # colours, so a component scoped to a colour the lot did not produce
        # ("Blue" on a Pink-White lot) is still dropped exactly as before.
        #
        # Dropping is still the right call -- writing a consumption scoped
        # to a colour this lot never produced would debit a bucket the lot
        # has no claim on -- but doing it SILENTLY was not. The operator saw
        # a successful save and simply never got the material recorded, and
        # nobody found out until the pool drifted. It is reported now, in
        # the response message, the same informational-not-blocking way this
        # module already reports a pool draw that will go negative. Blocking
        # instead would fail saves that succeed today, on a path an operator
        # cannot always fix from where they are standing.
        kept_components = []
        dropped_for_colour = []
        for c in clean_components:
            if (
                process_service._is_common_color_group(c["colorGroup"])
                or c["colorGroup"].lower() in breakdown_colors_lower
                or any(
                    warehouse_service._color_names_match(
                        breakdown_color, c["colorGroup"]
                    )
                    for breakdown_color in breakdown_colors_lower
                )
            ):
                kept_components.append(c)
            else:
                dropped_for_colour.append(c)
        clean_components = kept_components
        dropped_colour_warning = _dropped_component_warning(dropped_for_colour)

    # Read only when two lines for one consumption disagree on unit.
    unit_maps: dict = {}

    def _in_base_unit(component) -> tuple:
        if not unit_maps:
            unit_maps["items"] = items_service.get_item_unit_info_map(cur)
            unit_maps["units"] = units_service.get_units_map(cur)
        # A POOL row's quantity as warehouse_service.pool_component_qty
        # converts it.
        info = (
            items_service.pool_unit_info(
                unit_maps["items"], unit_maps["units"], component["itemName"]
            )
            if component["sourceType"] == "POOL"
            else items_service.lookup_item_unit_info(
                unit_maps["items"], component["itemName"], component["size"]
            )
        )
        unit = str(component.get("unit") or "").strip() or info["baseUnit"]
        return (
            units_service.convert_qty_to_base_unit(
                component["qty"], unit, info, unit_maps["units"]
            ),
            info["baseUnit"],
        )

    clean_components = _consolidate_duplicate_components(
        clean_components, _in_base_unit
    )

    if not clean_components:
        raise ValueError("At least one component consumed is required for this lot.")

    is_final_stage = bool(process.get("isFinalStage"))
    product_id = str(form_data.get("productId") or "").strip() if is_final_stage else ""
    product_name = (
        str(form_data.get("productName") or "").strip() if is_final_stage else ""
    )

    production_date = date_utils.to_safe_date(form_data.get("date")) or date.today()
    assigned_by = str(form_data.get("assignedBy") or "").strip()

    # Same whitelist update_production_status has always enforced -- this
    # path accepted ANY string, and everything downstream that decides
    # whether a lot's material movements happen at all keys off
    # `lower(status) = 'completed'` (warehouse_service's Pass 1 pool credit
    # and Pass 2 pool debit, stock_service's consumption term). A status
    # that isn't one of the four options is therefore not a cosmetic label
    # error: the lot is written, shows a status nobody can select from the
    # UI, and silently never credits the Warehouse Pool nor debits Stock.
    # Rejecting it here means the two write paths for the same column can
    # no longer disagree about what a valid status is.
    status = str(form_data.get("status") or "Pending").strip() or "Pending"
    if status not in _PRODUCTION_STATUS_OPTIONS:
        raise ValueError(f'Invalid status "{status}".')

    remarks = str(form_data.get("remarks") or "").strip()

    row_idx = form_data.get("rowIdx")
    is_edit = bool(row_idx)

    existing = None
    inspection_note = ""
    if is_edit:
        target_id = _coerce_row_id(
            row_idx, "Invalid production record selected for edit."
        )
        cur.execute(
            # FOR UPDATE: a receipt saved against this lot mid-edit must wait,
            # or the edit could take a colour below what just came back.
            "SELECT id, process_id, lot_number, status, components_consumed, custom_components, "
            "qty, color_breakdown, assigned_to, contractor_rate, extra_charge_type, "
            "extra_charge_amount FROM erp.production WHERE id = %s AND deleted_at IS NULL "
            "FOR UPDATE",
            (target_id,),
        )
        existing = cur.fetchone()
        if existing is None:
            raise ValueError("Invalid production record selected for edit.")
        if _only_its_inspection_began(cur, target_id, form_data):
            inspection_note = "Its inspection began while you had it open."
            # "Pending" is what the form was opened with, not a choice made
            # on it. Any other status is one, and stands.
            if status == "Pending":
                status = existing["status"]
                inspection_note = (
                    f"Its inspection began while you had it open, so it is {status}."
                )
        else:
            edit_guard.refuse_if_changed(
                cur,
                "erp.production",
                target_id,
                form_data,
                lambda: [_fetch_production_record(cur, target_id)],
                f"Lot #{existing['lot_number']}",
            )

        current_process_id = str(existing["process_id"] or "").strip()
        if current_process_id and current_process_id.lower() != process_id.lower():
            raise ValueError(
                "Process cannot be changed on an existing lot. Delete and recreate it under the new process instead."
            )

        lot_number = str(existing["lot_number"] or "").strip() or _generate_lot_number(
            cur, process["lotPrefix"]
        )
    else:
        lot_number = _generate_lot_number(cur, process["lotPrefix"])

    pool_needed = _build_pool_needed_map(_in_pool_units(cur, clean_components))

    # A lot received in part (migration 055) can still be edited, just not
    # below what already came back.
    lot_received: dict = {}
    if is_edit and existing is not None:
        lot_receipt_rows = lot_receipts.load_receipts(cur, [existing["id"]]).get(
            existing["id"]
        )
        lot_received = lot_receipts.received_amounts(lot_receipt_rows)
        _check_lot_keeps_its_receipts(color_breakdown, qty, lot_receipt_rows)
        # save_production_receipt refuses a receipt dated before its lot; this
        # is the same rule from the other side.
        first_received = min((r["date"] for r in lot_receipt_rows or []), default=None)
        if first_received and production_date > first_received:
            raise ValueError(
                f"Lot #{existing['lot_number']} can't be dated after its first receipt "
                f"({date_utils.to_display_string(first_received)})."
            )

    original_pool_consumed: dict = {}
    if is_edit and existing is not None:
        pool_unit_maps: dict = {}
        previous_status = str(existing["status"] or "").strip().lower()
        # What this lot has already drawn from the pool: all of it once
        # Completed, its receipts' share before that.
        previous_shape = (
            None
            if previous_status == "completed"
            else lot_receipts.LotShape(existing["color_breakdown"], existing["qty"])
        )
        if previous_status == "completed" or lot_received:
            for c in existing["components_consumed"] or []:
                c = c or {}
                if str(c.get("sourceType") or "").strip().upper() != "POOL":
                    continue
                item_name_lower = str(c.get("itemName") or "").strip().lower()
                # Same bucket resolution _build_pool_needed_map uses, or
                # the headroom this lot is credited back would be keyed to
                # a different bucket than the one it is about to re-claim.
                color_group = _pool_bucket_color(c)
                key = _poolneed_key(item_name_lower, color_group)
                drawn = float(c.get("qty") or 0)
                if previous_shape is not None:
                    drawn = previous_shape.component_qty(c, drawn, lot_received)
                drawn = warehouse_service.pool_component_qty(
                    cur, c, drawn, pool_unit_maps
                )
                original_pool_consumed[key] = original_pool_consumed.get(key, 0) + drawn

    # Only run the pool-availability check when this save will leave the
    # lot Completed -- a Pending save never touches the pool, so checking
    # availability against it here would produce a misleading "pool will
    # go negative" warning on a lot that isn't finished yet.
    pool_short = (
        _validate_pool_availability(cur, pool_needed, original_pool_consumed)
        if status.lower() == "completed"
        else []
    )

    # Size is never a form input -- derived server-side from this lot's
    # Process outputItemName, mirroring the client's own Size cascade
    # dropdown (App.Utils.getSizeFromOutputItemName), so Layer 1's rate key
    # falls out of the single Process the operator already picked.
    size = contractors_service._get_size_from_output_item_name(
        process["outputItemName"]
    )

    # A saved lot keeps the rate it was saved with, so a remarks or quantity
    # edit recalculates its payable at that rate and never at whatever the
    # rate card says that day. Reading the card on every save took a payable
    # from Rs 100 to 150 on a remarks edit after a card change, and to Rs 0
    # after a card entry was removed. Its process can't change (see above), so
    # only a different contractor takes the card's rate -- and so does a lot
    # holding no rate, or it could never be repaired.
    same_contractor = (
        is_edit
        and str(existing["assigned_to"] or "").strip().lower() == assigned_to.lower()
    )
    contractor_rate = (
        float(existing["contractor_rate"] or 0) if same_contractor else 0.0
    ) or contractors_service._get_contractor_rate(
        cur, assigned_to, process["processType"], size
    )

    extra_charge_type = str(form_data.get("extraChargeType") or "").strip()
    same_extra_charge = (
        same_contractor
        and str(existing["extra_charge_type"] or "").strip().lower()
        == extra_charge_type.lower()
    )
    extra_charge_amount = (
        float(existing["extra_charge_amount"] or 0) if same_extra_charge else 0.0
    ) or (
        contractors_service._get_extra_charge(cur, assigned_to, extra_charge_type)
        if extra_charge_type
        else 0.0
    )

    contractor_payable = (contractor_rate + extra_charge_amount) * qty

    components_json = json.dumps(clean_components)
    color_breakdown_json = json.dumps(color_breakdown) if color_breakdown else None
    resolved_process_master_id = _find_process_master_id(cur, process_id)
    resolved_bom_product_id = (
        _find_bom_product_id(cur, product_id) if product_id else None
    )
    resolved_contractor_id = _find_contractor_id_by_name(cur, assigned_to)
    user_id = get_current_user_id()
    # A lot logged or finished offline says when that was: the shelf and the
    # pool may have been counted since.
    queued_at = entry_time.made_at(cur, form_data.get("enteredAt"))

    sheet_reset = False
    if is_edit:
        cur.execute(
            f"""
            UPDATE erp.production SET
                production_date = %s, product_id = %s, product_name = %s, bom_product_id = %s,
                qty = %s, assigned_by = %s, assigned_to = %s, contractor_id = %s, status = %s,
                completed_at = {_completed_at_sql("COALESCE(%s, NOW())")}, remarks = %s,
                process_id = %s, process_master_id = %s, lot_number = %s,
                contractor_rate = %s, contractor_payable = %s, extra_charge_type = %s, extra_charge_amount = %s,
                output_item_name = %s,
                components_consumed = %s, color = %s, color_breakdown = %s, updated_by = %s
            WHERE id = %s
            """,
            (
                production_date,
                product_id,
                product_name,
                resolved_bom_product_id,
                qty,
                assigned_by,
                assigned_to,
                resolved_contractor_id,
                status,
                status.lower() == "completed",
                queued_at,
                remarks,
                process_id,
                resolved_process_master_id,
                lot_number,
                contractor_rate,
                contractor_payable,
                extra_charge_type or None,
                extra_charge_amount,
                output_item_name,
                components_json,
                color,
                color_breakdown_json,
                user_id,
                existing["id"],
            ),
        )
        new_row_idx = existing["id"]

        # A saved Production Sheet customization is a copy of the lot's
        # components taken when it was saved, and the sheet shows that copy
        # in place of the lot -- so a component added to the lot afterwards
        # never reached its sheet (LOT-FTD033-0008). The lot is the source
        # of truth: when this edit changes what it consumes, the copy goes
        # and the sheet shows the lot again, exactly as "Reset to Recorded
        # Components" would. The sheet's remarks are kept, and an edit that
        # leaves the components alone (status, remarks, contractor) keeps
        # the copy too.
        sheet_reset = bool(existing["custom_components"]) and (
            _sheet_signature(existing["components_consumed"])
            != _sheet_signature(clean_components)
        )
        if sheet_reset:
            cur.execute(
                "UPDATE erp.production SET custom_components = NULL WHERE id = %s",
                (existing["id"],),
            )
    else:
        cur.execute(
            """
            INSERT INTO erp.production
                (production_date, product_id, product_name, bom_product_id, qty, assigned_by, assigned_to,
                 contractor_id, status, completed_at, remarks, process_id, process_master_id, lot_number,
                 contractor_rate, contractor_payable, extra_charge_type, extra_charge_amount,
                 output_item_name, components_consumed, color,
                 color_breakdown, updated_by, created_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s,
                    CASE WHEN %s THEN COALESCE(%s, NOW()) END,
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                    COALESCE(%s, NOW()))
            RETURNING id
            """,
            (
                production_date,
                product_id,
                product_name,
                resolved_bom_product_id,
                qty,
                assigned_by,
                assigned_to,
                resolved_contractor_id,
                status,
                status.lower() == "completed",
                queued_at,
                remarks,
                process_id,
                resolved_process_master_id,
                lot_number,
                contractor_rate,
                contractor_payable,
                extra_charge_type or None,
                extra_charge_amount,
                output_item_name,
                components_json,
                color,
                color_breakdown_json,
                user_id,
                queued_at,
            ),
        )
        new_row_idx = cur.fetchone()["id"]

    # Optional, and information only: nothing below reads it.
    lot_refs_note = lot_reference_service.replace_lot_refs(
        cur, new_row_idx, form_data.get("lotRefs")
    )

    pool_warning = _rebuild_pool(cur, lot_number, pool_short)

    message = f"Lot #{lot_number} updated." if is_edit else f"Lot #{lot_number} saved."
    if inspection_note:
        message = f"{message} {inspection_note}"
    if sheet_reset:
        message = f"{message} Its Production Sheet now shows these changes, replacing the sheet's earlier edits."
    if dropped_colour_warning:
        message = f"{message} {dropped_colour_warning}"
    if lot_refs_note:
        message = f"{message} {lot_refs_note}"
    if pool_warning:
        message = f"{message} {pool_warning}"

    # Read this lot's own just-written row back so the client can patch it
    # into an already-loaded list in place instead of a full reload.
    fresh_row = _fetch_production_record(cur, new_row_idx)

    return build_response(True, {"lotNumber": lot_number, "row": fresh_row}, message)


@rpc_method("deleteProduction", mutation=True)
@database.transactional
def delete_production(conn, cur, row_idx, expected_product_id=None, expected_qty=None):
    target_id = _coerce_row_id(
        row_idx, "Invalid production record selected for deletion."
    )

    cur.execute(
        "SELECT product_id, qty, lot_number FROM erp.production WHERE id = %s AND deleted_at IS NULL",
        (target_id,),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError("Invalid production record selected for deletion.")

    product_id = str(row["product_id"] or "").strip()
    qty = float(row["qty"] or 0)

    if not _matches_expected(product_id, qty, expected_product_id, expected_qty):
        raise ValueError(
            "Data mismatch: The record has been modified or shifted. Please refresh."
        )

    pool_before = warehouse_service.pool_balances(cur)
    cur.execute(
        "UPDATE erp.production SET deleted_at = NOW(), updated_by = %s WHERE id = %s",
        (get_current_user_id(), target_id),
    )

    warehouse_service._recalculate_warehouse_pool(cur)
    pool_credit_warning = warehouse_service.credit_removal_warning(cur, pool_before)

    message = f"Lot #{row['lot_number']} deleted."
    if pool_credit_warning:
        message = f"{message} {pool_credit_warning}"
    return build_response(True, None, message)


@rpc_method("deleteProductionBulk", mutation=True)
@database.transactional
def delete_production_bulk(conn, cur, row_idxs, expected_rows=None):
    target_ids = []
    for r in row_idxs or []:
        try:
            target_ids.append(int(r))
        except (TypeError, ValueError):
            continue

    if not target_ids:
        return build_response(True, None, "No production records selected.")

    expected_by_id = {}
    for e in expected_rows or []:
        e = e or {}
        if e.get("rowIdx") is not None:
            try:
                expected_by_id[int(e["rowIdx"])] = e
            except (TypeError, ValueError):
                continue

    cur.execute(
        "SELECT id, product_id, qty FROM erp.production WHERE deleted_at IS NULL AND id = ANY(%s)",
        (target_ids,),
    )
    rows_by_id = {row["id"]: row for row in cur.fetchall()}

    deletable_ids = []
    skipped_mismatch = 0
    for target_id in target_ids:
        row = rows_by_id.get(target_id)
        if row is None:
            continue
        product_id = str(row["product_id"] or "").strip()
        qty = float(row["qty"] or 0)

        expected = expected_by_id.get(target_id) or {}
        if not _matches_expected(
            product_id,
            qty,
            expected.get("expectedProductId"),
            expected.get("expectedQty"),
        ):
            skipped_mismatch += 1
            continue

        deletable_ids.append(target_id)

    if not deletable_ids:
        return build_response(
            False,
            None,
            "Data mismatch: the selected record(s) have been modified or shifted. Please refresh.",
        )

    pool_before = warehouse_service.pool_balances(cur)
    user_id = get_current_user_id()
    cur.execute(
        "UPDATE erp.production SET deleted_at = NOW(), updated_by = %s WHERE id = ANY(%s)",
        (user_id, deletable_ids),
    )
    rows_deleted = cur.rowcount

    warehouse_service._recalculate_warehouse_pool(cur)
    pool_credit_warning = warehouse_service.credit_removal_warning(cur, pool_before)

    if skipped_mismatch > 0:
        message = (
            f"Deleted {rows_deleted} production record(s). Skipped {skipped_mismatch} that were modified or "
            "shifted -- please refresh and retry those."
        )
    else:
        message = f"Deleted {rows_deleted} production record(s)."
    if pool_credit_warning:
        message = f"{message} {pool_credit_warning}"

    return build_response(True, None, message)


@rpc_method("updateProductionStatus", mutation=True)
@database.transactional
def update_production_status(conn, cur, row_idx, expected_qty, new_status):
    target_id = _coerce_row_id(row_idx, "Invalid production record selected.")

    status = str(new_status or "").strip()
    if status not in _PRODUCTION_STATUS_OPTIONS:
        raise ValueError(f'Invalid status "{status}".')

    cur.execute(
        "SELECT qty, status, components_consumed, lot_number, color_breakdown "
        "FROM erp.production WHERE id = %s AND deleted_at IS NULL FOR UPDATE",
        (target_id,),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError("Invalid production record selected.")

    qty = float(row["qty"] or 0)
    if expected_qty is not None and abs(qty - float(expected_qty)) > 0.0001:
        raise ValueError(
            "Data mismatch: The record has been modified or shifted. Please refresh."
        )

    # A lot received in part (migration 055): its receipts have already
    # moved their share, so completing it moves only the balance, and the
    # message says what happens to that balance.
    receipts = lot_receipts.load_receipts(cur, [target_id]).get(target_id)
    shape = lot_receipts.LotShape(row["color_breakdown"], row["qty"])
    received = lot_receipts.received_amounts(receipts)
    balance = shape.balance(received)

    previous_status = str(row["status"] or "").strip().lower()
    pool_short: list = []
    if status.lower() == "completed" and previous_status != "completed":
        components = row["components_consumed"] or []
        if receipts:
            components = [
                {**c, "qty": shape.component_qty(c, (c or {}).get("qty"), balance)}
                for c in components
                if isinstance(c, dict)
            ]
        pool_short = _validate_pool_availability(
            cur, _build_pool_needed_map(_in_pool_units(cur, components))
        )

    cur.execute(
        f"UPDATE erp.production SET status = %s, completed_at = {_completed_at_sql()}, "
        "updated_by = %s WHERE id = %s",
        (status, status.lower() == "completed", get_current_user_id(), target_id),
    )

    pool_warning = _rebuild_pool(cur, row["lot_number"], pool_short)

    message = f'Lot #{row["lot_number"]} status updated to "{status}".'
    balance_qty = sum(balance.values())
    if receipts and balance_qty > 0 and previous_status != status.lower():
        balance_text = lot_receipts.fmt_qty(balance_qty)
        if status == "Completed":
            message = (
                f"{message} The {balance_text} not received yet are counted as "
                "received now."
            )
        elif status == "Cancelled":
            message = (
                f"{message} The {lot_receipts.fmt_qty(sum(r['qty'] for r in receipts))} "
                f"received stay received; the {balance_text} not received are dropped."
            )
    if pool_warning:
        message = f"{message} {pool_warning}"
    return build_response(
        True,
        {"status": status, "row": _fetch_production_record(cur, target_id)},
        message,
    )


@rpc_method("getProductionReceipts")
def get_production_receipts(row_idx):
    """One lot's receivable lines -- each colour with its quantity, what has
    come back and what is still to come -- and its receipts, newest first."""
    target_id = _coerce_row_id(row_idx, "Invalid production record selected.")
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute(
            f"SELECT {_PRODUCTION_SELECT_COLS} FROM erp.production "
            "WHERE id = %s AND deleted_at IS NULL",
            (target_id,),
        )
        row = cur.fetchone()
        if row is None:
            raise ValueError("Invalid production record selected.")
        receipts = lot_receipts.load_receipts(cur, [target_id]).get(target_id) or []
    return build_response(True, _receipt_view(row, receipts))


def _receipt_view(row, receipts) -> dict:
    shape = lot_receipts.LotShape(row["color_breakdown"], row["qty"])
    received = lot_receipts.received_amounts(receipts)
    is_open = lot_receipts.is_open(row["status"])
    lines = [
        {
            "color": line["color"],
            "size": line["size"],
            "qty": line["qty"],
            "received": received.get(line["key"], 0.0),
            "balance": max(line["qty"] - received.get(line["key"], 0.0), 0.0)
            if is_open
            else 0.0,
        }
        for line in shape.lines
    ]
    return {
        "lot": _row_to_production_record(row, receipts),
        "lines": lines,
        "canReceive": is_open and any(line["balance"] > 0 for line in lines),
        "receipts": [
            {
                "id": r["id"],
                "date": date_utils.to_display_string(r["date"]) or "",
                "dateRaw": date_utils.to_iso_string(r["date"]) or "",
                "qty": r["qty"],
                "remarks": r["remarks"],
                "byName": r["byName"],
                "lines": r["lines"],
            }
            for r in reversed(receipts)
        ],
    }


@rpc_method("saveProductionReceipt", mutation=True)
@database.transactional
def save_production_receipt(conn, cur, form_data):
    """Receives processed items against a lot, colour by colour.

    form_data: {rowIdx, date, remarks, lines: [{color, size, qty}]}. A line
    names one of the lot's counting colours (blank for a lot without
    colours); a blank or zero quantity is skipped.

    The goods go into the Warehouse Pool at the moment they are received and
    use up their share of the lot's materials -- see lot_receipts. A lot
    that has now received everything becomes Completed; a Pending one
    becomes In Progress on its first receipt."""
    form_data = form_data or {}
    target_id = _coerce_row_id(
        form_data.get("rowIdx"), "Invalid production record selected."
    )

    # FOR UPDATE: two people receiving the same lot at once must not both
    # pass the balance check below.
    cur.execute(
        f"SELECT {_PRODUCTION_SELECT_COLS} FROM erp.production "
        "WHERE id = %s AND deleted_at IS NULL FOR UPDATE",
        (target_id,),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError("Invalid production record selected.")

    lot_number = row["lot_number"]
    status = str(row["status"] or "").strip()
    if lot_receipts.is_completed(status):
        raise ValueError(
            f"Lot #{lot_number} is Completed, so all of it already counts as received."
        )
    if not lot_receipts.is_open(status):
        raise ValueError(
            f"Lot #{lot_number} is {status}. Set it back to In Progress to receive against it."
        )

    shape = lot_receipts.LotShape(row["color_breakdown"], row["qty"])
    if shape.total <= 0:
        raise ValueError(f"Lot #{lot_number} has no quantity to receive.")
    receipts = lot_receipts.load_receipts(cur, [target_id]).get(target_id) or []
    balance = shape.balance(lot_receipts.received_amounts(receipts))
    line_by_key = {line["key"]: line for line in shape.lines}

    wanted: dict = {}
    for raw in _coerce_json_list(
        form_data.get("lines"), "Invalid receipt data format."
    ):
        raw = raw or {}
        qty = _validate_number(raw.get("qty"), 0, 10000000)
        if not qty:
            # _validate_number reads anything it can't use as 0, and a
            # negative or mistyped line is not one with nothing on it:
            # dropped here, the receipt would save short with no word.
            if _is_blank_or_zero(raw.get("qty")):
                continue
            raise ValueError(
                f'"{raw.get("qty")}" is not a quantity for '
                f"{_receipt_line_label(raw.get('color'), raw.get('size'))}."
            )
        key = lot_receipts.line_key(raw.get("color"), raw.get("size"))
        if key not in line_by_key:
            raise ValueError(
                f'"{_receipt_line_label(raw.get("color"), raw.get("size"))}" is not one '
                f"of Lot #{lot_number}'s colours. Refresh and try again."
            )
        wanted[key] = wanted.get(key, 0.0) + qty
    if not wanted:
        raise ValueError("Enter how many came back.")

    for key, qty in wanted.items():
        if qty > balance[key] + 1e-9:
            line = line_by_key[key]
            what = (
                f"of {_receipt_line_label(line['color'], line['size'])} "
                if line["color"]
                else ""
            )
            raise ValueError(
                f"Only {lot_receipts.fmt_qty(balance[key])} {what}"
                f"{'is' if balance[key] == 1 else 'are'} still to come on Lot #{lot_number}."
            )

    receipt_date = date_utils.to_safe_date(form_data.get("date"))
    if receipt_date is None:
        if not _is_blank_or_zero(form_data.get("date")):
            raise ValueError("Enter a valid receipt date.")
        receipt_date = date.today()
    if row["production_date"] and receipt_date < row["production_date"]:
        raise ValueError(
            "A receipt can't be dated before its lot "
            f"({date_utils.to_display_string(row['production_date'])})."
        )
    if receipt_date > date.today():
        raise ValueError("A receipt can't be dated in the future.")
    remarks = str(form_data.get("remarks") or "").strip()[:500]
    total = sum(wanted.values())

    # The pool components this receipt uses up, checked the way completing
    # a lot is: a draw that will go negative warns and still saves.
    pool_short = _validate_pool_availability(
        cur,
        _build_pool_needed_map(
            _in_pool_units(
                cur,
                [
                    {**c, "qty": shape.component_qty(c, c.get("qty"), wanted)}
                    for c in row["components_consumed"] or []
                    if isinstance(c, dict)
                ],
            )
        ),
    )

    user_id = get_current_user_id()
    cur.execute(
        """
        INSERT INTO erp.production_receipts
            (production_id, receipt_date, qty, remarks, created_by, created_by_name)
        VALUES (%s, %s, %s, %s, %s, %s)
        RETURNING id
        """,
        (
            target_id,
            receipt_date,
            total,
            remarks,
            user_id,
            (get_current_user_name() or "")[:150] or None,
        ),
    )
    receipt_id = cur.fetchone()["id"]
    for line in shape.lines:
        if wanted.get(line["key"]):
            cur.execute(
                "INSERT INTO erp.production_receipt_lines (receipt_id, color, size, qty) "
                "VALUES (%s, %s, %s, %s)",
                (receipt_id, line["color"], line["size"], wanted[line["key"]]),
            )

    still_to_come = sum(
        max(balance[key] - wanted.get(key, 0.0), 0.0) for key in balance
    )
    new_status = None
    if still_to_come <= 1e-9:
        new_status = "Completed"
    elif status.lower() in ("pending", ""):
        new_status = "In Progress"
    if new_status:
        cur.execute(
            f"UPDATE erp.production SET status = %s, completed_at = {_completed_at_sql()}, "
            "updated_by = %s WHERE id = %s",
            (new_status, new_status == "Completed", user_id, target_id),
        )

    pool_warning = _rebuild_pool(cur, lot_number, pool_short)

    message = f"Received {lot_receipts.fmt_qty(total)} against Lot #{lot_number}."
    if new_status == "Completed":
        message = f"{message} Everything has come back, so the lot is now Completed."
    else:
        message = f"{message} {lot_receipts.fmt_qty(still_to_come)} still to come."
    if pool_warning:
        message = f"{message} {pool_warning}"

    return build_response(
        True,
        {"receiptId": receipt_id, "row": _fetch_production_record(cur, target_id)},
        message,
    )


@rpc_method("deleteProductionReceipt", mutation=True)
@database.transactional
def delete_production_receipt(conn, cur, receipt_id):
    """Deletes a receipt entered by mistake: its goods come back out of the
    Warehouse Pool and its share of the materials goes back into stock.
    Only while the lot is open -- on a Completed lot the whole lot counts as
    received either way, so deleting a receipt there would change nothing
    the user could see except when the goods were counted."""
    target_id = _coerce_row_id(receipt_id, "Invalid receipt selected.")
    cur.execute(
        """
        SELECT r.id, r.qty, r.receipt_date, p.id AS lot_id, p.lot_number, p.status
          FROM erp.production_receipts r
          JOIN erp.production p ON p.id = r.production_id
         WHERE r.id = %s AND r.deleted_at IS NULL AND p.deleted_at IS NULL
         FOR UPDATE OF r, p
        """,
        (target_id,),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError(
            "That receipt was not found. It may already have been deleted."
        )
    status = str(row["status"] or "").strip()
    if not lot_receipts.is_open(status):
        raise ValueError(
            f"Lot #{row['lot_number']} is {status}. Set it back to In Progress "
            "before deleting one of its receipts."
        )

    cur.execute(
        "UPDATE erp.production_receipts SET deleted_at = NOW(), deleted_by = %s WHERE id = %s",
        (get_current_user_id(), target_id),
    )
    warehouse_service._recalculate_warehouse_pool(cur)

    return build_response(
        True,
        {"row": _fetch_production_record(cur, row["lot_id"])},
        f"Receipt of {lot_receipts.fmt_qty(row['qty'])} dated "
        f"{date_utils.to_display_string(row['receipt_date'])} deleted from "
        f"Lot #{row['lot_number']}.",
    )


@rpc_method("saveProductionSheet", mutation=True)
@database.transactional
def save_production_sheet(
    conn,
    cur,
    row_idx,
    expected_product_id,
    expected_qty,
    custom_components,
    sheet_remarks,
):
    target_id = _coerce_row_id(row_idx, "Invalid production record selected.")

    cur.execute(
        "SELECT product_id, qty, lot_number FROM erp.production WHERE id = %s AND deleted_at IS NULL",
        (target_id,),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError("Invalid production record selected.")

    product_id = str(row["product_id"] or "").strip()
    qty = float(row["qty"] or 0)
    if not _matches_expected(product_id, qty, expected_product_id, expected_qty):
        raise ValueError(
            "Data mismatch: The record has been modified or shifted. Please refresh."
        )

    components = _coerce_json_list(custom_components, "Invalid component data format.")

    clean_components = []
    for comp in components:
        comp = comp or {}
        item_name = str(comp.get("itemName") or "").strip()
        if not item_name:
            continue
        clean_components.append(
            {
                "itemName": item_name,
                "size": str(comp.get("size") or "").strip(),
                "narration": str(comp.get("narration") or "").strip(),
                "color": str(comp.get("color") or "").strip(),
                "requiredQty": _validate_number(comp.get("requiredQty"), 0, 10000000),
            }
        )
    clean_components = _with_master_narration(cur, clean_components)

    remarks = str(sheet_remarks or "").strip()[:500]

    # updated_by stamped like every other write path in this module
    # (save_production/delete_production/delete_production_bulk/
    # update_production_status all set it) -- a Production Sheet edit is a
    # real change to a stored column, and leaving it off meant the row kept
    # naming whoever last touched the lot ITSELF as the author of a sheet
    # customization they never made.
    cur.execute(
        "UPDATE erp.production SET custom_components = %s, sheet_remarks = %s, updated_by = %s WHERE id = %s",
        (json.dumps(clean_components), remarks, get_current_user_id(), target_id),
    )

    return build_response(
        True,
        {"customComponents": clean_components, "sheetRemarks": remarks},
        f"Production sheet for Lot #{row['lot_number']} saved.",
    )


@rpc_method("refreshProductionComponentsFromItemsMaster", mutation=True)
@database.transactional
def refresh_production_components_from_items_master(conn, cur):
    """Rewrites narration/unit/item-name STORED on every already-logged
    lot's components_consumed and custom_components to the current Items
    Master values. Ports module_production.js#
    refreshProductionComponentsFromItemsMaster.

    Why this is needed at all: narration/unit/name are all metadata the
    operator maintains in Items Master, but a lot COPIES them into its own
    JSON snapshot at log time (see save_production/save_production_sheet's
    _with_master_narration call). A lot logged before an Items Master value
    was written/corrected, or before an item was renamed/re-cased, carries
    stale data forever unless explicitly refreshed here -- new and re-saved
    lots already write narration fresh via _with_master_narration, so in
    normal use this is a one-off catch-up pass.

    itemName is only ever corrected to the SAME identity's current
    casing/spelling (matched case-insensitively) -- this never repoints a
    component to a different item; a real rename to a different name is
    already handled by the rename cascade
    (backfill_production_consumed_item_refs).

    unit is filled in with the item's current Base Unit where it is blank
    -- a blank already means "this item's Base Unit", but leaving it blank
    keeps every reader dependent on resolving it live against Items Master
    -- and re-spelled where it names the Base Unit in other casing. A unit
    that names a DIFFERENT unit is left exactly as recorded. A lot's
    quantity is measured in its component's unit, and Stock converts it
    from that unit on every read, so relabelling 2 Gross as 2 Pcs would
    take 286 spokes off the lot's consumption without touching a single
    quantity. Recipe rows carry their own unit, so a component in a unit
    other than its item's Base Unit is a normal record, not stale data.
    Only applied to components_consumed -- custom_components has no
    `unit` field at all (see save_production_sheet's narrower schema) and
    must not gain one here.

    sourceType is deliberately NOT filtered -- the lookup is by name+size,
    and a POOL row whose name happens to be a real Items Master item is the
    same physical item, which is how the display layer resolves it too
    (contrast backfill_production_consumed_item_refs, which must skip POOL
    rows because it rewrites item IDENTITY, not metadata). Its unit is the
    exception: a blank one there is pieces (items_service.pool_unit_info),
    whatever Base Unit that item has.

    Idempotent and safe to re-run: a component already fully in sync is
    left untouched, and a row is only written when something in it actually
    changed.
    """
    master_map = items_service.get_item_master_refresh_map(cur)
    if not master_map:
        return build_response(
            True,
            {"lotsScanned": 0, "lotsUpdated": 0, "fieldsUpdated": 0, "details": []},
            "Items Master is empty -- nothing to sync.",
        )

    # Components recorded in a unit other than their item's Base Unit, left
    # as recorded -- see the docstring.
    kept_units = 0

    def _resync(components: list, has_unit: bool) -> tuple:
        """Returns (rewritten components, or None when nothing changed;
        number of individual fields corrected) -- the count used to be
        accumulated through a one-element list passed in as a mutable box."""
        nonlocal kept_units
        if not components:
            return None, 0
        fields_changed = 0
        for comp in components:
            name = str(comp.get("itemName") or "").strip()
            if not name:
                continue
            master = master_map.get(
                f"{name.lower()}|{str(comp.get('size') or '').strip().lower()}"
            )
            if not master:
                continue  # unknown item -- keep stored as-is

            if master["canonicalName"] and comp["itemName"] != master["canonicalName"]:
                comp["itemName"] = master["canonicalName"]
                fields_changed += 1
            # No `master["narration"] and` guard: narration is a DERIVED
            # projection of Items Master, never typed into a lot, so a
            # blank one there must blank the copy stored here. The guard
            # made clearing impossible, which is how already-logged lots
            # kept printing text Items Master no longer holds. An item
            # Items Master has never heard of is a different case and is
            # already handled above by `if not master: continue` -- that is
            # what protects a Warehouse Pool component's hand-written
            # narration, which has no Items Master entry to derive from.
            if str(comp.get("narration") or "").strip() != master["narration"]:
                comp["narration"] = master["narration"]
                fields_changed += 1
            stored_unit = str(comp.get("unit") or "").strip()
            is_pool = str(comp.get("sourceType") or "").strip().upper() == "POOL"
            own_unit = "Pcs" if is_pool else master["baseUnit"]
            if has_unit and "unit" in comp and own_unit and stored_unit != own_unit:
                if stored_unit and stored_unit.lower() != own_unit.lower():
                    kept_units += 1
                else:
                    comp["unit"] = own_unit
                    fields_changed += 1
        return (components if fields_changed else None), fields_changed

    cur.execute(
        "SELECT id, lot_number, components_consumed, custom_components FROM erp.production WHERE deleted_at IS NULL"
    )
    rows = cur.fetchall()

    fields_updated = 0
    details = []
    lots_updated = 0

    for row in rows:
        rewritten_consumed, consumed_fields = _resync(
            row["components_consumed"] or [], has_unit=True
        )
        rewritten_custom, custom_fields = _resync(
            row["custom_components"] or [], has_unit=False
        )
        fields_updated += consumed_fields + custom_fields
        if rewritten_consumed is None and rewritten_custom is None:
            continue

        lots_updated += 1
        lot_label = str(row["lot_number"] or "").strip() or f"row {row['id']}"
        details.append(f"{lot_label}: fields refreshed")

        _write_component_json(cur, row["id"], rewritten_consumed, rewritten_custom)

    if fields_updated == 0:
        message = f"All {len(rows)} production lot(s) already match Items Master -- nothing to change."
    else:
        message = f"Refreshed {fields_updated} field(s) (narration/unit/name) across {lots_updated} of {len(rows)} production lot(s)."
    if kept_units:
        message += (
            f" {kept_units} component(s) recorded in a unit other than their item's "
            "Base Unit kept that unit, so their quantities still mean what was recorded."
        )

    return build_response(
        True,
        {
            "lotsScanned": len(rows),
            "lotsUpdated": lots_updated,
            "fieldsUpdated": fields_updated,
            "unitsKept": kept_units,
            "details": details,
        },
        message,
    )
