"""Bill Ledger, ported from Apps_Script/module_bill.js.

A real structural difference from PO Tracker: PO_NUMBER is line-level here
(one bill can combine items fulfilling several different POs, or 'DIRECT'
for non-PO purchases), and the header's identity key is (vendor,
bill_number) -- the same bill number can legitimately recur across
different vendors, so bill_number alone isn't unique.

_buildPoLineKey/_aggregateBilledBaseQtyByPo live here (matching the
source's own module boundary -- module_bill.js defines them, module_po.js
just calls them) and are what unblock po_service.py's real PO status
derivation this round, replacing its Phase 2b stub.

Deliberately not ported: _ensureBillSheetColumns (GAS self-healing legacy-
column migration -- the Postgres schema has every column from day one) and
MIN_LINE_ITEM_AMOUNT (declared in the source but never actually used
anywhere -- dead code).
"""

from __future__ import annotations

import json

import psycopg2.extras

import database
from . import edit_guard
from . import items_service
from . import process_service
from . import units_service
from . import vendors_service
from . import warehouse_service
from .current_user import get_current_user_id
from .. import date_utils
from ..envelope import build_response
from ..registry import rpc_method

# Below this rate, a line contributes nothing to item/rate-history
# auto-extraction (but the line itself still saves normally) -- matches
# module_vendors.js's autoExtractFromPoOrBill exactly (same threshold
# po_service.py uses for PO lines).
_MIN_VENDOR_RATE = 0.01


def _compute_line_totals(qty: float, price: float, gst_rate_pct: float) -> dict:
    subtotal = qty * price
    gst_amount = subtotal * (gst_rate_pct / 100)
    line_total = subtotal + gst_amount
    return {
        "subtotal": round(subtotal, 2),
        "gstAmount": round(gst_amount, 2),
        "lineTotal": round(line_total, 2),
    }


def _build_po_line_key(po_number, name, size, narration) -> str:
    """The ONE canonical key for aggregating/looking up billed quantity
    against a PO line -- every caller (po_service._attach_po_status today;
    suggestPoAllocations/dashboard KPIs in later rounds) MUST derive an
    identical key for the same (PO, item, size, narration), so this lives
    in exactly one place, not re-built per caller.
    """

    def part(v) -> str:
        return str(v if v is not None else "").strip().lower()

    return f"{part(po_number)}|{part(name)}|{part(size)}|{part(narration)}"


# The SQL form of _build_po_line_key + the fold that followed it (PERF-006).
#
# This used to transfer EVERY bill line in the ledger and reduce it to a dict
# in Python. It is called from po_service._attach_po_status (so: every PO
# ledger load) and from the dashboard's Open PO summary -- and the dashboard
# is the landing page, on a 5-minute auto-refresh. Profiled at 271ms per call
# against five years of volume, it was the largest single cost left in
# getDashboardData once the production reads were fixed.
#
# The key must stay byte-identical to _build_po_line_key's, since po_service
# looks up this dict with keys built by that function:
#     f"{part(po)}|{part(name)}|{part(size)}|{part(narration)}"
#   where part(v) = str(v if v is not None else "").strip().lower()
# btrim() trims spaces where Python's str.strip() trims all whitespace; these
# columns come from web form input, so a leading tab is not a case that
# occurs, and if one ever did it would form its own key rather than corrupt a
# total -- the same trade-off dashboard_service's own SQL constants document.
_BILLED_BY_PO_SQL = """
    WITH billed AS (
        SELECT lower(btrim(l.po_number))                AS po,
               lower(btrim(COALESCE(l.item_name, '')))  AS name,
               lower(btrim(COALESCE(l.size, '')))       AS size,
               lower(btrim(COALESCE(l.narration, '')))  AS nar,
               SUM(l.base_qty)                          AS billed,
               -- One in the fourth decimal of the unit each line is in.
               SUM(0.0001 * l.base_qty / NULLIF(l.qty, 0)) AS rounding
        FROM erp.bill_lines l
        JOIN erp.bill_headers h ON h.id = l.header_id
        WHERE h.deleted_at IS NULL
          -- A blank or DIRECT PO number is not fulfilling any PO.
          AND btrim(COALESCE(l.po_number, '')) <> ''
          AND upper(btrim(l.po_number)) <> 'DIRECT'
          -- The bill being edited, when a match is asked for while editing
          -- it (NULL otherwise, which excludes nothing).
          AND h.id IS DISTINCT FROM %(exclude_header_id)s
        GROUP BY 1, 2, 3, 4
    ),
    po_line AS (
        SELECT DISTINCT
               lower(btrim(h.po_number))                 AS po,
               lower(btrim(COALESCE(pl.item_name, '')))  AS name,
               lower(btrim(COALESCE(pl.size, '')))       AS size,
               lower(btrim(COALESCE(pl.narration, '')))  AS nar
        FROM erp.po_lines pl
        JOIN erp.po_headers h ON h.id = pl.header_id
        WHERE h.deleted_at IS NULL
    ),
    -- A PO that orders an item+size on exactly ONE line. Only these are
    -- safe to fall back to: where a PO has two lines for one item+size
    -- that differ only by narration, the narration is doing real work
    -- (PO 1186 orders two different cartons that way) and a bill has to
    -- name the right one.
    only_line AS (
        SELECT po, name, size, min(nar) AS nar
        FROM po_line
        GROUP BY po, name, size
        HAVING count(*) = 1
    )
    SELECT b.po || '|' || b.name || '|' || b.size || '|' ||
           CASE
               WHEN EXISTS (SELECT 1 FROM po_line p
                            WHERE p.po = b.po AND p.name = b.name
                              AND p.size = b.size AND p.nar = b.nar)
                   THEN b.nar
               ELSE COALESCE((SELECT o.nar FROM only_line o
                              WHERE o.po = b.po AND o.name = b.name
                                AND o.size = b.size),
                             b.nar)
           END                                          AS po_line_key,
           SUM(b.billed)                                AS billed,
           SUM(b.rounding)                              AS rounding
    FROM billed b
    GROUP BY 1
"""


def _aggregate_billed_base_qty_by_po(cur, exclude_header_id=None) -> dict:
    """Sums already-billed base quantity per PO LINE across the entire Bill
    Ledger, keyed by that line's _build_po_line_key. Lines with a blank or
    'DIRECT' PO number aren't fulfilling any PO, so they're excluded.

    Each value is (billed, rounding): what was billed, and how far that can
    be from what was meant. A bill split between POs is split to four
    decimals of its own unit, and 8.3333 Dozen of an order for 100 pieces is
    99.9996 of them -- see po_service._billed_base_by_line.

    A bill line is matched to a PO line on PO number + item + size +
    narration. Where that exact line does not exist, it falls back to the
    PO's only line for that item + size -- and only when there is exactly
    one. Narration is free text that drifts between raising a PO and
    entering its bill (the PO says "", the bill says "SAREE GUARD"), and
    required as a hard key it left 170 bill lines on the live data
    connected to no order: the goods arrived, and ~140,000 base units read
    as still owed. Across 389 PO lines grouped by PO + item + size,
    narration was the only thing separating two lines in exactly ONE case,
    and the only-one-line rule leaves that case strict.

    Because the result is keyed to PO lines rather than to whatever the
    bill said, every caller that looks up by a PO line's own key -- PO
    status, bill suggestions, the dashboard's Open POs -- gets the fallback
    without changing how it looks anything up.

    Aggregated by the database -- see _BILLED_BY_PO_SQL for why, and for the
    exact correspondence with _build_po_line_key.

    `exclude_header_id` leaves one bill out: the one being edited, whose own
    earlier quantities would otherwise read as already received against
    the very PO it is being matched to again.
    """
    cur.execute(_BILLED_BY_PO_SQL, {"exclude_header_id": exclude_header_id})
    return {
        row["po_line_key"]: (float(row["billed"] or 0), float(row["rounding"] or 0))
        for row in cur.fetchall()
    }


def _assert_po_links_are_live(cur, vendor, items, default_po_number) -> None:
    """Every bill line names a live PO from this bill's own vendor, or is
    Direct. Refuses the save otherwise, before anything is written.

    Nothing checked this, and on the live data 116 bill lines already name a
    PO that is not there: 88 point at a PO number that never existed and 28
    at one that was deleted. A bill line linked to a dead PO fulfils
    nothing -- the goods arrive and every PO, pending and ledger figure
    carries on as though they hadn't -- and it does so silently, because
    the link LOOKS fine on the bill.

    Direct is left alone: it is a deliberate choice on the bill form (a
    purchase made without a PO), and nearly half of all bill lines use it.

    This also refuses a line linked to ANOTHER vendor's PO. There are none
    today, which is exactly why it can be a hard rule: a bill from one
    supplier closing out an order placed with another is never what
    happened.

    It will stop an old bill that still names a deleted PO from being
    re-saved until that line is marked Direct or linked to an open PO.
    That is intended -- it is the moment the line gets put right, and the
    message says how.
    """
    wanted = {}
    for item in items or []:
        po = (
            str(item.get("po") or item.get("poNumber") or "").strip()
            or default_po_number
        )
        if po and po.upper() != "DIRECT":
            wanted.setdefault(po.lower(), po)
    if not wanted:
        return

    cur.execute(
        """
        SELECT lower(po_number) AS key, po_number, vendor, deleted_at IS NOT NULL AS deleted
        FROM erp.po_headers
        WHERE lower(po_number) = ANY(%s)
        """,
        (list(wanted),),
    )
    rows = cur.fetchall()
    live = {r["key"]: r for r in rows if not r["deleted"]}
    deleted = {r["key"] for r in rows if r["deleted"]}

    this_vendor = str(vendor or "").strip().lower()
    for key, shown in wanted.items():
        if key in live:
            po_vendor = str(live[key]["vendor"] or "").strip()
            if po_vendor.lower() != this_vendor:
                raise ValueError(
                    f"PO #{shown} was placed with {po_vendor}, not {vendor}. "
                    "Link this line to one of this vendor's POs, or mark it Direct."
                )
            continue
        if key in deleted:
            raise ValueError(
                f"PO #{shown} has been deleted. Mark the lines against it Direct, "
                "or link them to an open PO."
            )
        raise ValueError(
            f"There is no PO #{shown}. Mark the lines against it Direct, "
            "or link them to an open PO."
        )


def _resolve_po_item(po, po_num, bill_item):
    """The PO line a bill line is billed against -- the same rule
    _BILLED_BY_PO_SQL applies, in Python for the one caller that starts
    from a bill line rather than a PO line.

    Exact match on item + size + narration first. Failing that, the PO's
    only line for that item + size, and only if it has exactly one: two
    lines that differ only by narration are two different things ordered,
    and guessing between them would bill the wrong one.
    """

    def part(v) -> str:
        return str(v if v is not None else "").strip().lower()

    name, size = part(bill_item.get("name")), part(bill_item.get("size"))
    narration = part(bill_item.get("narration"))
    same_item = [
        pi
        for pi in po["items"]
        if part(pi["name"]) == name and part(pi["size"]) == size
    ]
    exact = [pi for pi in same_item if part(pi["narration"]) == narration]
    if exact:
        return exact[0]
    narrations = {part(pi["narration"]) for pi in same_item}
    return same_item[0] if len(narrations) == 1 else None


def _find_vendor_id(cur, name: str):
    cur.execute(
        "SELECT id FROM erp.vendors WHERE lower(vendor_name) = lower(%s) AND deleted_at IS NULL",
        (name,),
    )
    row = cur.fetchone()
    return row["id"] if row else None


def _find_item_id(cur, name: str, size: str):
    cur.execute(
        "SELECT id FROM erp.items WHERE lower(item_name) = lower(%s) AND lower(size) = lower(%s) AND deleted_at IS NULL",
        (name, size),
    )
    row = cur.fetchone()
    return row["id"] if row else None


def find_live_bill_id(cur, vendor, bill_number):
    """A live bill's header id by its identity -- vendor + bill number, case
    blind, as save_bill finds the bill it edits -- or None."""
    vendor, bill_number = str(vendor or "").strip(), str(bill_number or "").strip()
    if not vendor or not bill_number:
        return None
    cur.execute(
        "SELECT id FROM erp.bill_headers WHERE lower(vendor) = lower(%s) AND lower(bill_number) = lower(%s) AND deleted_at IS NULL",
        (vendor, bill_number),
    )
    row = cur.fetchone()
    return row["id"] if row else None


def _open_lines_elsewhere(pos, po, po_item) -> list:
    """(PO, line) pairs on the same vendor's OTHER POs still waiting for this
    item + size, oldest PO first."""

    def part(v) -> str:
        return str(v if v is not None else "").strip().lower()

    found = [
        (other, line)
        for other in pos
        if other is not po and part(other["vendor"]) == part(po["vendor"])
        for line in other["items"]
        if part(line["name"]) == part(po_item["name"])
        and part(line["size"]) == part(po_item["size"])
        and line["pendingQty"] > 0.0001
    ]
    return sorted(found, key=lambda pair: pair[0]["poDateRaw"] or "")


def _compute_bill_overage_warnings(cur, items: list) -> list[str]:
    """Advisory, non-blocking check run after a bill has been saved: for
    every bill line linked to a real PO (not "DIRECT"/blank), re-aggregates
    the Bill Ledger fresh (on the same cursor/transaction, so it reflects
    this save's own effect) and flags any PO line whose cumulative billed
    base qty now exceeds what was ordered. Bills are intentionally allowed
    to exceed a PO line (freight corrections, renegotiated quantities,
    etc.) -- this only surfaces the overage in the save's response message
    rather than leaving it invisible (see po_service._attach_po_status,
    which no longer clamps pendingQty to 0). `items` is the same list
    save_bill just wrote, each already carrying poNumber/baseQty.

    Local import to avoid a circular top-level import: po_service already
    imports bill_service (for _aggregate_billed_base_qty_by_po).
    """
    from . import po_service

    try:
        po_numbers = {
            str(it.get("poNumber") or "").strip()
            for it in items or []
            if str(it.get("poNumber") or "").strip().upper() not in ("", "DIRECT")
        }
        if not po_numbers:
            return []

        billed_map = _aggregate_billed_base_qty_by_po(cur)
        pos_by_number = {
            po["poNumber"]: po for po in po_service._load_po_list(cur, billed_map)
        }

        warnings = []
        seen_keys = set()
        for it in items or []:
            po_num = str(it.get("poNumber") or "").strip()
            if not po_num or po_num.upper() == "DIRECT":
                continue

            po = pos_by_number.get(po_num)
            if po is None:
                continue

            po_item = _resolve_po_item(po, po_num, it)
            if po_item is None:
                continue
            # Look up by the PO LINE's key, not the bill's: the aggregate is
            # keyed to PO lines, and a bill whose narration drifted from its
            # order is counted against that order's only line for the item.
            # Checking under the bill's own key would skip exactly the lines
            # the fallback now counts.
            line_key = _build_po_line_key(
                po_num, po_item["name"], po_item["size"], po_item["narration"]
            )
            # Once per PO line: two bill lines that resolve to the same order
            # line are one over-billing, not two.
            if line_key in seen_keys:
                continue
            seen_keys.add(line_key)

            # Identical lines on one PO share their bills, so they are over
            # only together. In the PO line's own unit, as the PO Ledger
            # shows it -- base units read "billed 28800 vs ordered 14400" for
            # spokes ordered in Gross.
            same = [
                pi
                for pi in po["items"]
                if _build_po_line_key(po_num, pi["name"], pi["size"], pi["narration"])
                == line_key
            ]
            ordered = sum(pi["qty"] for pi in same)
            received = sum(pi["receivedQty"] for pi in same)
            if received <= ordered + 0.0001:
                continue
            fmt = units_service.format_qty
            unit = po_item["unit"] or "Pcs"
            message = (
                f'"{po_item["name"]}" on PO {po_num} has now received {fmt(received)} {unit} '
                f"against {fmt(ordered)} ordered ({fmt(received - ordered)} over)."
            )
            # The usual cause is a bill linked to an older order while a newer
            # one for the same item is still open -- name it.
            elsewhere = _open_lines_elsewhere(pos_by_number.values(), po, po_item)
            if elsewhere:
                other_po, other_item = elsewhere[0]
                message += (
                    f" PO {other_po['poNumber']} still has "
                    f"{fmt(other_item['pendingQty'])} {other_item['unit'] or 'Pcs'} of it "
                    "pending -- was this meant for it?"
                )
            warnings.append(message)
        return warnings
    except Exception:
        # Advisory only -- never let this check block or fail a bill save.
        return []


def _load_bill_list(cur, only_header_id=None) -> list:
    """Core of getBillData: query + group, optionally scoped to one header.
    Shared by get_bill_data() (full list) and save_bill() (only_header_id,
    to read back just its own freshly-written bill for the client's
    in-place row-patch response, without re-reading the whole ledger).
    """
    query = """
        SELECT h.id AS header_id, h.bill_number, h.vendor, h.contact, h.bill_date, h.remarks,
               h.issuing_party, h.manufacturing_vendor,
               l.po_number, l.item_name, l.size, l.narration, l.unit, l.qty, l.price,
               l.gst_rate_pct, l.base_qty, l.base_rate, l.affects_stock,
               l.bill_type, l.process_name, l.color, l.adds_to_pool
        FROM erp.bill_headers h
        JOIN erp.bill_lines l ON l.header_id = h.id
        WHERE h.deleted_at IS NULL
        """
    params: list = []
    if only_header_id is not None:
        query += " AND h.id = %s"
        params.append(only_header_id)
    query += " ORDER BY h.id, l.id"

    cur.execute(query, params)
    rows = cur.fetchall()

    item_unit_map = items_service.get_item_unit_info_map(cur) if rows else {}
    units_map = units_service.get_units_map(cur) if rows else {}
    versions = edit_guard.versions(rows, "header_id")

    bill_map: dict = {}
    for row in rows:
        key = f"{row['vendor'].strip().lower()}|{row['bill_number'].strip().lower()}"
        bill = bill_map.get(key)
        if bill is None:
            bill = {
                "poNumber": row["po_number"] or "",
                "poNumbers": [],
                "billNumber": row["bill_number"],
                "billDate": date_utils.to_display_string(row["bill_date"]) or "",
                "billDateRaw": date_utils.to_iso_string(row["bill_date"]) or "",
                "vendor": row["vendor"],
                "contact": row["contact"] or "",
                "remarks": row["remarks"] or "",
                # Labor Job bills only -- optional free text, blank on Goods
                # bills. Header-level: one value per bill, like vendor/contact.
                "issuingParty": row["issuing_party"] or "",
                "manufacturingVendor": row["manufacturing_vendor"] or "",
                # A bill is a Labor Job bill when its lines are; carried on the
                # header too so the ledger can badge a row without inspecting
                # every line. Set from the first line below.
                "billType": "GOODS",
                # Whether this Labor Job bill put its goods in the Warehouse
                # Pool. Set from its lines below, for the form to reopen on.
                "addToPool": False,
                "version": versions[row["header_id"]],
                "items": [],
                "totalQty": 0.0,
                "totalAmount": 0.0,
                "_headerId": row["header_id"],
            }
            bill_map[key] = bill

        row_po_num = (row["po_number"] or "").strip()
        if row_po_num and row_po_num not in bill["poNumbers"]:
            bill["poNumbers"].append(row_po_num)

        qty = float(row["qty"])
        price = float(row["price"])
        gst_rate_pct = float(row["gst_rate_pct"])
        totals = _compute_line_totals(qty, price, gst_rate_pct)

        # Blank (legacy rows predating migration 022) reads as a goods bill.
        line_bill_type = (
            "LABOR"
            if str(row["bill_type"] or "").strip().upper() == "LABOR"
            else "GOODS"
        )
        if line_bill_type == "LABOR":
            bill["billType"] = "LABOR"
        if row["adds_to_pool"]:
            bill["addToPool"] = True

        unit = row["unit"] or "Pcs"
        bill["items"].append(
            {
                "name": row["item_name"],
                "size": row["size"] or "",
                "narration": row["narration"] or "",
                "unit": unit,
                "qty": qty,
                "price": price,
                "gstRatePct": gst_rate_pct,
                "lineTotal": totals["lineTotal"],
                "poNumber": row_po_num,
                "baseQty": float(row["base_qty"]),
                "baseRate": float(row["base_rate"]),
                # What a rate suggested from this line is measured in --
                # see units_service.rate_per_base_unit_now.
                "ratePerBaseUnit": units_service.rate_per_base_unit_now(
                    price,
                    unit,
                    items_service.lookup_item_unit_info(
                        item_unit_map, row["item_name"], row["size"] or ""
                    ),
                    units_map,
                ),
                "affectsStock": bool(row["affects_stock"]),
                "addsToPool": bool(row["adds_to_pool"]),
                "billType": line_bill_type,
                # Labor Job lines only -- which Process this line's job-work
                # was for, and the color processed (both blank on GOODS rows).
                "processName": row["process_name"] or "",
                "color": row["color"] or "",
            }
        )
        bill["totalQty"] += qty
        bill["totalAmount"] += totals["lineTotal"]

    # Newest bill date first; ties broken by most-recently-created bill first.
    bills = sorted(
        bill_map.values(),
        key=lambda b: (b["billDateRaw"] or "", b["_headerId"]),
        reverse=True,
    )
    for b in bills:
        del b["_headerId"]

    return bills


@rpc_method("getBillData")
def get_bill_data():
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        bills = _load_bill_list(cur)
    return build_response(True, bills)


@rpc_method("saveBill", mutation=True)
@database.transactional
def save_bill(conn, cur, form_data):
    form_data = form_data or {}

    items_raw = form_data.get("items")
    if isinstance(items_raw, str):
        try:
            items = json.loads(items_raw) if items_raw else []
        except ValueError:
            raise ValueError("Invalid items data: could not parse JSON.")
    else:
        items = items_raw or []
    if not isinstance(items, list) or len(items) == 0:
        raise ValueError("Cannot save a bill with zero items. Add at least one item.")

    old_bill_number = str(form_data.get("existingBillNumber") or "").strip()
    old_vendor = str(form_data.get("existingVendor") or "").strip()
    is_edit = bool(old_bill_number)

    bill_number = str(form_data.get("billNumber") or "").strip()
    if not bill_number:
        raise ValueError("Bill number must not be empty.")
    vendor = str(form_data.get("vendor") or "").strip()
    if not vendor:
        raise ValueError("Vendor must not be empty.")

    # Uniqueness on (vendor, bill number) -- the same bill number can
    # legitimately recur across different vendors -- excluding self on edit.
    cur.execute(
        "SELECT id FROM erp.bill_headers WHERE lower(vendor) = lower(%s) AND lower(bill_number) = lower(%s) AND deleted_at IS NULL",
        (vendor, bill_number),
    )
    existing_match = cur.fetchone()
    is_self = (
        is_edit
        and vendor.lower() == old_vendor.lower()
        and bill_number.lower() == old_bill_number.lower()
    )
    if existing_match and not is_self:
        if is_edit:
            raise ValueError(
                f'Bill #{bill_number} for vendor "{vendor}" already exists in another record. Edit aborted.'
            )
        raise ValueError(
            f'Bill #{bill_number} already exists for vendor "{vendor}". Please use a unique bill number for this vendor.'
        )

    header_id = None
    # What the bill says now, for whatever this edit doesn't mention
    # (edit_guard). Empty for a new bill.
    saved: dict = {}
    saved_lines: dict = {}
    if is_edit:
        cur.execute(
            "SELECT id, contact, remarks, issuing_party, manufacturing_vendor "
            "FROM erp.bill_headers "
            "WHERE lower(vendor) = lower(%s) AND lower(bill_number) = lower(%s) "
            "AND deleted_at IS NULL FOR UPDATE",
            (old_vendor, old_bill_number),
        )
        saved = cur.fetchone()
        if saved is None:
            raise ValueError(
                f'Original Bill #{old_bill_number} for vendor "{old_vendor}" not found in sheet. Edit aborted to prevent data corruption.'
            )
        header_id = saved["id"]
        edit_guard.refuse_if_changed(
            cur,
            "erp.bill_headers",
            header_id,
            form_data,
            lambda: _load_bill_list(cur, only_header_id=header_id),
            f"Bill #{old_bill_number}",
        )
        cur.execute(
            """
            SELECT bool_or(labor) AS labor,
                   bool_or(adds_to_pool) AS adds_to_pool,
                   bool_or(labor AND affects_stock) AS labor_counts_toward_stock,
                   array_agg(DISTINCT process) AS processes
              FROM (SELECT adds_to_pool, affects_stock,
                           upper(btrim(COALESCE(bill_type, ''))) = 'LABOR' AS labor,
                           lower(btrim(COALESCE(process_name, ''))) AS process
                      FROM erp.bill_lines WHERE header_id = %s) l
            """,
            (header_id,),
        )
        saved_lines = cur.fetchone()

    # poNumbers array (multi-PO support), falling back to the legacy
    # singular poNumber field. There's no mandatory top-level PO selection
    # -- each item carries its own PO -- so this is only the fallback for
    # items that don't specify one.
    raw_po = form_data.get("poNumbers") or form_data.get("poNumber") or []
    if isinstance(raw_po, str):
        raw_po_str = raw_po.strip()
        if raw_po_str.startswith("["):
            try:
                po_numbers_array = json.loads(raw_po_str)
            except ValueError:
                po_numbers_array = [raw_po_str] if raw_po_str else []
        else:
            po_numbers_array = [p.strip() for p in raw_po_str.split(",") if p.strip()]
    elif isinstance(raw_po, list):
        po_numbers_array = raw_po
    else:
        po_numbers_array = []
    default_po_number = (
        str(po_numbers_array[0]).strip() if po_numbers_array else ""
    ) or "DIRECT"

    _assert_po_links_are_live(cur, vendor, items, default_po_number)

    bill_date = date_utils.to_safe_date(form_data.get("billDate"))
    if not bill_date:
        raise ValueError(
            "Invalid bill date. Accepted formats: DD/MM/YYYY or YYYY-MM-DD."
        )

    contact = edit_guard.kept_text(form_data, "contact", saved.get("contact"))
    remarks = edit_guard.kept_text(form_data, "remarks", saved.get("remarks"))

    # Labor Job bills only -- optional free text, blank on Goods bills.
    # Header-level: one value per bill, like vendor/contact.
    issuing_party = edit_guard.kept_text(
        form_data, "issuingParty", saved.get("issuing_party")
    )
    manufacturing_vendor = edit_guard.kept_text(
        form_data, "manufacturingVendor", saved.get("manufacturing_vendor")
    )

    # An edit that doesn't say which kind of bill it is leaves it the kind it
    # was. The phone's form never said, and reading that as Goods turned a
    # Labor Job bill into one: a changed remark moved its 40 frames out of
    # the Warehouse Pool and into Items Stock.
    sent_type = str(form_data.get("billType") or "").strip().upper()
    is_labor = sent_type == "LABOR" if sent_type else bool(saved_lines.get("labor"))
    bill_type = "LABOR" if is_labor else "GOODS"

    # Labor Job bills carry a Process per line (item_name is then forced to
    # that process's Output Item Name, not whatever the client sent) -- build
    # the lookup once, keyed by Process Name, so every line below can
    # validate/resolve against it instead of trusting client-supplied text.
    #
    # A process switched off since the bill was saved stays good for the bill
    # that already has it: correcting a remark is not new work for it.
    process_by_name = {}
    if bill_type == "LABOR":
        already_on_bill = saved_lines.get("processes") or []
        for p in process_service._get_all_processes(cur):
            process_key = p["processName"].strip().lower()
            if p["active"] or process_key in already_on_bill:
                process_by_name[process_key] = p

    # A Labor Job bill pays a contractor for work done on goods that are
    # already ours. Those goods come back through the process's Production
    # lot, which credits the Warehouse Pool -- so counting the bill as well
    # put the same goods into Items Stock under the output's name. Bill 1210
    # (2026-10-12) did exactly that: 103 painted frames in Stock AND in the
    # pool. A Labor line therefore never counts toward Stock.
    #
    # The exception is a bill saved before that rule, whose lines already
    # count. An edit rewrites every line below, and existing stock must not
    # move because somebody corrected a rate, so such a bill keeps counting
    # the way it always has.
    #
    # Whether the goods reach the pool without a lot is for whoever saves the
    # bill to say. A maker bills a finished frame, so no lot of ours will
    # ever record it; a job worker's goods come back through a lot, and adding
    # them here as well would count them twice. A new bill that doesn't say is
    # Ledger only; an edit that doesn't say leaves the answer the bill has.
    if "addToPool" in form_data:
        wants_pool = str(form_data["addToPool"] or "").strip().lower() in (
            "1",
            "true",
            "yes",
        )
    else:
        wants_pool = bool(saved_lines.get("adds_to_pool"))
    add_to_pool = bill_type == "LABOR" and wants_pool
    pool_entries: list = []
    known_pool_colors: dict = {}
    labor_counts_toward_stock = bill_type == "LABOR" and bool(
        saved_lines.get("labor_counts_toward_stock")
    )

    # Items the user chose "Ledger only" for in the checkStockAdjustmentConflicts
    # warning flow -- still saved and shown in the ledger, but excluded from
    # Stock's Billed Qty sum (see stock_service._get_stock_terms).
    exclude_raw = form_data.get("excludeFromStockKeys")
    if isinstance(exclude_raw, str):
        try:
            exclude_list = json.loads(exclude_raw) if exclude_raw else []
        except ValueError:
            exclude_list = []
    elif isinstance(exclude_raw, list):
        exclude_list = exclude_raw
    else:
        exclude_list = []
    exclude_set = {str(k).strip().lower() for k in exclude_list}

    item_unit_map = items_service.get_item_unit_info_map(cur)
    units_map = units_service.get_units_map(cur)
    vendor_id = _find_vendor_id(cur, vendor)
    user_id = get_current_user_id()

    if is_edit:
        cur.execute(
            """
            UPDATE erp.bill_headers
            SET bill_number = %s, vendor = %s, vendor_id = %s, contact = %s, bill_date = %s, remarks = %s,
                issuing_party = %s, manufacturing_vendor = %s, updated_by = %s
            WHERE id = %s
            """,
            (
                bill_number,
                vendor,
                vendor_id,
                contact,
                bill_date,
                remarks,
                issuing_party,
                manufacturing_vendor,
                user_id,
                header_id,
            ),
        )
        cur.execute("DELETE FROM erp.bill_lines WHERE header_id = %s", (header_id,))
    else:
        cur.execute(
            """
            INSERT INTO erp.bill_headers
                (bill_number, vendor, vendor_id, contact, bill_date, remarks, issuing_party, manufacturing_vendor, updated_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING id
            """,
            (
                bill_number,
                vendor,
                vendor_id,
                contact,
                bill_date,
                remarks,
                issuing_party,
                manufacturing_vendor,
                user_id,
            ),
        )
        header_id = cur.fetchone()["id"]

    extraction_items = []
    for row_number, item in enumerate(items, start=1):
        item = item or {}
        name = str(item.get("name") or "").strip()

        # Labor Job rows: resolve the chosen Process against Process Master
        # (rejecting anything that doesn't match a real, active process) and
        # force item_name to that process's Output Item Name -- the same
        # "server owns the canonical value" rule save_production already
        # applies, so a Labor bill's item name can never drift from what the
        # process actually produces.
        line_process_name = ""
        line_color = ""
        if bill_type == "LABOR":
            raw_process_name = str(
                item.get("processName") or item.get("process") or ""
            ).strip()
            process = (
                process_by_name.get(raw_process_name.lower())
                if raw_process_name
                else None
            )
            if not process and not raw_process_name and not sent_type:
                # A phone still running the version that knew only Goods
                # bills: it shows none of the lines' processes, so it can't
                # send them back. Refused whole -- a guess at which line was
                # which would be a guess at what is in the pool.
                raise ValueError(
                    f"Bill #{old_bill_number} is a Labor Job bill, and this "
                    "version of the app can't edit one. Nothing was changed. "
                    "Close the app and open it again to update it, or edit the "
                    "bill on a computer."
                )
            if not process:
                raise ValueError(
                    f'"{raw_process_name or "(blank)"}" is not a recognized active Process. '
                    f"Pick a Process for every Labor Job line."
                )
            line_process_name = process["processName"]
            name = process["outputItemName"]
            line_color = str(item.get("color") or "").strip()
            if add_to_pool:
                pool_color = warehouse_service.bill_line_pool_color(
                    cur, process, line_color, known_pool_colors
                )

        if not name:
            raise ValueError(
                f'Process "{line_process_name}" has no Output Item Name, so this '
                "bill can't say what was made. Set it in Process Master first."
                if line_process_name
                else f"Item name at row {row_number} must not be empty."
            )
        size = str(item.get("size") or "").strip()
        narration = str(item.get("narration") or "").strip()

        try:
            qty = float(item.get("qty"))
        except (TypeError, ValueError):
            qty = -1
        if qty < 0:
            raise ValueError("Qty must be a non-negative number.")

        try:
            price = float(item.get("price"))
        except (TypeError, ValueError):
            price = -1
        if price < 0:
            raise ValueError("Price must be a non-negative number.")

        # 18% default applies only when GST is genuinely unset -- an
        # explicit 0 (GST-exempt line) must survive, not get overridden.
        gst_raw = item.get("gst")
        gst_rate_pct = float(gst_raw) if gst_raw is not None and gst_raw != "" else 18.0
        if gst_rate_pct < 0 or gst_rate_pct > 100:
            raise ValueError("GST rate must be between 0 and 100 percent.")

        item_po_number = (
            str(item.get("po") or item.get("poNumber") or "").strip()
        ) or default_po_number
        unit = str(item.get("unit") or "Pcs").strip() or "Pcs"

        # An unconvertible unit must never block saving the bill. A Goods
        # line may introduce its item -- see unit_info_for_purchase_line. A
        # Labor line is in pieces, as the Warehouse Pool its goods go into is
        # (items_service.pool_unit_info), unless it is one of the old ones
        # that count toward Items Stock, which are in the item's Base Unit.
        if bill_type != "LABOR":
            unit_info = items_service.unit_info_for_purchase_line(
                item_unit_map, name, size, unit
            )
        elif labor_counts_toward_stock and not add_to_pool:
            unit_info = items_service.lookup_item_unit_info(item_unit_map, name, size)
        else:
            unit_info = items_service.pool_unit_info(item_unit_map, units_map, name)
        try:
            base_qty = units_service.convert_qty_to_base_unit(
                qty, unit, unit_info, units_map
            )
            base_rate = units_service.convert_rate_to_base_unit(
                price, unit, unit_info, units_map
            )
        except ValueError:
            base_qty = qty
            base_rate = price

        item_key = f"{name.lower()}|{size.lower()}"
        affects_stock = item_key not in exclude_set and (
            bill_type != "LABOR" or (labor_counts_toward_stock and not add_to_pool)
        )
        if add_to_pool:
            pool_entries.append(
                {"process": process, "color": pool_color, "qty": base_qty}
            )

        item_id = _find_item_id(cur, name, size)
        cur.execute(
            """
            INSERT INTO erp.bill_lines (header_id, po_number, item_name, size, narration, qty, unit, price,
                gst_rate_pct, base_qty, base_rate, affects_stock, item_id, bill_type, process_name, color,
                adds_to_pool)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                header_id,
                item_po_number,
                name,
                size,
                narration,
                qty,
                unit,
                price,
                gst_rate_pct,
                base_qty,
                base_rate,
                affects_stock,
                item_id,
                bill_type,
                line_process_name,
                line_color,
                add_to_pool,
            ),
        )

        filed_unit, filed_rate = (
            items_service.labor_rate_as_filed(
                item_unit_map, units_map, name, size, unit, price
            )
            if bill_type == "LABOR"
            else (unit, price)
        )
        extraction_items.append(
            {
                "name": name,
                "size": size,
                "narration": narration,
                "unit": filed_unit,
                "price": filed_rate,
                "baseRate": base_rate,
                "poNumber": item_po_number,
            }
        )

    # On any edit too: a bill turned back to Goods takes its goods with it.
    if bill_type == "LABOR" or is_edit:
        cur.execute(
            "SELECT created_at FROM erp.bill_headers WHERE id = %s", (header_id,)
        )
        warehouse_service.set_bill_pool_entries(
            cur,
            header_id,
            pool_entries,
            f"Bill {bill_number} ({vendor})",
            bill_date,
            cur.fetchone()["created_at"],
        )

    # Auto-extract vendor/items/rates -- same as PO's autoExtractFromPoOrBill.
    vendors_service.ensure_vendor(cur, vendor, contact)
    for item in extraction_items:
        rate = item["baseRate"]
        if rate < _MIN_VENDOR_RATE:
            continue
        # The vendor's rate in the unit it was charged in, beside that unit
        # as the Purchase Unit -- see po_service._auto_extract_from_po. Not
        # from a bill something newer has superseded: see
        # items_service.newer_purchase_exists.
        if items_service._find_item(
            cur, item["name"], item["size"]
        ) is None or not items_service.newer_purchase_exists(
            cur, vendor, item["name"], item["size"], bill_header_id=header_id
        ):
            items_service._auto_extract_item(
                cur,
                item["name"],
                item["size"],
                item["narration"],
                item["unit"],
                vendor,
                item["price"],
            )
        cur.execute(
            """
            INSERT INTO erp.rate_history (rate_date, item_name, size, narration, vendor_name, rate, po_number, bill_number)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                bill_date,
                item["name"],
                item["size"],
                item["narration"],
                vendor,
                rate,
                item["poNumber"],
                bill_number,
            ),
        )

    message = (
        f"Bill #{bill_number} ({vendor}) updated successfully."
        if is_edit
        else f"Bill #{bill_number} ({vendor}) recorded successfully."
    )
    if pool_entries:
        pooled = units_service.format_qty(sum(e["qty"] for e in pool_entries))
        message = f"{message} {pooled} added to the Warehouse Pool."

    overage_warnings = _compute_bill_overage_warnings(cur, extraction_items)
    if overage_warnings:
        message += " Warning: " + " ".join(overage_warnings)

    # Read this bill's own just-written rows back so the client can patch it
    # into an already-loaded Bill Ledger in place instead of a full reload.
    fresh_list = _load_bill_list(cur, only_header_id=header_id)
    fresh_bill = fresh_list[0] if fresh_list else None

    return build_response(
        True, {"billNumber": bill_number, "bill": fresh_bill}, message
    )


@rpc_method("deleteBill", mutation=True)
@database.transactional
def delete_bill(conn, cur, vendor, bill_number):
    valid_vendor = str(vendor or "").strip()
    valid_bill_number = str(bill_number or "").strip()
    if not valid_bill_number:
        raise ValueError("Bill number must not be empty.")

    cur.execute(
        "SELECT id FROM erp.bill_headers WHERE lower(vendor) = lower(%s) AND lower(bill_number) = lower(%s) AND deleted_at IS NULL",
        (valid_vendor, valid_bill_number),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError(
            f'Bill #{valid_bill_number} for vendor "{valid_vendor}" not found.'
        )

    cur.execute(
        "UPDATE erp.bill_headers SET deleted_at = NOW(), updated_by = %s WHERE id = %s",
        (get_current_user_id(), row["id"]),
    )
    pool_warning = warehouse_service.drop_bill_pool_entries(cur, row["id"])
    message = f"Bill #{valid_bill_number} deleted successfully."
    if pool_warning:
        message = f"{message} {pool_warning}"
    return build_response(True, None, message)


@rpc_method("deleteBillsBulk", mutation=True)
@database.transactional
def delete_bills_bulk(conn, cur, bills):
    pairs = []
    for b in bills or []:
        b = b or {}
        vendor = str(b.get("vendor") or "").strip()
        bill_number = str(b.get("billNumber") or "").strip()
        if bill_number:
            pairs.append((vendor, bill_number))

    if not pairs:
        return build_response(True, None, "No bills selected.")

    user_id = get_current_user_id()
    deleted_keys = []
    pool_warnings = []
    for vendor, bill_number in pairs:
        cur.execute(
            "SELECT id FROM erp.bill_headers WHERE lower(vendor) = lower(%s) AND lower(bill_number) = lower(%s) AND deleted_at IS NULL",
            (vendor, bill_number),
        )
        row = cur.fetchone()
        if row is None:
            continue
        cur.execute(
            "UPDATE erp.bill_headers SET deleted_at = NOW(), updated_by = %s WHERE id = %s",
            (user_id, row["id"]),
        )
        pool_warning = warehouse_service.drop_bill_pool_entries(cur, row["id"])
        if pool_warning:
            pool_warnings.append(pool_warning)
        deleted_keys.append({"vendor": vendor, "billNumber": bill_number})

    message = (
        f"Deleted {len(deleted_keys)} bill(s) ({len(deleted_keys)} row(s) removed)."
    )
    if pool_warnings:
        message = f"{message} " + " ".join(pool_warnings)
    return build_response(True, {"deletedKeys": deleted_keys}, message)
