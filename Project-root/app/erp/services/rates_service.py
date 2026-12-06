"""Item rates: what each vendor charges for an item, for the phone and
tablet's Rates screen (asked 2026-12-06, for Admin and Super Admin: find an
item's rate, and compare its vendors).

Three sources, the same three the PO and Bill forms suggest a rate from
(mobile.js MApp.PurchaseHints, po.js, bill.js):

- every goods line in the Bill Ledger: what was paid;
- every PO line: what was agreed;
- the vendor rates on the item in Items Master: the vendor's quote.

A vendor's place in the comparison is set by its LATEST PURCHASE, its newest
bill or PO line for the item, whichever is newer (the owner's choice,
2026-12-06). Its Items Master rate is shown beside that but never decides.
A vendor known only from Items Master is listed after those with purchases.

Rates are compared per the item's Base Unit, measured against today's Units
and Items Master (units_service.rate_per_base_unit_now, the figure the forms
fill a rate from). They are shown per the unit the item is bought in, its
Purchase Unit, so rim spokes read Rs 94 a Gross rather than Rs 0.65 a piece.
Every rate is before GST, as every rate in the ERP is.

Left out:

- Labor bill lines: the charge for job work on a process, not the price of
  the item.
- A bill line at exactly Rs 1: the owner's way of entering goods that came
  without a rate, or a branch transfer (ruling of 2026-10-31). It is not a
  price, and would always read as the cheapest. Nor an Items Master rate of
  exactly Rs 1: saving such a bill files it there as the vendor's rate
  (items_service._auto_extract_item).
- A cancelled PO: nothing was bought on it.

Each purchase carries its document's date and the date it was entered in the
ERP (asked 2026-12-06). An Items Master rate has no date of its own, so it
carries the date its item was last saved.

Admin and Super Admin only (roles={"admin"}; has_role lets super_admin
through), and nothing here is written.
"""

from __future__ import annotations

from collections import defaultdict

import psycopg2.extras

import database
from . import items_service
from . import units_service
from .. import config_maps
from .. import date_utils
from ..envelope import build_response
from ..registry import rpc_method

# A bill line at this price enters stock without one (see the module doc).
_STOCK_ENTRY_PRICE = 1
_MIN_RATE = items_service.MIN_VENDOR_RATE

_MASTER_SQL = """
    SELECT i.item_name, i.size, i.narration, i.updated_at::date AS saved_on,
           v.vendor, v.rate
      FROM erp.items i
      LEFT JOIN erp.item_vendors v
             ON v.item_id = i.id AND v.rate >= %s AND v.rate <> %s
     WHERE i.deleted_at IS NULL
"""

# created_at::date is the day in DB_TIMEZONE, which database.py pins every
# session to.
_BILL_SQL = """
    SELECT l.id AS line_id, h.bill_number AS number, h.vendor,
           h.bill_date AS doc_date, h.created_at::date AS entered_on,
           l.item_name, l.size, l.narration, l.qty, l.unit, l.price
      FROM erp.bill_lines l
      JOIN erp.bill_headers h ON h.id = l.header_id
     WHERE h.deleted_at IS NULL
       AND l.bill_type <> 'LABOR'
       AND l.price >= %s
       AND l.price <> %s
"""

# A PO saved without a date is dated the day it was entered.
_PO_SQL = """
    SELECT l.id AS line_id, h.po_number AS number, h.vendor,
           COALESCE(h.po_date, h.created_at::date) AS doc_date,
           h.created_at::date AS entered_on,
           l.item_name, l.size, l.narration, l.qty, l.unit, l.price
      FROM erp.po_lines l
      JOIN erp.po_headers h ON h.id = l.header_id
     WHERE h.deleted_at IS NULL
       AND COALESCE(h.closed_as, '') <> %s
       AND l.price >= %s
"""


def _key(*parts) -> str:
    return "|".join(str(p or "").strip().lower() for p in parts)


def _display_unit(info: dict, units_map: dict) -> tuple[str, float]:
    """The unit an item's rates are shown in, and how many Base Units make
    one: its Purchase Unit when the Units master knows it, else its Base
    Unit. An unknown unit converts at 1 everywhere in the ERP, which would
    show a rate per piece labelled per Gross."""
    base_unit = info.get("baseUnit") or "Pcs"
    purchase_unit = info.get("purchaseUnit") or base_unit
    if _key(purchase_unit) != _key(base_unit) and _key(purchase_unit) in units_map:
        try:
            per = units_service.convert_qty_to_base_unit(
                1, purchase_unit, info, units_map
            )
        except ValueError:
            per = 0
        if per > 0:
            return purchase_unit, float(per)
    return base_unit, 1.0


def _purchase(source: str, row, info: dict, per_unit: float, units_map: dict) -> dict:
    price = float(row["price"] or 0)
    per_base = units_service.rate_per_base_unit_now(
        price, row["unit"] or "", info, units_map
    )
    doc_iso = date_utils.to_iso_string(row["doc_date"]) or ""
    entered_iso = date_utils.to_iso_string(row["entered_on"]) or ""
    return {
        "source": source,
        "number": str(row["number"] or "").strip(),
        "vendor": str(row["vendor"] or "").strip(),
        "date": date_utils.to_display_string(row["doc_date"]) or "",
        "dateIso": doc_iso,
        "enteredOn": date_utils.to_display_string(row["entered_on"]) or "",
        "enteredIso": entered_iso,
        "narration": str(row["narration"] or "").strip(),
        "qty": float(row["qty"] or 0),
        "unit": str(row["unit"] or "").strip(),
        # As entered on the line, in its own unit.
        "price": price,
        # Per the item's display unit, and per its Base Unit.
        "rate": round(per_base * per_unit, 4),
        "ratePerBaseUnit": round(per_base, 6),
        # Newest first: by its date, then when it was entered, a bill before
        # a PO of the same day (the bill is what was paid), then entry order.
        "_order": (doc_iso, entered_iso, 1 if source == "bill" else 0, row["line_id"]),
        # The item as this line spells it, for one Items Master doesn't hold.
        "_item": (str(row["item_name"] or "").strip(), str(row["size"] or "").strip()),
    }


def _change_pct(new: dict, old: dict | None):
    if not old or not old["ratePerBaseUnit"]:
        return None
    return round(
        (new["ratePerBaseUnit"] - old["ratePerBaseUnit"])
        / old["ratePerBaseUnit"]
        * 100,
        1,
    )


def _build_items(master_rows, bill_rows, po_rows, unit_map, units_map) -> list:
    names: dict = {}  # item key -> (name, size, narration) as Items Master spells them
    saved_on: dict = {}
    quotes: dict = defaultdict(
        dict
    )  # item key -> vendor key -> (vendor, rate as quoted)
    for row in master_rows:
        key = _key(row["item_name"], row["size"])
        names.setdefault(
            key, (row["item_name"], row["size"] or "", row["narration"] or "")
        )
        saved_on[key] = row["saved_on"]
        if row["vendor"] and str(row["vendor"]).strip():
            vendor = str(row["vendor"]).strip()
            quotes[key][_key(vendor)] = (vendor, float(row["rate"]))

    infos: dict = {}

    def info_for(key, name, size):
        if key not in infos:
            info = items_service.lookup_item_unit_info(unit_map, name, size)
            infos[key] = (info, *_display_unit(info, units_map))
        return infos[key]

    purchases: dict = defaultdict(list)
    for source, rows in (("bill", bill_rows), ("po", po_rows)):
        for row in rows:
            key = _key(row["item_name"], row["size"])
            info, _unit, per_unit = info_for(key, row["item_name"], row["size"])
            purchases[key].append(_purchase(source, row, info, per_unit, units_map))

    items = []
    for key in set(purchases) | set(quotes):
        bought = sorted(purchases.get(key, []), key=lambda p: p["_order"], reverse=True)
        if key in names:
            name, size, narration = names[key]
        else:
            # Bought, but no longer (or never) in Items Master: spelt as on
            # its newest line.
            name, size = bought[0]["_item"]
            narration = bought[0]["narration"]
        info, unit, per_unit = info_for(key, name, size)

        by_vendor: dict = {}
        for index, purchase in enumerate(bought):
            by_vendor.setdefault(_key(purchase["vendor"]), []).append(index)

        vendors = []
        for vkey, indexes in by_vendor.items():
            latest = bought[indexes[0]]
            previous = bought[indexes[1]] if len(indexes) > 1 else None
            vendors.append(
                {
                    "vendor": latest["vendor"],
                    "latest": indexes[0],
                    "previous": indexes[1] if len(indexes) > 1 else None,
                    "purchaseCount": len(indexes),
                    "changePct": _change_pct(latest, previous),
                }
            )
        quoted = quotes.get(key, {})
        for vendor_row in vendors:
            vendor_row.update(
                _quote(
                    quoted.get(_key(vendor_row["vendor"])), info, per_unit, units_map
                )
            )
        for vkey, quote in quoted.items():
            if vkey not in by_vendor:
                vendors.append(
                    {
                        "vendor": quote[0],
                        "latest": None,
                        "previous": None,
                        "purchaseCount": 0,
                        "changePct": None,
                        **_quote(quote, info, per_unit, units_map),
                    }
                )

        def vendor_order(v):
            if v["latest"] is not None:
                return (0, bought[v["latest"]]["ratePerBaseUnit"], v["vendor"].lower())
            return (1, v["masterRatePerBaseUnit"], v["vendor"].lower())

        vendors.sort(key=vendor_order)
        cheapest = vendors[0] if vendors and vendors[0]["latest"] is not None else None
        last = bought[0] if bought else None
        last_vendor = next((v for v in vendors if last and v["latest"] == 0), None)

        for purchase in bought:
            purchase.pop("_order")
            purchase.pop("_item")
        items.append(
            {
                "name": name,
                "size": size,
                "narration": narration,
                "unit": unit,
                "baseUnit": info.get("baseUnit") or "Pcs",
                "basePerUnit": per_unit,
                "vendors": vendors,
                "purchases": bought,
                "vendorNames": ", ".join(v["vendor"] for v in vendors),
                "lowestRate": bought[cheapest["latest"]]["rate"] if cheapest else None,
                "lowestVendor": cheapest["vendor"] if cheapest else "",
                "lowestQuoteRate": None if cheapest else vendors[0]["masterRate"],
                "lastPurchaseIso": last["dateIso"] if last else "",
                "lastChangePct": last_vendor["changePct"] if last_vendor else None,
                "masterSavedOn": date_utils.to_display_string(saved_on.get(key)) or "",
            }
        )

    # Most recently bought first; items only quoted after them, by name.
    items.sort(key=lambda i: (i["name"].lower(), i["size"].lower()))
    items.sort(key=lambda i: i["lastPurchaseIso"], reverse=True)
    return items


def _quote(quote, info: dict, per_unit: float, units_map: dict) -> dict:
    """A vendor's Items Master rate, held per the item's Purchase Unit."""
    if not quote:
        return {"masterRate": None, "masterRatePerBaseUnit": None}
    per_base = units_service.rate_per_base_unit_now(
        quote[1],
        info.get("purchaseUnit") or info.get("baseUnit") or "Pcs",
        info,
        units_map,
    )
    return {
        "masterRate": round(per_base * per_unit, 4),
        "masterRatePerBaseUnit": round(per_base, 6),
    }


@rpc_method("getItemRates", roles=frozenset({"admin"}))
def get_item_rates():
    """Every item with a rate on record: its vendors, cheapest latest
    purchase first, and its purchases, newest first. A vendor row's `latest`
    and `previous` are positions in the item's `purchases`."""
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        units_map = units_service.get_units_map(cur)
        unit_map = items_service.get_item_unit_info_map(cur)
        cur.execute(_MASTER_SQL, (_MIN_RATE, _STOCK_ENTRY_PRICE))
        master_rows = cur.fetchall()
        cur.execute(_BILL_SQL, (_MIN_RATE, _STOCK_ENTRY_PRICE))
        bill_rows = cur.fetchall()
        cur.execute(_PO_SQL, (config_maps.PO_STATUS["CANCELLED"], _MIN_RATE))
        po_rows = cur.fetchall()
    items = _build_items(master_rows, bill_rows, po_rows, unit_map, units_map)
    return build_response(True, {"items": items})
