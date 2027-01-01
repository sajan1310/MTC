"""Inspection: a floor inspector goes through a production lot's checklist --
its live Production Sheet -- ticking each item that is accounted for, asks
an admin to review the lot when something is wrong, and signs the lot off.

What this module may touch
--------------------------
Inspection keeps its own state in erp.lot_inspections and
erp.lot_inspection_checks (migration 053). It reads erp.production and
writes to it in exactly one case, agreed with the owner: a Pending lot
becomes In Progress when its first item is checked. Clearing a lot marks the
INSPECTION cleared and leaves the lot's status where its supervisor put it.
Only "Completed" moves stock (warehouse_service credits the Warehouse Pool
from completed lots alone), and an inspection must never move stock.

That one status write skips the Warehouse Pool rebuild that
production_service.update_production_status always runs. The rebuild reads
completed lots only (warehouse_service._recalculate_warehouse_pool), so a
lot going from Pending to In Progress cannot change its result, and the
rebuild costs about half a second on the live database.

What the checklist is
---------------------
The live Production Sheet, by the rule both apps already draw it with
(production.js _populateProductionSheetData, mobile.js
MApp.ProductionSheet._rowsFor): the lot's saved sheet (custom_components)
when it has one, otherwise its recorded consumption (components_consumed).
When an admin changes a lot's components, production_service drops the
saved sheet, so this always follows the lot. Each row carries:

  key          its identity: item, size and colour, lower-cased. A second
               row with the same three in the same sheet gets "#2", and so
               on, in sheet order.
  fingerprint  what the inspector actually verifies: quantity and
               specification (narration). Change either and a check made
               against the old values stops counting.

Stock on hand (attach_stock)
----------------------------
Each checklist row also shows what the records say is on hand for its item
-- the Stock page's Current Stock, or the Warehouse Pool bucket it draws
from -- marked when an open lot needs more than that. Read only, for the
inspector to hold against the shelf; getInspection alone sends it.

Tiles (attach_rows)
-------------------
The checklist can show its rows as tiles, one per row, grouped by item
(asked 2026-12-14). Which rows are one item is the Materials List's rule,
which folds an item's colour variants together, so the inspector and the
store read the same groups. getInspection alone sends it; a tick is still
one row.

Item remarks (owner, 2026-11-17)
--------------------------------
Each row can carry the inspector's remark: what is wrong with that item, or
what should change on it, for the admin reviewing the lot (migration 059,
erp.lot_inspections.item_remarks, keyed by the row's key). A remark is a
note, not a tick: it vouches for nothing, so it is not tied to the row's
fingerprint and stays when the row is revised -- the admin's fix shows as
Revised beside the remark that asked for it. It does not ask for a review
by itself; the review box does, and item remarks are enough to tick it.
The admin sees them on the checklist and against each item in the dialog
before clearing, and the clearance keeps them with what it accepted.

Ticks, review, and the stage a lot is at (owner, 2026-10-26)
------------------------------------------------------------
A tick says the item is there as the sheet says. The first version had
Pass / Fail per item instead (25-26 Oct 2026): a tick is stored as "pass",
and a "fail" left over from it reads as not ticked. "Needs admin review" is
one box on the lot, ticked with remarks saying what to look at (status
"flagged"). Both apps show the lot at one stage (stage()):

  Not started        nothing ticked
  Partially checked  some items ticked
  All checked        every item ticked: all accounted for
  Needs review       the review box is ticked
  Inspected          cleared

State retention (merge_checklist)
---------------------------------
A check stores the fingerprint it was made against and a snapshot of the
row. Merging the stored checks with the live sheet gives every row one
state:

  checked   a check exists and its fingerprint matches: stays ticked.
  revised   a check exists but the fingerprint has moved, or there is no
            check and the row differs from the baseline: unticked, badged
            "Revised", with the previous values so the screen can say
            "50 -> 45".
  new       no check, and the row was not on the sheet when inspection
            began (the baseline): unticked, badged "New".
  pending   no check and nothing changed: unticked.

Rows that were checked or on the baseline but are no longer on the sheet
come back separately as `removed`. Stale checks are never deleted on read:
they are the evidence behind "Revised" and its before/after. Re-checking a
row overwrites its check with the current fingerprint.

Clearing and reconciliation (clearInspection)
---------------------------------------------
Anyone who can inspect clears a lot that is All checked, unchanged since it
was checked, and not waiting for a review. An admin may clear any open lot,
one that needs review or is only partially checked included. Submit
re-reads the live sheet inside its own transaction and merges again.
Whatever the clearer would be accepting -- sheet changes, and for an admin
the items nobody ticked -- comes back first as data (success=True,
cleared=False) for the client's dialog, and nothing is written. Only an
admin may accept it. The client echoes the token of the exact list it
showed, and the server clears only if a fresh list produces the same token:
a list that changed again while the dialog was open is shown again, not
accepted unseen. What the admin accepted is kept with the clearance.
"""

from __future__ import annotations

import hashlib
import json

import psycopg2.extras
from flask_login import current_user

import database

from . import items_service
from . import lot_receipts
from . import process_service
from . import production_service
from . import stock_service
from . import units_service
from . import warehouse_service
from .current_user import (
    get_current_user_email,
    get_current_user_id,
    get_current_user_role,
)
from .production_service import _coerce_row_id
from .. import date_utils
from ..envelope import build_response
from ..registry import rpc_method

STATUS_IN_PROGRESS = "in_progress"
STATUS_FLAGGED = "flagged"
STATUS_CLEARED = "cleared"

# How a tick is stored: "pass", the value Pass / Fail used for the same thing,
# so ticks made before the checklist replaced it still count. A "fail" left
# from then reads as not ticked (_load_checks).
CHECKED = "pass"

STAGE_NOT_STARTED = "not_started"
STAGE_PARTIAL = "partial"
STAGE_COMPLETE = "complete"
STAGE_NEEDS_REVIEW = "needs_review"
STAGE_CLEARED = "cleared"

# The lot statuses an inspector works through. Lots outside these still
# appear in getInspectionLots when they already have an inspection, so an
# admin can see one that was completed or cancelled after it was inspected.
LOT_STATUSES_TO_INSPECT = ("Pending", "In Progress")

MAX_REMARKS = 2000
MAX_NOTE = 1000
MAX_ITEM_REMARK = 500

_BUILTIN_ROLE_LABELS = {"user": "User", "admin": "Admin", "super_admin": "Super Admin"}

# What the list says of a lot (_lot_header), without its sheet.
_LOT_HEADER_COLUMNS = """
    id, lot_number, production_date, process_id, output_item_name, product_name,
    qty, COALESCE(NULLIF(btrim(status), ''), 'Pending') AS status,
    color_breakdown, updated_at
"""
_LOT_COLUMNS = f"{_LOT_HEADER_COLUMNS}, custom_components, components_consumed"


# ── The live Production Sheet, as rows ────────────────────────────────────


def _text(value) -> str:
    return str(value or "").strip()


def _color_key(component: dict) -> str:
    """A component's colour on the sheet: its colour group unless that is
    COMMON (shared by every colour), else the free-text colour an older
    saved sheet carries. desktop _resolveSheetColorKey, mobile _colorKey."""
    group = _text(component.get("colorGroup"))
    if group and not process_service._is_common_color_group(group):
        return group
    return _text(component.get("color"))


def _sheet_qty(component: dict) -> float:
    """requiredQty on a saved sheet row, qty on a recorded-consumption row
    (mobile _rowsFor reads requiredQty whenever the key is present)."""
    raw = (
        component["requiredQty"] if "requiredQty" in component else component.get("qty")
    )
    try:
        return round(float(raw or 0), 4)
    except (TypeError, ValueError):
        return 0.0


def fingerprint(row: dict) -> str:
    """What a check vouches for: the quantity and the specification."""
    return f"{float(row.get('qty') or 0):.4f}|{_text(row.get('narration')).lower()}"


def sheet_rows(custom_components, components_consumed) -> list[dict]:
    """The lot's live Production Sheet, one dict per row, with key and
    fingerprint. A row without an item name is skipped: the sheet's own save
    drops those (production_service.save_production_sheet)."""
    custom = custom_components if isinstance(custom_components, list) else []
    consumed = components_consumed if isinstance(components_consumed, list) else []
    source = custom if len(custom) > 0 else consumed

    rows: list[dict] = []
    seen: dict[str, int] = {}
    for component in source:
        if not isinstance(component, dict):
            continue
        item = _text(component.get("itemName"))
        if not item:
            continue
        size = _text(component.get("size"))
        color = _color_key(component)
        base = "|".join(part.lower() for part in (item, size, color))
        seen[base] = seen.get(base, 0) + 1
        row = {
            "key": base if seen[base] == 1 else f"{base}#{seen[base]}",
            "itemName": item,
            "size": size,
            "color": color,
            "narration": _text(component.get("narration")),
            "qty": _sheet_qty(component),
            "unit": _text(component.get("unit")),
        }
        row["fingerprint"] = fingerprint(row)
        rows.append(row)
    return rows


# ── Renames ───────────────────────────────────────────────────────────────


class SheetRenames:
    """Keeps inspections with their rows while lots are rewritten under a new
    item, output or colour name.

    Everything an inspection stores names its row by item|size|colour. The
    rename changes that name on the sheet, and used to leave the inspection
    with the old one: the row came back unticked and badged New, its remark
    was gone from the screen, and a cleared lot read as changed since.

    before() with a lot as it is read, then after() once it is rewritten: the
    rows are the same ones in the same order, so each new name is the one at
    the old one's place.
    """

    def __init__(self, cur):
        self._cur = cur
        cur.execute("SELECT production_id FROM erp.lot_inspections")
        self._inspected = {row["production_id"] for row in cur.fetchall()}
        self._rows: list[dict] = []

    def before(self, lot) -> None:
        self._rows = (
            sheet_rows(lot["custom_components"], lot["components_consumed"])
            if lot["id"] in self._inspected
            else []
        )

    def after(self, lot_id, custom_components, components_consumed) -> None:
        if not self._rows:
            return
        moved = {
            old["key"]: {f: new[f] for f in ("key", "itemName", "size", "color")}
            for old, new in zip(
                self._rows, sheet_rows(custom_components, components_consumed)
            )
            if old != new
        }
        if moved:
            _carry_over(self._cur, lot_id, moved)


def _carry_over(cur, production_id, moved: dict) -> None:
    """Writes `moved` ({old key: the row's new key, itemName, size, color})
    into everything the lot's inspection stores by key."""
    inspection = _load_inspection(cur, production_id, for_update=True)
    if inspection is None:
        return
    cur.execute(
        "SELECT item_key, snapshot FROM erp.lot_inspection_checks WHERE inspection_id = %s",
        (inspection["id"],),
    )
    checks = {row["item_key"]: row["snapshot"] for row in cur.fetchall()}
    remarks = _item_remarks(inspection)
    sheets = {
        column: inspection[column]
        for column in ("baseline", "cleared_sheet", "acknowledged")
        if inspection[column]
    }
    stored = {
        *checks,
        *remarks,
        *(row.get("key") for rows in sheets.values() for row in rows),
    }

    # A row no longer on the sheet can still hold the name another one takes
    # now (a merge). It steps aside: its tick and remark are not that row's.
    names = {old: row for old, row in moved.items() if old in stored}
    for key in {row["key"] for row in moved.values()} & (stored - moved.keys()):
        n = 1
        while f"{key}#gone{n}" in stored:
            n += 1
        names[key] = {"key": f"{key}#gone{n}"}
    if not names:
        return

    cur.execute(
        "UPDATE erp.lot_inspections SET item_remarks = %s, baseline = %s, "
        "cleared_sheet = %s, acknowledged = %s WHERE id = %s",
        (
            psycopg2.extras.Json(
                {names.get(key, {"key": key})["key"]: v for key, v in remarks.items()}
            ),
            *(
                psycopg2.extras.Json(
                    [{**row, **names.get(row.get("key"), {})} for row in sheets[column]]
                )
                if column in sheets
                else psycopg2.extras.Json(inspection[column])
                if inspection[column] is not None
                else None
                for column in ("baseline", "cleared_sheet", "acknowledged")
            ),
            inspection["id"],
        ),
    )
    # In two steps, because two rows may trade names: first out of the way
    # (no key begins with a line break), then to the new ones.
    for key in checks.keys() & names.keys():
        cur.execute(
            "UPDATE erp.lot_inspection_checks SET item_key = chr(10) || %s, snapshot = %s "
            "WHERE inspection_id = %s AND item_key = %s",
            (
                names[key]["key"],
                psycopg2.extras.Json({**(checks[key] or {}), **names[key]}),
                inspection["id"],
                key,
            ),
        )
    cur.execute(
        "UPDATE erp.lot_inspection_checks SET item_key = substr(item_key, 2) "
        "WHERE inspection_id = %s AND left(item_key, 1) = chr(10)",
        (inspection["id"],),
    )


# ── State retention and diffing (pure; see the module docstring) ─────────


def _previous(snapshot) -> dict | None:
    if not isinstance(snapshot, dict):
        return None
    return {"qty": snapshot.get("qty"), "narration": snapshot.get("narration") or ""}


def merge_checklist(live_rows, checks, baseline) -> tuple[list[dict], list[dict]]:
    """Live sheet rows merged with stored checks.

    `checks` maps item_key -> {result, fingerprint, snapshot}. `baseline` is
    the sheet as it stood when inspection began, or None when no inspection
    exists yet -- then nothing can be "new", because nothing came before.

    Returns (items, removed). Every item gets a `state` (checked / revised /
    new / pending), its `result` when the check still counts, and the
    `previous` values when it was revised.
    """
    checks = checks or {}
    base_by_key = {b.get("key"): b for b in (baseline or []) if isinstance(b, dict)}
    has_baseline = baseline is not None

    items: list[dict] = []
    live_keys: set[str] = set()
    for row in live_rows:
        live_keys.add(row["key"])
        check = checks.get(row["key"])
        base = base_by_key.get(row["key"])
        item = dict(row, state="pending", result=None, previous=None)
        if check is not None and check.get("fingerprint") == row["fingerprint"]:
            # Retained: the check was made against exactly these values.
            item["state"] = "checked"
            item["result"] = check.get("result")
        elif check is not None:
            # Checked once, changed since: the old tick no longer counts.
            item["state"] = "revised"
            item["previous"] = _previous(check.get("snapshot"))
        elif has_baseline and base is None:
            item["state"] = "new"
        elif base is not None and base.get("fingerprint") != row["fingerprint"]:
            item["state"] = "revised"
            item["previous"] = _previous(base)
        items.append(item)

    removed: dict[str, dict] = {}
    for key, check in checks.items():
        if key not in live_keys and isinstance(check.get("snapshot"), dict):
            removed[key] = dict(check["snapshot"], key=key)
    for key, base in base_by_key.items():
        if key and key not in live_keys and key not in removed:
            removed[key] = dict(base, key=key)
    return items, list(removed.values())


def _photo_key(item) -> tuple:
    return (_text(item.get("itemName")).lower(), _text(item.get("size")).lower())


def _recorded_components(components_consumed) -> tuple[dict, dict]:
    """The lot's recorded components: every one by item|size|colour, in
    order, and the first by item|size. A saved sheet's rows carry no source
    or bucket, so each row borrows them from the component it came from."""
    exact: dict = {}
    loose: dict = {}
    for comp in components_consumed if isinstance(components_consumed, list) else []:
        if not isinstance(comp, dict) or not _text(comp.get("itemName")):
            continue
        name, size = _photo_key(comp)
        exact.setdefault((name, size, _color_key(comp).lower()), []).append(comp)
        loose.setdefault((name, size), comp)
    return exact, loose


def _component_for(recorded, item):
    """The component a sheet row came from. The second row with the same
    item, size and colour (key "#2", sheet_rows) is the second such
    component: one lot can draw one pool item from several buckets
    (LOT-FTD024-0005: 10 Red, 5 Orange and 5 Blue mudguards, all COMMON),
    and taking the first for every row put all 20 on Red."""
    exact, loose = recorded
    name, size = _photo_key(item)
    same = exact.get((name, size, _text(item.get("color")).lower()))
    if same:
        _base, _hash, nth = _text(item.get("key")).rpartition("#")
        at = int(nth) - 1 if _hash and nth.isdigit() else 0
        return same[at] if 0 <= at < len(same) else same[0]
    return loose.get((name, size))


def _row_source(comp, in_items, in_pool) -> str:
    """Whose item a checklist row is: "pool" (a Warehouse Pool item) or
    "stock" (an Items Master item), or "" when neither knows it. The row's
    recorded component says, by its sourceType. A row a saved sheet added on
    its own is an Items Master item when `in_items`, else a pool item when
    `in_pool`. Photos and stock on hand both go by this rule, each answering
    `in_items` and `in_pool` from what it has already looked up."""
    if comp is not None:
        return "pool" if _text(comp.get("sourceType")).upper() == "POOL" else "stock"
    if in_items:
        return "stock"
    if in_pool:
        return "pool"
    return ""


def _pool_row_color(comp, item) -> str:
    """The Warehouse Pool bucket colour a pool row draws on, "" when it
    draws on every colour (COMMON) or names none: its recorded component's
    bucket (production_service._pool_bucket_color), else the saved sheet
    row's own colour. The stock on hand it shows is that bucket's, and so is
    its photo (migration 060)."""
    bucket = (
        production_service._pool_bucket_color(comp)
        if comp is not None
        else _text(item.get("color"))
    )
    return bucket if production_service._is_color_scoped(bucket) else ""


def _photo_targets(cur, lot, items) -> list[tuple[str, dict | str | None]]:
    """Each row's photo owner, as (source, Items Master row or pool colour):
    ("pool", its bucket colour) for a Warehouse Pool item, ("stock", the
    matching Items Master row or None) for an Items Master item, ("", None)
    for a row neither knows.

    The Items Master match is exact, name and size: a rim photographed in
    16 inch must not stand in for the 20 inch rim the row asks for, because
    checking the size is part of the inspection."""
    names = list({_photo_key(i)[0] for i in items if i.get("itemName")})
    found: dict = {}
    if names:
        cur.execute(
            "SELECT id, lower(item_name) AS n, lower(size) AS s, row_version, "
            "image <> '' AS has_photo "
            "FROM erp.items WHERE deleted_at IS NULL AND lower(item_name) = ANY(%s)",
            (names,),
        )
        found = {(r["n"], r["s"]): r for r in cur.fetchall()}
    recorded = _recorded_components(lot["components_consumed"])
    comps = [_component_for(recorded, item) for item in items]
    unknown = [
        item.get("itemName")
        for item, comp in zip(items, comps)
        if comp is None and _photo_key(item) not in found
    ]
    in_pool = warehouse_service.pool_item_names(cur, unknown) if unknown else {}
    targets = []
    for item, comp in zip(items, comps):
        key = _photo_key(item)
        source = _row_source(comp, key in found, key[0] in in_pool)
        if source == "pool":
            targets.append((source, _pool_row_color(comp, item)))
        else:
            targets.append((source, found.get(key) if source == "stock" else None))
    return targets


def attach_photos(cur, lot, items) -> None:
    """Gives each checklist row a photo to hold the material against:

      photoUrl     its address, "" when there is none yet. Only the address
                   is sent; the photo itself loads when shown.
      photoSource  "pool" for a Warehouse Pool item (a painted frame, a
                   fitted rim): the photo of the item in the colour of the
                   bucket the row draws on, the one the Warehouse Pool
                   screens show on that bucket. "stock" for an Items Master
                   item: that item's photo, by name and size. "" for a row
                   neither knows.
      photoColor   a pool row's bucket colour, "" for none or every colour
                   (COMMON); "" on any other row.
      canSetPhoto  whether the inspector can add or change it: every pool
                   row, and every row with an Items Master item.

    A pool row used to get none of this, and showed a camera only when its
    name and size happened to match an Items Master item (the owner,
    2026-11-02: it must be there uniformly). Then one photo served every
    colour of a pool item, until each colour got its own (the owner,
    2026-11-24, migration 060)."""
    targets = _photo_targets(cur, lot, items)
    pool_urls = warehouse_service.pool_photo_urls(
        cur,
        [
            item.get("itemName")
            for item, (src, _) in zip(items, targets)
            if src == "pool"
        ],
    )
    for item, (source, match) in zip(items, targets):
        item["photoSource"] = source
        item["photoColor"] = match if source == "pool" else ""
        if source == "pool":
            item["canSetPhoto"] = True
            item["photoUrl"] = pool_urls.get(
                warehouse_service.pool_photo_key(item.get("itemName"), match), ""
            )
            continue
        item["canSetPhoto"] = match is not None
        item["photoUrl"] = (
            items_service.photo_url(match["id"], match["row_version"])
            if match is not None and match["has_photo"]
            else ""
        )


def attach_rows(cur, items) -> None:
    """Gives each checklist row `row`, the item its tile is grouped under
    (asked 2026-12-14): the matrix row the Materials List prints it in
    (materials_list_service._fold). That is the row's item without the
    colour words that tell its colour variants apart ("Seat" for "Seat
    White" in Blue and "Seat Black" in Red) when no colour would then hold
    two different items, else its own name. A row every colour shares (no
    colour) keeps its own name.

    A pool row's bucket is its photoColor, so attach_photos runs first."""
    # Imported here: materials_list_service imports this module.
    from . import materials_list_service

    lines = [
        {
            "itemName": _text(item.get("itemName")),
            "size": _text(item.get("size")),
            "color": _text(item.get("color")),
            "narration": _text(item.get("narration")),
            "bucket": _text(item.get("photoColor"))
            if item.get("photoSource") == "pool"
            else "",
        }
        for item in items
    ]
    vocab = (
        materials_list_service._vocabulary(process_service._get_color_master_names(cur))
        if any(line["color"] for line in lines)
        else (set(), [])
    )
    materials_list_service._fold(lines, vocab)
    for item, line in zip(items, lines):
        item["row"] = line["row"]


def attach_stock(cur, lot, items) -> None:
    """Gives each checklist row `stock`, what the records say is on hand for
    it right now, so the inspector can hold the shelf against the sheet:

      qty     the Stock page's Current Stock for an Items Master item, or the
              Warehouse Pool's available quantity for a pool item (a painted
              frame, a fitted rim) -- the bucket of the row's colour, or
              every colour's for a COMMON row
      unit    the unit that figure counts in (the item's Base Unit)
      source  "stock" or "pool"
      color   the pool bucket's colour; "" for all colours, or for Stock
      short   True when the figure is below what the sheet needs from it,
              every row drawing on the same item (or bucket) together. Only
              an open lot with nothing received is judged: it has taken
              nothing out yet, so its whole need must still be there. Once a
              lot is received in part or Completed, its own use is already
              out of the figure, and `short` is None.

    `stock` is None for a row neither ledger knows. A row's source is the
    one its recorded component names (sourceType); a row the saved sheet
    added on its own is an Items Master item if it has a Stock row, else a
    pool item if a bucket holds it. Read only: an inspection never moves
    stock."""
    recorded = _recorded_components(lot["components_consumed"])
    pool = warehouse_service._get_pool_available_qty_map(cur)
    on_hand = stock_service.current_stock_of(
        cur, [(i.get("itemName"), i.get("size")) for i in items]
    )
    unit_maps: dict = {
        "items": items_service.get_item_unit_info_map(cur),
        "units": units_service.get_units_map(cur),
    }
    judge = lot_receipts.is_open(lot["status"]) and not lot_receipts.load_receipts(
        cur, [lot["id"]]
    )

    # Each row's figure and need, then the sheet's need per figure.
    placed = []
    needs: dict = {}
    for item in items:
        item["stock"] = None
        name, size = _photo_key(item)
        comp = _component_for(recorded, item)
        stock_key = f"{name}|{size}"
        source = _row_source(comp, stock_key in on_hand, name in pool)
        if not source:
            continue
        is_pool = source == "pool"

        need = float(item.get("qty") or 0)
        unit = _text(item.get("unit"))
        if is_pool:
            color = _pool_row_color(comp, item)
            qty = production_service._pool_available_qty(pool.get(name), color)
            info = items_service.pool_unit_info(
                unit_maps["items"], unit_maps["units"], item.get("itemName")
            )
            need = warehouse_service.pool_component_qty(
                cur, {"itemName": item.get("itemName"), "unit": unit}, need, unit_maps
            )
            group = ("pool", name, color.lower())
        else:
            if stock_key not in on_hand:
                continue
            qty = on_hand[stock_key]
            color = ""
            info = items_service.lookup_item_unit_info(
                unit_maps["items"], item.get("itemName"), item.get("size")
            )
            try:
                # A saved sheet's row has no unit: its figure is already in
                # the Base Unit, the unit the Production Sheet shows it in.
                need = (
                    units_service.convert_qty_to_base_unit(
                        need, unit, info, unit_maps["units"]
                    )
                    if unit
                    else need
                )
            except ValueError:
                need = None
            group = ("stock", stock_key, "")
        if need is None or needs.get(group, 0.0) is None:
            needs[group] = None
        else:
            needs[group] = needs.get(group, 0.0) + need
        item["stock"] = {
            "qty": round(qty, 4),
            "unit": info["baseUnit"],
            "source": "pool" if is_pool else "stock",
            "color": color,
            "short": None,
        }
        placed.append((item, group, qty))

    if judge:
        for item, group, qty in placed:
            if needs[group] is not None:
                item["stock"]["short"] = qty + 0.0001 < needs[group]


def _item_remarks(inspection) -> dict:
    """The inspection's remarks by row key (migration 059); {} before any."""
    stored = inspection.get("item_remarks") if inspection else None
    return stored if isinstance(stored, dict) else {}


def attach_remarks(inspection, items, removed=()) -> None:
    """Gives each checklist row -- and each row removed since -- `remark`,
    the inspector's note on that item as {text, byName, at}, or None."""
    remarks = _item_remarks(inspection)
    for row in [*items, *removed]:
        note = remarks.get(row.get("key"))
        text = _text(note.get("text")) if isinstance(note, dict) else ""
        row["remark"] = (
            {
                "text": text,
                "byName": _text(note.get("byName")),
                "at": _text(note.get("at")),
            }
            if text
            else None
        )


def summarize(items, removed=()) -> dict:
    checked = sum(1 for i in items if i["state"] == "checked")
    return {
        "total": len(items),
        "checked": checked,
        # Pass / Fail's counts, for a phone still on that screen until it
        # reloads: every tick is a pass now, and nothing fails.
        "passed": checked,
        "failed": 0,
        "revised": sum(1 for i in items if i["state"] == "revised"),
        "added": sum(1 for i in items if i["state"] == "new"),
        "removed": len(removed),
        # Items on the sheet with the inspector's remark (attach_remarks).
        "remarked": sum(1 for i in items if i.get("remark")),
        # Every item on the sheet ticked and unchanged: all accounted for.
        "complete": bool(items) and checked == len(items),
    }


# What an inspection is once an admin has cleared it, or while one is asked
# to look: stage() answers from the status alone.
_SETTLED_STATUSES = (STATUS_CLEARED, STATUS_FLAGGED)


def stage(status, summary) -> str:
    """The one word both apps show for where a lot's inspection stands."""
    if status == STATUS_CLEARED:
        return STAGE_CLEARED
    if status == STATUS_FLAGGED:
        return STAGE_NEEDS_REVIEW
    if summary.get("complete"):
        return STAGE_COMPLETE
    if summary.get("checked"):
        return STAGE_PARTIAL
    return STAGE_NOT_STARTED


def _row_label(row: dict) -> dict:
    return {
        "key": row.get("key"),
        "itemName": row.get("itemName") or "",
        "size": row.get("size") or "",
        "color": row.get("color") or "",
        "unit": row.get("unit") or "",
    }


def _with_remark(entry: dict, row: dict) -> dict:
    """A line of the dialog before clearing, with the inspector's remark on
    its item when there is one: the admin accepts it knowing why."""
    remark = row.get("remark")
    if remark:
        entry["remark"] = remark["text"]
    return entry


def discrepancies(items, removed) -> list[dict]:
    """The differences between what was inspected and the live sheet, in the
    shape the reconciliation dialog prints: "Spoke 12G: quantity 50 -> 45"."""
    out: list[dict] = []
    for item in items:
        if item["state"] == "revised":
            before = item.get("previous") or {}
            changes = []
            if before.get("qty") is not None and float(before["qty"]) != float(
                item["qty"]
            ):
                changes.append(
                    {
                        "field": "qty",
                        "label": "Quantity",
                        "from": before["qty"],
                        "to": item["qty"],
                    }
                )
            if (
                _text(before.get("narration")).lower()
                != _text(item["narration"]).lower()
            ):
                changes.append(
                    {
                        "field": "narration",
                        "label": "Specification",
                        "from": before.get("narration") or "",
                        "to": item["narration"],
                    }
                )
            out.append(
                _with_remark(
                    dict(_row_label(item), kind="changed", changes=changes), item
                )
            )
        elif item["state"] == "new":
            out.append(
                _with_remark(
                    dict(
                        _row_label(item),
                        kind="added",
                        qty=item["qty"],
                        narration=item["narration"],
                    ),
                    item,
                )
            )
    for row in removed:
        out.append(
            _with_remark(
                dict(
                    _row_label(row),
                    kind="removed",
                    qty=row.get("qty"),
                    narration=row.get("narration") or "",
                ),
                row,
            )
        )
    return out


def discrepancy_token(diff) -> str:
    """Names one exact list of differences, so an acknowledgement can only
    ever apply to the list the admin was shown."""
    blob = json.dumps(diff, sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()[:24]


# ── Reads and identity ────────────────────────────────────────────────────


def _iso(ts) -> str:
    return ts.isoformat() if ts is not None else ""


def _load_lot(cur, row_idx, *, for_update=False) -> dict:
    lot_id = _coerce_row_id(row_idx, "Invalid production lot selected.")
    cur.execute(
        f"SELECT {_LOT_COLUMNS} FROM erp.production WHERE id = %s AND deleted_at IS NULL"
        + (" FOR UPDATE" if for_update else ""),
        (lot_id,),
    )
    lot = cur.fetchone()
    if lot is None:
        raise ValueError("That production lot no longer exists. Refresh the list.")
    return lot


def _process_names(cur) -> dict[str, str]:
    cur.execute(
        "SELECT process_id, process_name FROM erp.process_master WHERE deleted_at IS NULL"
    )
    return {_text(r["process_id"]).lower(): r["process_name"] for r in cur.fetchall()}


def _process_name(cur, process_id) -> str:
    cur.execute(
        "SELECT process_name FROM erp.process_master "
        "WHERE lower(process_id) = lower(%s) AND deleted_at IS NULL",
        (_text(process_id),),
    )
    row = cur.fetchone()
    return row["process_name"] if row else _text(process_id)


def _load_inspection(cur, production_id, *, for_update=False) -> dict | None:
    cur.execute(
        "SELECT * FROM erp.lot_inspections WHERE production_id = %s"
        + (" FOR UPDATE" if for_update else ""),
        (production_id,),
    )
    return cur.fetchone()


def _load_checks(cur, inspection_id) -> dict[str, dict]:
    """The lot's ticks. A "fail" from the retired Pass / Fail screen is left
    out, so its item reads as not ticked."""
    if inspection_id is None:
        return {}
    cur.execute(
        "SELECT item_key, result, fingerprint, snapshot FROM erp.lot_inspection_checks "
        "WHERE inspection_id = %s AND result = %s",
        (inspection_id, CHECKED),
    )
    return {r["item_key"]: r for r in cur.fetchall()}


def load_stages(cur, lots) -> dict[int, str]:
    """Each lot's stage(), by lot id, for the Production list's tag (asked
    2026-12-12: every lot shows where its inspection stands, under its
    status).

    `lots` are erp.production rows carrying id and status. A lot with no
    inspection is not_started -- a Cancelled one is '', since there is nothing
    to inspect on it. A cleared or flagged inspection says its stage by itself.
    Only one still under way is merged against the lot's live sheet, which is
    what getInspectionLots does for each of them.

    All of them used to be merged. By 2026-12-26 that was 523 checklists on
    every load of the Production list, 511 of them of cleared lots, whose
    merge stage() never looked at: a third of the time the list took.
    """
    lots = list(lots or [])
    if not lots:
        return {}
    cur.execute(
        "SELECT id, production_id, status FROM erp.lot_inspections "
        "WHERE production_id = ANY(%s)",
        ([lot["id"] for lot in lots],),
    )
    inspections = {r["production_id"]: r for r in cur.fetchall()}
    under_way = [
        r["id"] for r in inspections.values() if r["status"] not in _SETTLED_STATUSES
    ]
    summaries = _load_summaries(cur, under_way)

    stages: dict[int, str] = {}
    for lot in lots:
        inspection = inspections.get(lot["id"])
        if inspection is None:
            cancelled = _text(lot["status"]).lower() == "cancelled"
            stages[lot["id"]] = "" if cancelled else STAGE_NOT_STARTED
            continue
        stages[lot["id"]] = stage(
            inspection["status"], summaries.get(inspection["id"], {})
        )
    return stages


def _load_summaries(cur, inspection_ids) -> dict[int, dict]:
    """{inspection id: summarize()} of each one's ticks against its lot's
    live sheet."""
    if not inspection_ids:
        return {}
    cur.execute(
        "SELECT i.id, i.baseline, p.custom_components, p.components_consumed "
        "FROM erp.lot_inspections i JOIN erp.production p ON p.id = i.production_id "
        "WHERE i.id = ANY(%s)",
        (inspection_ids,),
    )
    sheets = cur.fetchall()
    checks_by_inspection = _checks_of(cur, inspection_ids)
    return {
        r["id"]: summarize(
            *merge_checklist(
                sheet_rows(r["custom_components"], r["components_consumed"]),
                checks_by_inspection.get(r["id"], {}),
                r["baseline"],
            )
        )
        for r in sheets
    }


def _checks_of(cur, inspection_ids) -> dict[int, dict[str, dict]]:
    """{inspection id: its ticks, as _load_checks has them}."""
    found: dict[int, dict[str, dict]] = {}
    if not inspection_ids:
        return found
    cur.execute(
        "SELECT inspection_id, item_key, result, fingerprint, snapshot "
        "FROM erp.lot_inspection_checks WHERE inspection_id = ANY(%s) AND result = %s",
        (inspection_ids, CHECKED),
    )
    for r in cur.fetchall():
        found.setdefault(r["inspection_id"], {})[r["item_key"]] = r
    return found


def _start_inspection(cur, lot, rows) -> dict:
    """The lot's inspection, created on its first write with today's sheet
    as the baseline. Concurrency-safe: two devices starting at once both end
    up holding the one row."""
    inspection = _load_inspection(cur, lot["id"], for_update=True)
    if inspection is not None:
        return inspection
    user_id = get_current_user_id()
    cur.execute(
        "INSERT INTO erp.lot_inspections (production_id, baseline, created_by, updated_by) "
        "VALUES (%s, %s, %s, %s) ON CONFLICT (production_id) DO NOTHING",
        (lot["id"], psycopg2.extras.Json(rows), user_id, user_id),
    )
    return _load_inspection(cur, lot["id"], for_update=True)


def _identity(cur) -> dict:
    """The signed-in user as the sign-off line shows them: name, and the
    role's display name (a custom role's own name, e.g. "Quality Lead")."""
    role = get_current_user_role()
    label = _BUILTIN_ROLE_LABELS.get(role)
    if label is None and role:
        cur.execute("SELECT role_name FROM custom_roles WHERE role_key = %s", (role,))
        found = cur.fetchone()
        label = found["role_name"] if found else role
    name = _text(getattr(current_user, "name", "")) or get_current_user_email()
    return {
        "id": get_current_user_id(),
        "name": name,
        "role": role,
        "roleLabel": label or "User",
    }


def _is_admin() -> bool:
    return bool(getattr(current_user, "is_admin", False))


def _lot_header(lot, process_name) -> dict:
    return {
        "rowIdx": lot["id"],
        "lotNumber": lot["lot_number"] or "",
        "date": date_utils.to_display_string(lot["production_date"]) or "",
        "dateRaw": date_utils.to_iso_string(lot["production_date"]) or "",
        "processId": lot["process_id"] or "",
        "processName": process_name or lot["process_id"] or "",
        "outputItemName": lot["output_item_name"] or "",
        "productName": lot["product_name"] or "",
        "qty": float(lot["qty"] or 0),
        "status": lot["status"],
        "colors": [
            c.get("color")
            for c in (lot["color_breakdown"] or [])
            if isinstance(c, dict) and c.get("color")
        ],
        "updatedAt": _iso(lot["updated_at"]),
    }


def _changed_since_cleared(inspection, rows) -> bool:
    if not inspection or inspection["status"] != STATUS_CLEARED:
        return False
    signed = {
        r.get("key"): r.get("fingerprint") for r in (inspection["cleared_sheet"] or [])
    }
    return signed != {r["key"]: r["fingerprint"] for r in rows}


def _inspection_payload(inspection, rows) -> dict:
    return _inspection_fields(inspection, _changed_since_cleared(inspection, rows))


def _inspection_fields(inspection, changed_since_cleared: bool) -> dict:
    if inspection is None:
        return {"status": "", "remarks": "", "reviewNote": ""}
    return {
        "status": inspection["status"],
        "remarks": inspection["remarks"] or "",
        "flaggedAt": _iso(inspection["flagged_at"]),
        "flaggedByName": inspection["flagged_by_name"] or "",
        "reviewNote": inspection["review_note"] or "",
        "returnedAt": _iso(inspection["returned_at"]),
        "clearedAt": _iso(inspection["cleared_at"]),
        "clearedByName": inspection["cleared_by_name"] or "",
        "clearedByRole": inspection["cleared_by_role"] or "",
        "acknowledged": inspection["acknowledged"] or [],
        "changedSinceCleared": changed_since_cleared,
        "updatedAt": _iso(inspection["updated_at"]),
    }


def _refuse_if_closed(lot, inspection) -> None:
    if lot["status"].lower() == "cancelled":
        raise ValueError(
            f"Lot #{lot['lot_number']} was cancelled, so there is nothing to inspect."
        )
    if inspection is not None and inspection["status"] == STATUS_CLEARED:
        raise ValueError(f"Lot #{lot['lot_number']} has already been cleared.")


# ── The list's figures, kept until the lot or its inspection changes ─────
#
# What the list shows of a lot's checklist -- how many items, how many ticked,
# whether the sheet changed since it was cleared -- is worked out from the
# lot's sheet, its baseline, the sheet it was cleared on and every tick. By
# 2027-01-01 that was 14 MB of JSON read on every load of the list, for 570
# inspections, 558 of them cleared and not touched again: 0.8 s on a good day.
#
# So each worker keeps the figures per lot, with the stamp of what they were
# worked out from, and reads the sheets of only the lots whose stamp moved.
# A stamp is the row_version of the lot, of its inspection and of its newest
# tick (a trigger moves each on every write), and the number of ticks (taking
# one away leaves no row behind). The timestamps are there for a database
# restored from a backup, where the same row_version can come round again.
#
# The stamps are read BEFORE the sheets, so a write landing in between files
# newer figures under an old stamp, which is never asked for again -- and
# never old figures under a new one.

# {lot id: (stamp, figures)}. Replaced whole, never changed in place, so a
# worker's threads can read it without a lock.
_figures_kept: dict[int, tuple] = {}


def _list_figures(cur, lots, inspections) -> dict[int, dict]:
    """{lot id: {itemCount, summary, changedSinceCleared}} for the list.

    `lots` and `inspections` ({lot id: row}) carry row_version and
    updated_at. Callers only read what comes back."""
    global _figures_kept
    cur.execute(
        "SELECT inspection_id, count(*) AS n, max(row_version) AS newest "
        "FROM erp.lot_inspection_checks GROUP BY inspection_id"
    )
    ticks = {r["inspection_id"]: (r["n"], r["newest"]) for r in cur.fetchall()}

    def stamp(lot) -> tuple:
        inspection = inspections.get(lot["id"])
        of_lot = (lot["row_version"], lot["updated_at"])
        if inspection is None:
            return of_lot
        return (
            *of_lot,
            inspection["id"],
            inspection["row_version"],
            inspection["updated_at"],
            ticks.get(inspection["id"]),
        )

    stamps = {lot["id"]: stamp(lot) for lot in lots}
    before = _figures_kept
    kept = {
        lot_id: before[lot_id]
        for lot_id, now in stamps.items()
        if lot_id in before and before[lot_id][0] == now
    }
    moved = [lot_id for lot_id in stamps if lot_id not in kept]
    if moved:
        for lot_id, figures in _work_out_figures(cur, moved).items():
            kept[lot_id] = (stamps[lot_id], figures)
    _figures_kept = kept
    return {lot_id: figures for lot_id, (_stamp, figures) in kept.items()}


def _work_out_figures(cur, lot_ids) -> dict[int, dict]:
    cur.execute(
        "SELECT p.id AS lot_id, p.custom_components, p.components_consumed, "
        "       i.id, i.status, i.baseline, i.cleared_sheet, i.item_remarks "
        "FROM erp.production p "
        "LEFT JOIN erp.lot_inspections i ON i.production_id = p.id "
        "WHERE p.id = ANY(%s)",
        (lot_ids,),
    )
    sheets = cur.fetchall()
    checks_by_inspection = _checks_of(
        cur, [r["id"] for r in sheets if r["id"] is not None]
    )
    figures = {}
    for r in sheets:
        inspection = r if r["id"] is not None else None
        rows = sheet_rows(r["custom_components"], r["components_consumed"])
        items, removed = merge_checklist(
            rows,
            checks_by_inspection.get(r["id"], {}),
            inspection["baseline"] if inspection else None,
        )
        attach_remarks(inspection, items)
        figures[r["lot_id"]] = {
            "itemCount": len(rows),
            "summary": summarize(items, removed),
            "changedSinceCleared": _changed_since_cleared(inspection, rows),
        }
    return figures


# ── RPC methods ───────────────────────────────────────────────────────────


@rpc_method("getInspectionLots")
def get_inspection_lots():
    """Lots waiting for inspection (Pending / In Progress) and every lot that
    already has an inspection, each with its checklist counts and stage."""
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute(
            f"""
            SELECT {_LOT_HEADER_COLUMNS}, row_version
              FROM erp.production p
             WHERE p.deleted_at IS NULL
               AND (lower(COALESCE(NULLIF(btrim(p.status), ''), 'Pending')) = ANY(%s)
                    OR EXISTS (SELECT 1 FROM erp.lot_inspections i WHERE i.production_id = p.id))
             ORDER BY p.production_date DESC, p.id DESC
            """,
            ([s.lower() for s in LOT_STATUSES_TO_INSPECT],),
        )
        lots = cur.fetchall()
        cur.execute(
            "SELECT id, production_id, status, remarks, flagged_at, flagged_by_name, "
            "       review_note, returned_at, cleared_at, cleared_by_name, "
            "       cleared_by_role, acknowledged, updated_at, row_version "
            "FROM erp.lot_inspections"
        )
        inspections = {r["production_id"]: r for r in cur.fetchall()}
        figures_by_lot = _list_figures(cur, lots, inspections)
        names = _process_names(cur)

    out = []
    for lot in lots:
        figures = figures_by_lot.get(lot["id"])
        if figures is None:
            continue  # deleted for good between the two reads
        inspection = inspections.get(lot["id"])
        header = _lot_header(lot, names.get(_text(lot["process_id"]).lower()))
        stamps = [
            s
            for s in (
                lot["updated_at"],
                inspection["updated_at"] if inspection else None,
            )
            if s
        ]
        # A copy: the kept one must stay as it was worked out.
        summary = dict(figures["summary"])
        payload = _inspection_fields(inspection, figures["changedSinceCleared"])
        header.update(
            itemCount=figures["itemCount"],
            lastUpdated=_iso(max(stamps)) if stamps else "",
            inspection=dict(
                payload, summary=summary, stage=stage(payload["status"], summary)
            ),
        )
        out.append(header)
    return build_response(True, out)


@rpc_method("getInspection")
def get_inspection(row_idx):
    """One lot's checklist, with retained checks and Revised/New badges."""
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        lot = _load_lot(cur, row_idx)
        inspection = _load_inspection(cur, lot["id"])
        rows = sheet_rows(lot["custom_components"], lot["components_consumed"])
        checks = _load_checks(cur, inspection["id"] if inspection else None)
        items, removed = merge_checklist(
            rows, checks, inspection["baseline"] if inspection else None
        )
        attach_photos(cur, lot, items)
        attach_rows(cur, items)
        attach_stock(cur, lot, items)
        attach_remarks(inspection, items, removed)
        header = _lot_header(lot, _process_name(cur, lot["process_id"]))
        identity = _identity(cur)
    summary = summarize(items, removed)
    payload = _inspection_payload(inspection, rows)
    return build_response(
        True,
        {
            "lot": header,
            "inspection": dict(payload, stage=stage(payload["status"], summary)),
            "items": items,
            "removed": removed,
            "summary": summary,
            "inspector": identity,
            # An admin accepts what was not ticked or changed, clears a lot
            # that needs review, and sends one back.
            "canAcknowledge": _is_admin(),
            "canReturn": _is_admin(),
        },
    )


@rpc_method("setInspectionCheck", mutation=True)
@database.transactional
def set_inspection_check(conn, cur, row_idx, item_key, result, item_fingerprint):
    """Tick or untick one sheet row: `result` "checked" (or "pass", which a
    phone on the old screen sends) ticks it, "" unticks it. `item_fingerprint`
    is the row as the inspector's screen showed it: when the sheet has moved
    since, the write is refused so nothing is vouched for that was never seen."""
    lot = _load_lot(cur, row_idx, for_update=True)
    rows = sheet_rows(lot["custom_components"], lot["components_consumed"])
    row = next((r for r in rows if r["key"] == _text(item_key)), None)
    if row is None:
        raise ValueError(
            "That item is no longer on this lot's Production Sheet. Reload the checklist."
        )
    if _text(item_fingerprint) != row["fingerprint"]:
        raise ValueError(
            "That item changed on the Production Sheet after the checklist loaded. Reload it."
        )

    result = _text(result).lower()
    if result == "fail":
        raise ValueError(
            "Pass and Fail were replaced by a checklist. Reload the app to get it."
        )
    if result == "checked":
        result = CHECKED
    if result and result != CHECKED:
        raise ValueError(f'Invalid result "{result}".')

    inspection = _start_inspection(cur, lot, rows)
    _refuse_if_closed(lot, inspection)

    user_id = get_current_user_id()
    if result:
        cur.execute(
            """
            INSERT INTO erp.lot_inspection_checks
                   (inspection_id, item_key, result, fingerprint, snapshot, checked_by)
            VALUES (%s, %s, %s, %s, %s, %s)
            ON CONFLICT (inspection_id, item_key) DO UPDATE
               SET result = EXCLUDED.result, fingerprint = EXCLUDED.fingerprint,
                   snapshot = EXCLUDED.snapshot, checked_at = NOW(), checked_by = EXCLUDED.checked_by
            """,
            (
                inspection["id"],
                row["key"],
                result,
                row["fingerprint"],
                psycopg2.extras.Json(row),
                user_id,
            ),
        )
    else:
        cur.execute(
            "DELETE FROM erp.lot_inspection_checks WHERE inspection_id = %s AND item_key = %s",
            (inspection["id"], row["key"]),
        )
    cur.execute(
        "UPDATE erp.lot_inspections SET updated_by = %s WHERE id = %s",
        (user_id, inspection["id"]),
    )

    # The one write to the lot: checking starts the work. Conditional, so a
    # status the supervisor changed meanwhile is left alone.
    lot_status = lot["status"]
    if result and lot_status.lower() == "pending":
        cur.execute(
            "UPDATE erp.production SET status = 'In Progress', updated_by = %s "
            "WHERE id = %s AND deleted_at IS NULL "
            "AND lower(COALESCE(NULLIF(btrim(status), ''), 'Pending')) = 'pending'",
            (user_id, lot["id"]),
        )
        if cur.rowcount == 1:
            lot_status = "In Progress"

    items, removed = merge_checklist(
        rows, _load_checks(cur, inspection["id"]), inspection["baseline"]
    )
    attach_remarks(inspection, items, removed)
    message = (
        f"Lot #{lot['lot_number']} is now In Progress."
        if lot_status != lot["status"]
        else ""
    )
    # The row as the merge now sees it, so the client never guesses what an
    # untick turns a row back into (pending, or still revised).
    merged = next((i for i in items if i["key"] == row["key"]), None)
    if merged is not None:
        attach_photos(cur, lot, [merged])
    summary = summarize(items, removed)
    return build_response(
        True,
        {
            "key": row["key"],
            "result": result or None,
            "item": merged,
            "lotStatus": lot_status,
            "summary": summary,
            "stage": stage(inspection["status"], summary),
        },
        message,
    )


@rpc_method("setInspectionItemPhoto", mutation=True)
@database.transactional
def set_inspection_item_photo(conn, cur, row_idx, item_key, image):
    """Puts a new photo on the item behind one checklist row -- the
    inspector found it missing, or out of date. A Warehouse Pool row's photo
    is its pool item's (warehouse_service.save_pool_photo), any other row's
    is its Items Master item's: whichever attach_photos showed.

    Only the photo, and only for an item on this lot's live Production
    Sheet: an inspector need not be able to edit Items Master or the
    Warehouse Pool to keep their photos current, so this sits under the
    Inspection permission. It is the item's photo everywhere -- Items Master
    or the Warehouse Pool, the phone's lists, every other lot's checklist.
    The inspection itself is untouched, cleared or not."""
    lot = _load_lot(cur, row_idx)
    key = _text(item_key)
    row = next(
        (
            r
            for r in sheet_rows(lot["custom_components"], lot["components_consumed"])
            if r["key"] == key
        ),
        None,
    )
    if row is None:
        raise ValueError(
            "That item is no longer on this lot's Production Sheet. Reload the checklist."
        )
    image = items_service.check_servable_photo(image)
    source, target = _photo_targets(cur, lot, [row])[0]
    if source == "pool":
        saved = warehouse_service.save_pool_photo(cur, row["itemName"], image, target)
        label = warehouse_service.pool_photo_label(row["itemName"], saved["color"])
        return build_response(
            True,
            {
                "key": key,
                "itemName": row["itemName"],
                "size": row["size"],
                "photoSource": "pool",
                "photoColor": saved["color"],
                "photoUrl": saved["photoUrl"],
            },
            f"Photo saved for {label}.",
        )
    cur.execute(
        "SELECT id, item_name FROM erp.items WHERE deleted_at IS NULL "
        "AND lower(item_name) = lower(%s) AND lower(size) = lower(%s) FOR UPDATE",
        (row["itemName"], row["size"]),
    )
    item = cur.fetchone()
    if item is None:
        raise ValueError(
            f"{row['itemName']} is not in Items Master, so there is no item to "
            "put a photo on."
        )
    cur.execute(
        "UPDATE erp.items SET image = %s, updated_by = %s WHERE id = %s "
        "RETURNING row_version",
        (image, get_current_user_id(), item["id"]),
    )
    version = cur.fetchone()["row_version"]
    label = " ".join(part for part in (row["itemName"], row["size"]) if part)
    return build_response(
        True,
        {
            "key": key,
            "itemName": row["itemName"],
            "size": row["size"],
            "photoSource": "stock",
            "photoUrl": items_service.photo_url(item["id"], version),
        },
        f"Photo saved for {label}.",
    )


# What the tablet saw become of a photo that never reached the server
# (noteInspectionPhoto). Asked 2026-12-10: the store room took photos that
# "did not show up". Every photo that had reached the server was saved; the
# rest had stopped on the tablet, and nothing on record said so.
PHOTO_NOTES = frozenset(
    {
        "camera_no_photo",  # the camera came back with no photo
        "gallery_no_photo",  # the gallery was closed with none chosen
        "unreadable",  # the tablet could not read the photo it was given
        "not_saved",  # the upload failed: no connection, no answer
        "app_closed",  # Android closed the app while the camera was open
    }
)


@rpc_method("noteInspectionPhoto", mutation=True)
def note_inspection_photo(row_idx, item_key, event):
    """Notes that a photo the inspector tried to put on lot `row_idx`'s row
    `item_key` never reached the server, and why (`event`, one of
    PHOTO_NOTES). Changes nothing: the call is the record, since rpc.py
    writes every mutation to the activity log with its arguments, user and
    device. Under the Inspection permission, as every call here."""
    event = _text(event)
    if event not in PHOTO_NOTES:
        raise ValueError(f'"{event}" is not something a photo note can say.')
    _coerce_row_id(row_idx, "Lot not found.")
    if len(_text(item_key)) > 500:
        raise ValueError("That item key is too long for a photo note.")
    return build_response(True, {"event": event}, "")


@rpc_method("setInspectionItemRemark", mutation=True)
@database.transactional
def set_inspection_item_remark(conn, cur, row_idx, item_key, remark=""):
    """Writes, changes or (empty) removes the inspector's remark on one
    checklist row: what is wrong with that item, or what should change on
    it, for the admin reviewing the lot.

    Not a tick, so not tied to what the screen showed: the row needs only to
    be on the live sheet, and the remark stays when the row is revised. It
    neither starts the lot (a check does) nor asks for a review (the review
    box does). Open inspections only; a cleared one keeps its remarks."""
    lot = _load_lot(cur, row_idx, for_update=True)
    rows = sheet_rows(lot["custom_components"], lot["components_consumed"])
    key = _text(item_key)
    if not any(r["key"] == key for r in rows):
        raise ValueError(
            "That item is no longer on this lot's Production Sheet. Reload the checklist."
        )
    text = _text(remark)[:MAX_ITEM_REMARK]

    inspection = _start_inspection(cur, lot, rows)
    _refuse_if_closed(lot, inspection)

    user_id = get_current_user_id()
    if text:
        # The time is the database's, as every other stamp on the inspection.
        cur.execute(
            """
            UPDATE erp.lot_inspections
               SET item_remarks = item_remarks
                       || jsonb_build_object(%s::text, %s::jsonb || jsonb_build_object('at', NOW())),
                   updated_by = %s
             WHERE id = %s
            RETURNING item_remarks
            """,
            (
                key,
                psycopg2.extras.Json(
                    {"text": text, "by": user_id, "byName": _identity(cur)["name"]}
                ),
                user_id,
                inspection["id"],
            ),
        )
    else:
        cur.execute(
            "UPDATE erp.lot_inspections SET item_remarks = item_remarks - %s::text, "
            "updated_by = %s WHERE id = %s RETURNING item_remarks",
            (key, user_id, inspection["id"]),
        )
    saved = cur.fetchone()

    items, removed = merge_checklist(
        rows, _load_checks(cur, inspection["id"]), inspection["baseline"]
    )
    attach_remarks(saved, items, removed)
    summary = summarize(items, removed)
    return build_response(
        True,
        {
            "key": key,
            "remark": next(i["remark"] for i in items if i["key"] == key),
            "summary": summary,
            "stage": stage(inspection["status"], summary),
        },
        "Remark saved." if text else "Remark removed.",
    )


@rpc_method("saveInspectionRemarks", mutation=True)
@database.transactional
def save_inspection_remarks(conn, cur, row_idx, remarks, flag_for_admin=False):
    """Save the inspector's remarks; with flag_for_admin, also ask an admin
    to review the lot. What the Pass / Fail screen calls: a phone still on it
    until it reloads keeps working. The checklist screen calls
    setInspectionReview, which can also take a request back."""
    lot = _load_lot(cur, row_idx, for_update=True)
    remarks = _text(remarks)[:MAX_REMARKS]
    if flag_for_admin and not remarks:
        raise ValueError(
            "Write what needs to change before flagging the lot for an admin."
        )

    rows = sheet_rows(lot["custom_components"], lot["components_consumed"])
    inspection = _start_inspection(cur, lot, rows)
    _refuse_if_closed(lot, inspection)

    user_id = get_current_user_id()
    if flag_for_admin:
        identity = _identity(cur)
        cur.execute(
            "UPDATE erp.lot_inspections SET remarks = %s, status = %s, flagged_at = NOW(), "
            "flagged_by = %s, flagged_by_name = %s, updated_by = %s WHERE id = %s",
            (
                remarks,
                STATUS_FLAGGED,
                user_id,
                identity["name"],
                user_id,
                inspection["id"],
            ),
        )
        status, message = (
            STATUS_FLAGGED,
            f"Remarks saved. Lot #{lot['lot_number']} is flagged for an admin.",
        )
    else:
        cur.execute(
            "UPDATE erp.lot_inspections SET remarks = %s, updated_by = %s WHERE id = %s",
            (remarks, user_id, inspection["id"]),
        )
        status, message = inspection["status"], "Remarks saved."
    return build_response(True, {"status": status, "remarks": remarks}, message)


@rpc_method("setInspectionReview", mutation=True)
@database.transactional
def set_inspection_review(conn, cur, row_idx, needs_review, remarks=""):
    """Tick or untick "Needs admin review", saving the remarks with it.

    Ticking asks an admin to look at the lot, and needs remarks saying what
    to look at -- these, or a remark on an item; the admin can then clear
    the lot however much of it is ticked, or send it back. Unticking takes
    the request back. The checklist is left as it is either way."""
    lot = _load_lot(cur, row_idx, for_update=True)
    remarks = _text(remarks)[:MAX_REMARKS]
    needs_review = bool(needs_review)
    if (
        needs_review
        and not remarks
        and not _item_remarks(_load_inspection(cur, lot["id"]))
    ):
        raise ValueError(
            "Write what the admin should look at, in Remarks or on an item, "
            "before asking for a review."
        )

    rows = sheet_rows(lot["custom_components"], lot["components_consumed"])
    inspection = _start_inspection(cur, lot, rows)
    _refuse_if_closed(lot, inspection)

    user_id = get_current_user_id()
    was_flagged = inspection["status"] == STATUS_FLAGGED
    flagged_by_name = inspection["flagged_by_name"] or ""
    if needs_review and not was_flagged:
        flagged_by_name = _identity(cur)["name"]
        cur.execute(
            "UPDATE erp.lot_inspections SET remarks = %s, status = %s, flagged_at = NOW(), "
            "flagged_by = %s, flagged_by_name = %s, updated_by = %s WHERE id = %s",
            (
                remarks,
                STATUS_FLAGGED,
                user_id,
                flagged_by_name,
                user_id,
                inspection["id"],
            ),
        )
        status = STATUS_FLAGGED
        message = f"Saved. Lot #{lot['lot_number']} is waiting for an admin's review."
    else:
        withdrawn = was_flagged and not needs_review
        status = STATUS_IN_PROGRESS if withdrawn else inspection["status"]
        cur.execute(
            "UPDATE erp.lot_inspections SET remarks = %s, status = %s, updated_by = %s "
            "WHERE id = %s",
            (remarks, status, user_id, inspection["id"]),
        )
        message = "Review request taken back." if withdrawn else "Remarks saved."

    items, removed = merge_checklist(
        rows, _load_checks(cur, inspection["id"]), inspection["baseline"]
    )
    attach_remarks(inspection, items, removed)
    summary = summarize(items, removed)
    return build_response(
        True,
        {
            "status": status,
            "remarks": remarks,
            "flaggedByName": flagged_by_name,
            "summary": summary,
            "stage": stage(status, summary),
        },
        message,
    )


@rpc_method("returnInspection", mutation=True, roles=frozenset({"admin"}))
@database.transactional
def return_inspection(conn, cur, row_idx, note=""):
    """An admin sends a flagged lot back for re-inspection, usually after
    changing it. The checklist then shows what changed as Revised / New."""
    lot = _load_lot(cur, row_idx, for_update=True)
    inspection = _load_inspection(cur, lot["id"], for_update=True)
    if inspection is None or inspection["status"] != STATUS_FLAGGED:
        raise ValueError(f"Lot #{lot['lot_number']} is not waiting for an admin.")
    user_id = get_current_user_id()
    cur.execute(
        "UPDATE erp.lot_inspections SET status = %s, review_note = %s, returned_at = NOW(), "
        "returned_by = %s, updated_by = %s WHERE id = %s",
        (
            STATUS_IN_PROGRESS,
            _text(note)[:MAX_NOTE],
            user_id,
            user_id,
            inspection["id"],
        ),
    )
    return build_response(
        True,
        {"status": STATUS_IN_PROGRESS},
        f"Lot #{lot['lot_number']} sent back for re-inspection.",
    )


@rpc_method("clearInspection", mutation=True)
@database.transactional
def clear_inspection(conn, cur, row_idx, acknowledge_token=None):
    """Reconcile against the live Production Sheet, then sign the lot off.

    Anyone who can inspect clears a lot whose every item is ticked, when the
    sheet still matches what was ticked and nobody asked for a review. An
    admin clears any open lot. Whatever the clearer would be accepting --
    sheet changes, and for an admin the items nobody ticked -- comes back
    first as {cleared: False, discrepancies, token} and nothing is written;
    an admin calls again with that token to accept exactly that list.
    Returns {cleared: True, ...} on success.
    """
    lot = _load_lot(cur, row_idx, for_update=True)
    inspection = _load_inspection(cur, lot["id"], for_update=True)
    if inspection is None:
        raise ValueError("Check this lot's items before clearing it.")
    _refuse_if_closed(lot, inspection)
    admin = _is_admin()
    if inspection["status"] == STATUS_FLAGGED and not admin:
        raise ValueError(
            "This lot is waiting for an admin's review. An admin can clear it."
        )

    rows = sheet_rows(lot["custom_components"], lot["components_consumed"])
    if not rows:
        raise ValueError("This lot has nothing on its Production Sheet to inspect.")
    items, removed = merge_checklist(
        rows, _load_checks(cur, inspection["id"]), inspection["baseline"]
    )
    attach_remarks(inspection, items, removed)

    # What clearing now would accept. Revised and new rows are already in
    # the sheet's differences; the rest of the unticked ones only an admin
    # may clear without.
    pending = discrepancies(items, removed)
    unticked = [i for i in items if i["state"] == "pending"]
    if admin:
        pending += [
            _with_remark(
                dict(
                    _row_label(i),
                    kind="unchecked",
                    qty=i["qty"],
                    narration=i["narration"],
                ),
                i,
            )
            for i in unticked
        ]
    elif unticked and not pending:
        raise ValueError(
            f"Check every item before clearing the lot ({len(unticked)} left), "
            "or tick Needs admin review."
        )

    acknowledged = None
    if pending:
        token = discrepancy_token(pending)
        if not acknowledge_token or _text(acknowledge_token) != token:
            if acknowledge_token and not admin:
                raise ValueError(
                    "Only an admin can accept Production Sheet changes without re-inspecting."
                )
            if acknowledge_token:
                message = "The list changed while you were deciding. Review it again."
            elif any(p["kind"] != "unchecked" for p in pending):
                message = "The live Production Sheet differs from what was checked."
            else:
                message = f"{len(pending)} item(s) not ticked."
            return build_response(
                True,
                {
                    "cleared": False,
                    "discrepancies": pending,
                    "token": token,
                    "changedAgain": bool(acknowledge_token),
                    "canAcknowledge": admin,
                },
                message,
            )
        if not admin:
            raise ValueError(
                "Only an admin can accept Production Sheet changes without re-inspecting."
            )
        acknowledged = pending

    identity = _identity(cur)
    cur.execute(
        """
        UPDATE erp.lot_inspections
           SET status = %s, cleared_at = NOW(), cleared_by = %s, cleared_by_name = %s,
               cleared_by_role = %s, cleared_sheet = %s, acknowledged = %s, updated_by = %s
         WHERE id = %s
        """,
        (
            STATUS_CLEARED,
            identity["id"],
            identity["name"],
            identity["roleLabel"],
            psycopg2.extras.Json(rows),
            psycopg2.extras.Json(acknowledged) if acknowledged else None,
            identity["id"],
            inspection["id"],
        ),
    )
    process_name = _process_name(cur, lot["process_id"])
    return build_response(
        True,
        {
            "cleared": True,
            "lotNumber": lot["lot_number"],
            "processName": process_name,
            "inspector": identity,
            "acknowledged": acknowledged or [],
        },
        f"Thank you, {identity['name']}. Your lot has been cleared for {process_name}.",
    )
