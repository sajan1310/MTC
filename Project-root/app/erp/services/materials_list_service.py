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
A line is one item in one size with one specification (narration), for one
of the lots' colours (`color`): Stock counts by item and size, a different
specification is a different thing to pick, and the page prints coloured
items as a matrix with a column per colour, as the Production Sheet's
Per-Color Components do (asked 2026-12-12). The colour is the sheet row's
own (inspection_service._color_key): its colour group, blank for COMMON,
which every colour of the lot shares. A pool line is also one bucket
(`bucket`): the bucket its rows draw on (production_service
._pool_bucket_color), blank for COMMON, which draws on any colour. Each row
takes the bucket of its own component, so a lot drawing one item from three
buckets lists three lines (inspection_service._component_for).

The specification is Items Master's, as the Production Sheet shows it
(production.js _resolveDisplayNarration): a lot keeps a copy from the day it
was logged, and lots logged before the item's narration changed printed the
old text, and one item as two lines. Only an item Items Master does not know
(a pool item) keeps the lot's own.

Quantities are added in the item's Base Unit, the unit Stock counts in and
the Production Sheet labels its figures with, and a pool item's in pieces,
the unit the Warehouse Pool counts in (items_service.pool_unit_info): a row
in another unit (2 Dozen) is converted first, as the inspection's stock
column and the pool's own debit do. A row that cannot be converted stays a
line of its own, in its own unit, rather than being added to the wrong
thing.

Matrix rows
-----------
A coloured line also says which matrix row it prints in (`row`) and what is
written under its quantity (`tag`), so both shells print the same page. The
Production Sheet folds one item's colour variants into one row: "Seat
White" in the Blue column and "Seat Black" in the Red one print as one
"Seat" row, tagged "White" and "Black" (_mergeRowsByColorStrippedName, with
Color Master's words). Here too, when no colour of the row would then hold
two different items; otherwise each item keeps a row of its own. A pool
line's tag is its bucket, as on that sheet.
"""

from __future__ import annotations

import re

import psycopg2.extras

import database

from . import inspection_service
from . import items_service
from . import process_service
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


# ── Matrix rows: an item's colour variants on one row ────────────────────
# Python copies of production.js's (and mobile.js MApp.SheetGrouping's)
# _colorMasterVocabulary, _stripAllColorTokens and _cellItemTag, so a row
# reads as it does on the Production Sheet.

_WORD_SPLIT = re.compile(r"([^a-z0-9]+)", re.IGNORECASE)
_JOINER = re.compile(r"[-_]")


def _vocabulary(color_names) -> tuple[set, list]:
    """Color Master as words (one-word names) and phrases (longer names,
    longest first, so "Sky Blue" goes before "Blue" could)."""
    words: set = set()
    phrases: list = []
    for name in color_names:
        tokens = [
            t.lower() for t in re.split(r"[^a-z0-9]+", _text(name), flags=re.I) if t
        ]
        if len(tokens) == 1:
            words.add(tokens[0])
        elif tokens:
            phrases.append(tokens)
    phrases.sort(key=len, reverse=True)
    return words, phrases


def _tokens(text) -> list[tuple[str, str]]:
    """Each word with the separator after it, as the sheet splits a name."""
    parts = [p for p in _WORD_SPLIT.split(text) if p != ""]
    return [
        (parts[i], parts[i + 1] if i + 1 < len(parts) else "")
        for i in range(0, len(parts), 2)
    ]


def _join(kept: list[tuple[str, str]], points: bool = False) -> str:
    """`points`: a point or a slash between two words stays, as the strip
    keeps it ("MEGWHEEL-2.80", not "MEGWHEEL-2 80"); a tag still joins on
    hyphens alone, as _cellItemTag does."""
    out = ""
    for i, (word, _sep) in enumerate(kept):
        if i == 0:
            out = word
            continue
        sep = kept[i - 1][1]
        if _JOINER.fullmatch(sep):
            out += "-" + word
        elif points and sep in (".", "/"):
            out += sep + word
        else:
            out += " " + word
    return out.strip()


def _strip_colours(item_name, vocab) -> str:
    """The name without its Color Master words; the name itself when that
    would leave nothing."""
    raw = _text(item_name)
    words, phrases = vocab
    if not raw or (not words and not phrases):
        return raw
    tokens = _tokens(raw)
    lower = [word.lower() for word, _sep in tokens]
    drop = [False] * len(tokens)
    for phrase in phrases:
        for i in range(len(tokens) - len(phrase) + 1):
            if any(drop[i : i + len(phrase)]):
                continue
            if lower[i : i + len(phrase)] == phrase:
                for k in range(len(phrase)):
                    drop[i + k] = True
    kept = [
        tok
        for tok, gone, low in zip(tokens, drop, lower)
        if not gone and low not in words
    ]
    return _join(kept, points=True) or raw


def _cell_tag(row_label, item_name) -> str:
    """The words of `item_name` its row's label does not already say: what
    tells this cell's item apart ("White" under a "Seat" row)."""
    label = {
        t.lower() for t in re.split(r"[^a-z0-9]+", _text(row_label), flags=re.I) if t
    }
    segments: list[str] = []
    run: list[tuple[str, str]] = []
    for word, sep in _tokens(_text(item_name)):
        if word.lower() in label:
            if run:
                segments.append(_join(run))
                run = []
            continue
        run.append((word, sep))
    if run:
        segments.append(_join(run))
    return " ".join(segments)


def _fold(lines, vocab) -> None:
    """Gives every line its `row` and `tag` (see "Matrix rows" above). A
    line every colour shares prints in a plain list: its row is its name
    and it has no tag."""
    groups: dict = {}
    for line in lines:
        line["row"], line["tag"] = line["itemName"], ""
        if not line["color"]:
            continue
        residue = _strip_colours(line["itemName"], vocab)
        key = (
            re.sub(r"[\s\-_]+", " ", residue).strip().lower(),
            line["size"].lower(),
            line["narration"].lower(),
        )
        groups.setdefault(key, (residue, []))[1].append(line)

    for residue, members in groups.values():
        names = {m["itemName"].lower() for m in members}
        held: dict = {}
        for m in members:
            held.setdefault(m["color"].lower(), set()).add(
                (m["itemName"].lower(), m["bucket"].lower())
            )
        folds = len(names) > 1 and all(len(ids) == 1 for ids in held.values())
        for m in members:
            if folds:
                m["row"] = residue
            m["tag"] = m["bucket"] or _cell_tag(m["row"], m["itemName"])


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
    bucket it draws on -- in the order of `lots_rows`, a list of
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
        bucket = (
            inspection_service._pool_row_color(comp, row) if source == "pool" else ""
        )
        out.append((source, bucket))
    return out


def _in_base_unit(row, source, unit_maps) -> tuple[float, str]:
    """The row's quantity and the unit it is then in: the item's Base Unit
    whenever it can be, or pieces for a pool item (items_service.
    pool_unit_info). A pool row is in pieces with or without a unit: one
    lot's "Pcs" beside another's blank split one bucket into two lines."""
    name = row["itemName"]
    unit = _text(row.get("unit"))
    qty = float(row.get("qty") or 0)
    if source == "pool":
        if not unit:
            return qty, "Pcs"
        info = items_service.pool_unit_info(
            unit_maps["items"], unit_maps["units"], name
        )
    else:
        size = row["size"]
        known = f"{name.lower()}|{size.lower()}" in unit_maps["items"]
        info = items_service.lookup_item_unit_info(unit_maps["items"], name, size)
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
    """The lines of `lots` by section, each sorted by matrix row, size,
    specification, colour and bucket -- which for a line every colour shares
    is its own item name. Pure apart from the master reads."""
    unit_maps = {
        "items": items_service.get_item_unit_info_map(cur),
        "units": units_service.get_units_map(cur),
    }
    master = items_service.get_item_master_refresh_map(cur)
    lots_rows = [
        (lot, row)
        for lot in lots
        for row in inspection_service.sheet_rows(
            lot["custom_components"], lot["components_consumed"]
        )
    ]
    lines: dict = {}
    for (lot, row), (source, bucket) in zip(
        lots_rows, _classify(cur, lots_rows, unit_maps)
    ):
        section = source or "other"
        qty, unit = _in_base_unit(row, source, unit_maps)
        known = master.get(f"{row['itemName'].lower()}|{row['size'].lower()}")
        narration = known["narration"] if known else row["narration"]
        key = (
            section,
            row["itemName"].lower(),
            row["size"].lower(),
            row["color"].lower(),
            bucket.lower(),
            narration.lower(),
            unit.lower(),
        )
        line = lines.get(key)
        if line is None:
            line = lines[key] = {
                "itemName": row["itemName"],
                "size": row["size"],
                "color": row["color"],
                "bucket": bucket,
                "narration": narration,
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
    vocab = (
        _vocabulary(process_service._get_color_master_names(cur))
        if any(line["color"] for line in lines.values())
        else (set(), [])
    )
    for section in SECTIONS:
        _fold(out[section], vocab)
        out[section].sort(
            key=lambda x: (
                _natural(x["row"]),
                _natural(x["size"]),
                _natural(x["narration"]),
                _natural(x["color"]),
                _natural(x["bucket"]),
                _natural(x["itemName"]),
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
