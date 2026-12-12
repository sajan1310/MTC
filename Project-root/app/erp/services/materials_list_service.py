"""The materials list: everything one contractor's lots on one day need,
added up -- one line per distinct Items Master (Stock) item and one per
distinct Warehouse Pool item -- for the store to print and issue against
(asked 2026-12-12). Read only: it moves nothing.

Which lots
----------
Every lot dated that day and assigned to that contractor (in any case, with
any spacing at the ends, as the Work Order matches them), except Cancelled
lots, which need nothing.

What a lot needs
----------------
Its live Production Sheet, the list its contractor is handed and its
inspector checks: the saved sheet when it has one, else its recorded
consumption (inspection_service.sheet_rows). A row is a Stock item or a
Warehouse Pool item by the rule the inspection checklist uses
(inspection_service._row_source): its recorded component's sourceType, and
for a row the saved sheet added on its own, Items Master first, then the
pool. A row neither knows is listed under "other", never dropped.

Lines
-----
A Stock line is one item in one size with one specification (narration):
Stock counts by item and size, and a different specification is a different
thing to pick. A pool line is one pool item, size and specification in one
bucket colour: the bucket its rows draw on (production_service
._pool_bucket_color), blank for COMMON, which draws on any colour.

Quantities are added in the item's Base Unit, the unit Stock and the
Warehouse Pool count in and the Production Sheet labels its figures with: a
row in another unit (2 Dozen) is converted first, as the inspection's stock
column and the pool's own debit do. A row that cannot be converted stays a
line of its own, in its own unit, rather than being added to the wrong
thing.
"""

from __future__ import annotations

import re

import psycopg2.extras

import database

from . import inspection_service
from . import items_service
from . import units_service
from . import warehouse_service
from .. import date_utils
from ..envelope import build_response
from ..registry import rpc_method

SECTIONS = ("stock", "pool", "other")


def _text(value) -> str:
    return str(value or "").strip()


def _natural(text) -> list:
    """Sorts 8 inch before 20 inch: digits compare as numbers. re.split with
    a group alternates text and digits, so two keys never compare a number
    with text."""
    parts = re.split(r"(\d+)", _text(text).lower())
    return [int(p) if i % 2 else p for i, p in enumerate(parts)]


def _load_lots(cur, day, contractor) -> list[dict]:
    cur.execute(
        """
        SELECT id, lot_number, process_id, output_item_name, product_name, qty,
               assigned_to, COALESCE(NULLIF(btrim(status), ''), 'Pending') AS status,
               custom_components, components_consumed
          FROM erp.production
         WHERE deleted_at IS NULL
           AND production_date = %s
           AND lower(btrim(assigned_to)) = lower(btrim(%s))
           AND lower(COALESCE(NULLIF(btrim(status), ''), 'Pending')) <> 'cancelled'
         ORDER BY id
        """,
        (day, contractor),
    )
    return cur.fetchall()


def _classify(cur, lots_rows, unit_maps) -> list[tuple[str, str]]:
    """Each row's source ("stock", "pool" or "") and, for a pool row, the
    bucket colour it draws on -- in the order of `lots_rows`, a list of
    (lot, row) pairs."""
    recorded: dict = {}
    comps = []
    for lot, row in lots_rows:
        if lot["id"] not in recorded:
            recorded[lot["id"]] = inspection_service._recorded_components(
                lot["components_consumed"]
            )
        comps.append(inspection_service._component_for(recorded[lot["id"]], row))

    def in_items(row) -> bool:
        name, size = inspection_service._photo_key(row)
        return f"{name}|{size}" in unit_maps["items"]

    unknown = [
        row["itemName"]
        for (_lot, row), comp in zip(lots_rows, comps)
        if comp is None and not in_items(row)
    ]
    in_pool = warehouse_service.pool_item_names(cur, unknown) if unknown else {}
    out = []
    for (_lot, row), comp in zip(lots_rows, comps):
        source = inspection_service._row_source(
            comp, in_items(row), row["itemName"].lower() in in_pool
        )
        color = (
            inspection_service._pool_row_color(comp, row) if source == "pool" else ""
        )
        out.append((source, color))
    return out


def _in_base_unit(row, source, unit_maps) -> tuple[float, str]:
    """The row's quantity and the unit it is then in: the item's Base Unit
    whenever it can be. A pool item's unit is its name's alone, the way the
    pool converts it (warehouse_service.pool_component_qty)."""
    name = row["itemName"]
    size = row["size"] if source != "pool" else ""
    key = f"{name.lower()}|{size.lower()}"
    known = key in unit_maps["items"]
    info = items_service.lookup_item_unit_info(unit_maps["items"], name, size)
    unit = _text(row.get("unit"))
    qty = float(row.get("qty") or 0)
    if not unit:
        # A saved sheet's row: its figure is already in the Base Unit.
        return qty, info["baseUnit"] if known else ""
    if not known and source == "":
        return qty, unit
    try:
        return (
            units_service.convert_qty_to_base_unit(qty, unit, info, unit_maps["units"]),
            info["baseUnit"],
        )
    except ValueError:
        return qty, unit


def build_list(cur, lots) -> dict:
    """The lines of `lots` by section, each sorted by item, size, colour and
    specification. Pure apart from the master reads."""
    unit_maps = {
        "items": items_service.get_item_unit_info_map(cur),
        "units": units_service.get_units_map(cur),
    }
    lots_rows = [
        (lot, row)
        for lot in lots
        for row in inspection_service.sheet_rows(
            lot["custom_components"], lot["components_consumed"]
        )
    ]
    lines: dict = {}
    for (lot, row), (source, color) in zip(
        lots_rows, _classify(cur, lots_rows, unit_maps)
    ):
        section = source or "other"
        qty, unit = _in_base_unit(row, source, unit_maps)
        key = (
            section,
            row["itemName"].lower(),
            row["size"].lower(),
            color.lower(),
            row["narration"].lower(),
            unit.lower(),
        )
        line = lines.get(key)
        if line is None:
            line = lines[key] = {
                "itemName": row["itemName"],
                "size": row["size"],
                "color": color,
                "narration": row["narration"],
                "qty": 0.0,
                "unit": unit,
                "lots": [],
            }
        line["qty"] += qty
        if lot["lot_number"] and lot["lot_number"] not in line["lots"]:
            line["lots"].append(lot["lot_number"])

    out = {section: [] for section in SECTIONS}
    for (section, *_rest), line in lines.items():
        line["qty"] = round(line["qty"], 4)
        out[section].append(line)
    for section in SECTIONS:
        out[section].sort(
            key=lambda x: (
                _natural(x["itemName"]),
                _natural(x["size"]),
                _natural(x["color"]),
                _natural(x["narration"]),
            )
        )
    return out


@rpc_method("getMaterialsList")
def get_materials_list(date, contractor):
    """One contractor's materials for one day: {date, dateDisplay,
    contractor, lots, stock, pool, other}. No lots is not an error: `lots`
    comes back empty and the screen says so."""
    day = date_utils.to_safe_date(date)
    if day is None:
        raise ValueError("Pick the date of the production lots.")
    who = _text(contractor)
    if not who:
        raise ValueError("Pick a contractor.")

    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        lots = _load_lots(cur, day, who)
        names = inspection_service._process_names(cur) if lots else {}
        lines = build_list(cur, lots) if lots else {s: [] for s in SECTIONS}

    return build_response(
        True,
        {
            "date": date_utils.to_iso_string(day),
            "dateDisplay": date_utils.to_display_string(day) or "",
            # As the lots spell it: the box may have been typed in any case.
            "contractor": _text(lots[0]["assigned_to"]) if lots else who,
            "lots": [
                {
                    "rowIdx": lot["id"],
                    "lotNumber": lot["lot_number"] or "",
                    "processName": names.get(_text(lot["process_id"]).lower())
                    or _text(lot["process_id"]),
                    "outputItemName": lot["output_item_name"]
                    or lot["product_name"]
                    or "",
                    "qty": float(lot["qty"] or 0),
                    "status": lot["status"],
                }
                for lot in lots
            ],
            **lines,
        },
    )
