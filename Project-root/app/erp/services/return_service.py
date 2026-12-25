"""Return Ledger, ported from Apps_Script/module_return.js.

Mirrors module_bill.js but in reverse: QTY/BASE_QTY here are debited from
Stock instead of credited (see stock_service._get_stock_terms's
RETURN term). Return's identity is `return_number` alone (globally unique)
-- unlike Bill's (vendor, billNumber) composite.

Deliberately not ported: no autoExtractFromPoOrBill call -- the source
itself never calls it here (a return references existing vendors/items, it
doesn't auto-register new ones), a genuine behavioral difference from
PO/Bill, not an oversight. No rename-backfill function exists for Return in
the source either (confirmed by reading the whole file), so
items_service._propagate_item_identity_change has no Return target,
matching that. initReturnSheet/_getReturnSheet (GAS self-healing sheet
bootstrap) -- same category as every prior round's dropped init functions.

A line can also take goods off the Warehouse Pool (migration 062): a frame a
vendor's labour bill put there, sent back to be painted again. `sourceType`
says which, as on a wastage line -- the rules of a POOL line are in
pool_lines, shared with Wastage. Its quantity is in pieces, and it still has
a rate: what the vendor owes back.
"""

from __future__ import annotations

import json
import math
from datetime import datetime

from . import document_numbers

import psycopg2.extras

import database
from . import edit_guard
from . import entry_time
from . import items_service
from . import locks
from . import pool_lines
from . import stock_service
from . import units_service
from . import warehouse_service
from .current_user import get_current_user_id
from .. import date_utils
from ..envelope import build_response
from ..registry import rpc_method


def _to_valid_number(value, field_label: str, allow_zero: bool = True) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        n = math.nan
    if not math.isfinite(n):
        raise ValueError(f"{field_label} must be a valid number.")
    if not allow_zero and n == 0:
        raise ValueError(f"{field_label} must be greater than zero.")
    if n < 0:
        raise ValueError(f"{field_label} must not be negative.")
    return n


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


def _keep_saved_narrations(items: list, saved_rows: list) -> None:
    """Gives each line sent without a narration the one it was saved with."""

    def text(value) -> str:
        return str(value or "").strip().lower()

    def number(value) -> float:
        try:
            return float(value)
        except (TypeError, ValueError):
            return math.nan

    was = edit_guard.saved_lines_of(
        items,
        saved_rows,
        same_item=lambda item, row: (
            text(item.get("name")) == text(row["name"])
            and text(item.get("size")) == text(row["size"])
            and text(item.get("sourceType") or pool_lines.ITEM)
            == text(row["source_type"])
            and text(item.get("color")) == text(row["color"])
            and text(item.get("productTag")) == text(row["product_tag"])
        ),
        unchanged=lambda item, row: (
            number(item.get("qty")) == float(row["qty"])
            and number(item.get("price")) == float(row["price"])
        ),
    )
    for item, row in zip(items, was):
        if row and "narration" not in item:
            item["narration"] = row["narration"]


def _lines_to_save(cur, items: list) -> list:
    """The lines of a save, checked one by one and in base units."""
    item_unit_map = items_service.get_item_unit_info_map(cur)
    units_map = units_service.get_units_map(cur)
    lines = []
    for row_number, item in enumerate(items, start=1):
        item = item or {}
        name = str(item.get("name") or "").strip()
        if not name:
            raise ValueError(f"Item name at row {row_number} must not be empty.")
        source_type = pool_lines.source_type_of(item, "return")
        # A return of zero quantity is meaningless -- allow_zero=False,
        # unlike PO/Bill lines where qty=0 is tolerated.
        qty = _to_valid_number(item.get("qty"), "Qty", allow_zero=False)
        price = _to_valid_number(item.get("price"), "Price")
        line = {
            "sourceType": source_type,
            "name": name,
            "size": "",
            "narration": str(item.get("narration") or "").strip(),
            "qty": qty,
            "unit": "Pcs",
            "price": price,
            "reason": str(item.get("reason") or "").strip(),
            "baseQty": qty,
            "baseRate": price,
            "color": "",
            "productTag": "",
        }
        lines.append(line)
        if source_type == pool_lines.POOL:
            # A bucket has no size and counts pieces, whatever a client sends.
            line["color"] = str(item.get("color") or "").strip()
            line["productTag"] = str(item.get("productTag") or "").strip()
            continue

        line["size"] = str(item.get("size") or "").strip()
        line["unit"] = str(item.get("unit") or "Pcs").strip() or "Pcs"
        # An unconvertible unit must never block saving the return.
        unit_info = items_service.lookup_item_unit_info(
            item_unit_map, name, line["size"]
        )
        try:
            base_qty = units_service.convert_qty_to_base_unit(
                qty, line["unit"], unit_info, units_map
            )
            base_rate = units_service.convert_rate_to_base_unit(
                price, line["unit"], unit_info, units_map
            )
        except ValueError:
            continue
        line["baseQty"], line["baseRate"] = base_qty, base_rate
    return lines


def _load_return_list(cur, only_header_id=None) -> list:
    """Core of getReturnData: query + group, optionally scoped to one
    header. Shared by get_return_data() (full list) and save_return()
    (only_header_id, to read back just its own freshly-written return for
    the client's in-place row-patch response).
    """
    query = """
        SELECT h.id AS header_id, h.return_number, h.return_date, h.vendor, h.contact,
               h.bill_number, h.remarks,
               l.item_name, l.size, l.narration, l.unit, l.qty, l.price, l.reason,
               l.base_qty, l.base_rate, l.source_type, l.color, l.product_tag
        FROM erp.return_headers h
        JOIN erp.return_lines l ON l.header_id = h.id
        WHERE h.deleted_at IS NULL
        """
    params: list = []
    if only_header_id is not None:
        query += " AND h.id = %s"
        params.append(only_header_id)
    query += " ORDER BY h.id, l.id"

    cur.execute(query, params)
    rows = cur.fetchall()
    versions = edit_guard.versions(rows, "header_id")

    return_map: dict = {}
    for row in rows:
        key = row["return_number"]
        r = return_map.get(key)
        if r is None:
            r = {
                "returnNumber": row["return_number"],
                "returnDate": date_utils.to_display_string(row["return_date"]) or "",
                "returnDateRaw": date_utils.to_iso_string(row["return_date"]) or "",
                "vendor": row["vendor"] or "",
                "contact": row["contact"] or "",
                "billNumber": row["bill_number"] or "",
                "remarks": row["remarks"] or "",
                "version": versions[row["header_id"]],
                "items": [],
                "totalQty": 0.0,
                "totalAmount": 0.0,
                "_headerId": row["header_id"],
            }
            return_map[key] = r

        qty = float(row["qty"])
        price = float(row["price"])
        line_total = round(qty * price, 2)

        r["items"].append(
            {
                "name": row["item_name"],
                "size": row["size"] or "",
                "narration": row["narration"] or "",
                "unit": row["unit"] or "Pcs",
                "qty": qty,
                "price": price,
                "lineTotal": line_total,
                "reason": row["reason"] or "",
                "baseQty": float(row["base_qty"]),
                "baseRate": float(row["base_rate"]),
                # As on a wastage line: 'POOL' names a Warehouse Pool bucket,
                # `name` being its Output Item Name.
                "sourceType": row["source_type"] or pool_lines.ITEM,
                "color": row["color"] or "",
                "productTag": row["product_tag"] or "",
            }
        )
        r["totalQty"] += qty
        r["totalAmount"] += line_total

    # Newest return date first; ties broken by most-recently-created first.
    returns = sorted(
        return_map.values(),
        key=lambda r: (r["returnDateRaw"] or "", r["_headerId"]),
        reverse=True,
    )
    for r in returns:
        del r["_headerId"]

    return returns


@rpc_method("getReturnData")
def get_return_data():
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        returns = _load_return_list(cur)
    return build_response(True, returns)


@rpc_method("saveReturn", mutation=True)
@database.transactional
def save_return(conn, cur, form_data):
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
        raise ValueError("Cannot save a return with zero items. Add at least one item.")

    old_return_number = str(form_data.get("existingReturnNumber") or "").strip()
    is_edit = bool(old_return_number)

    header_id = None
    saved = {}
    already_taken, item_lines = {}, []
    # With its date, what places the return against a recount
    # (warehouse_service._effective_at). An edit keeps the moment it was
    # first written, and one made offline sends its own.
    queued_at = entry_time.made_at(cur, form_data.get("enteredAt"))
    entered_at = queued_at or datetime.now()
    if is_edit:
        cur.execute(
            """
            SELECT id, return_number, vendor, contact, bill_number, remarks, created_at
            FROM erp.return_headers
            WHERE lower(return_number) = lower(%s) AND deleted_at IS NULL
            FOR UPDATE
            """,
            (old_return_number,),
        )
        saved = cur.fetchone()
        if saved is None:
            raise ValueError(
                f"Original Return #{old_return_number} not found in sheet. Edit aborted to prevent data corruption."
            )
        header_id = saved["id"]
        edit_guard.refuse_if_changed(
            cur,
            "erp.return_headers",
            header_id,
            form_data,
            lambda: _load_return_list(cur, only_header_id=header_id),
            f"Return #{old_return_number}",
        )
        entered_at = saved["created_at"] or entered_at

        already_taken, item_lines = pool_lines.saved_before(
            cur, "erp.return_lines", header_id
        )
        if already_taken and not any("sourceType" in (i or {}) for i in items):
            # An app from before migration 062 shows a POOL line as an item
            # and can't send back what it was: saved, it would come off Items
            # Stock.
            raise ValueError(
                f"Return #{old_return_number} holds goods from the Warehouse Pool, "
                "and this version of the app can't edit one. Nothing was changed. "
                "Close the app and open it again to update it, or edit the return "
                "on a computer."
            )

        # The phone's form shows no return number, contact or narration. Until
        # its v128 it sent the last two all the same, always blank, and a
        # phone not updated yet still does. It never sent the number, which is
        # how to tell.
        if "returnNumber" not in form_data:
            form_data = {k: v for k, v in form_data.items() if k != "contact" or v}
            items = [
                {k: v for k, v in (item or {}).items() if k != "narration" or v}
                for item in items
            ]

        cur.execute(
            """
            SELECT item_name AS name, size, narration, qty, price,
                   source_type, color, product_tag
            FROM erp.return_lines WHERE header_id = %s ORDER BY id
            """,
            (header_id,),
        )
        _keep_saved_narrations(items, cur.fetchall())

    # Left out or blank on an edit, a return keeps the number it has (it is on
    # the note that went with the goods); blank on a new one, it gets the next.
    return_number = str(form_data.get("returnNumber") or "").strip()
    if not return_number:
        return_number = saved.get(
            "return_number"
        ) or document_numbers.next_document_number(
            cur, prefix="RET", table="return_headers", column="return_number"
        )

    # Global uniqueness (return_number alone, unlike Bill's (vendor,
    # billNumber) composite), excluding self on edit.
    cur.execute(
        "SELECT id FROM erp.return_headers WHERE lower(return_number) = lower(%s) AND deleted_at IS NULL",
        (return_number,),
    )
    existing_match = cur.fetchone()
    is_self = is_edit and return_number.lower() == old_return_number.lower()
    if existing_match and not is_self:
        if is_edit:
            raise ValueError(
                f'The return number "{return_number}" already exists in another record. Edit aborted.'
            )
        raise ValueError(
            f'Return number "{return_number}" already exists. Please use a unique return number.'
        )

    return_date = date_utils.to_safe_date(form_data.get("returnDate"))
    if not return_date:
        raise ValueError(
            "Invalid return date. Accepted formats: DD/MM/YYYY or YYYY-MM-DD."
        )

    vendor = str(form_data.get("vendor") or "").strip()
    if not vendor:
        raise ValueError("Vendor must not be empty.")
    # The contact is the vendor's, so another vendor's is not kept.
    same_vendor = vendor.lower() == str(saved.get("vendor") or "").strip().lower()
    contact = edit_guard.kept_text(
        form_data, "contact", saved.get("contact") if same_vendor else ""
    )
    bill_number = edit_guard.kept_text(
        form_data, "billNumber", saved.get("bill_number")
    )
    remarks = edit_guard.kept_text(form_data, "remarks", saved.get("remarks"))

    lines = _lines_to_save(cur, items)
    items_service.refuse_unknown_items(
        cur,
        [(n["name"], n["size"]) for n in lines if n["sourceType"] == pool_lines.ITEM],
        already=item_lines,
        pool_lines=True,
    )

    touches_pool = bool(already_taken) or any(
        n["sourceType"] == pool_lines.POOL for n in lines
    )
    pool_message = ""
    if touches_pool:
        locks.lock_namespace(cur, locks.POOL)
        pool_message = pool_lines.check(
            cur,
            lines,
            already_taken,
            warehouse_service._effective_at(return_date, entered_at),
            "Return it under the main colour instead.",
        )

    vendor_id = _find_vendor_id(cur, vendor)
    user_id = get_current_user_id()

    if is_edit:
        cur.execute(
            """
            UPDATE erp.return_headers
            SET return_number = %s, return_date = %s, vendor = %s, vendor_id = %s, contact = %s,
                bill_number = %s, remarks = %s, updated_by = %s
            WHERE id = %s
            """,
            (
                return_number,
                return_date,
                vendor,
                vendor_id,
                contact,
                bill_number,
                remarks,
                user_id,
                header_id,
            ),
        )
        cur.execute("DELETE FROM erp.return_lines WHERE header_id = %s", (header_id,))
    else:
        cur.execute(
            """
            INSERT INTO erp.return_headers (return_number, return_date, vendor, vendor_id, contact,
                bill_number, remarks, updated_by, created_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, COALESCE(%s, NOW()))
            RETURNING id
            """,
            (
                return_number,
                return_date,
                vendor,
                vendor_id,
                contact,
                bill_number,
                remarks,
                user_id,
                queued_at,
            ),
        )
        header_id = cur.fetchone()["id"]

    for n in lines:
        # A pool line's name is an Output Item Name -- a different identity
        # space from Items Master -- so it is never linked to an item, even
        # on a coincidence of names.
        item_id = (
            _find_item_id(cur, n["name"], n["size"])
            if n["sourceType"] == pool_lines.ITEM
            else None
        )
        cur.execute(
            """
            INSERT INTO erp.return_lines (header_id, item_name, size, narration, qty, unit, price,
                reason, base_qty, base_rate, item_id, source_type, color, product_tag)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                header_id,
                n["name"],
                n["size"],
                n["narration"],
                n["qty"],
                n["unit"],
                n["price"],
                n["reason"],
                n["baseQty"],
                n["baseRate"],
                item_id,
                n["sourceType"],
                n["color"],
                n["productTag"],
            ),
        )

    if touches_pool:
        # Including an edit that removed its pool lines, or moved its date
        # across a recount.
        warehouse_service._recalculate_warehouse_pool(cur)

    message = (
        f"Return #{return_number} updated successfully."
        if is_edit
        else f"Return #{return_number} recorded successfully."
    )
    message += pool_message + stock_service.stock_recount_note(cur, "return", header_id)

    # Read this return's own just-written rows back so the client can patch
    # it into an already-loaded Return Ledger in place instead of a full
    # reload.
    fresh_list = _load_return_list(cur, only_header_id=header_id)
    fresh_return = fresh_list[0] if fresh_list else None

    return build_response(
        True, {"returnNumber": return_number, "ret": fresh_return}, message
    )


@rpc_method("deleteReturn", mutation=True)
@database.transactional
def delete_return(conn, cur, return_number):
    target = str(return_number or "").strip()
    if not target:
        raise ValueError("Return number must not be empty.")

    cur.execute(
        "SELECT id FROM erp.return_headers WHERE lower(return_number) = lower(%s) AND deleted_at IS NULL",
        (target,),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError(f"Return #{target} not found.")

    cur.execute(
        "UPDATE erp.return_headers SET deleted_at = NOW(), updated_by = %s WHERE id = %s",
        (get_current_user_id(), row["id"]),
    )
    if pool_lines.any_in(cur, "erp.return_lines", [row["id"]]):
        warehouse_service._recalculate_warehouse_pool(cur)
    return build_response(True, None, f"Return #{target} deleted successfully.")


@rpc_method("deleteReturnsBulk", mutation=True)
@database.transactional
def delete_returns_bulk(conn, cur, return_numbers):
    targets = {
        str(r or "").strip().lower()
        for r in (return_numbers or [])
        if str(r or "").strip()
    }
    if not targets:
        return build_response(True, None, "No returns selected.")

    user_id = get_current_user_id()
    cur.execute(
        """
        UPDATE erp.return_headers SET deleted_at = NOW(), updated_by = %s
        WHERE deleted_at IS NULL AND lower(return_number) = ANY(%s)
        RETURNING id
        """,
        (user_id, list(targets)),
    )
    deleted_header_ids = [row["id"] for row in cur.fetchall()]
    if pool_lines.any_in(cur, "erp.return_lines", deleted_header_ids):
        warehouse_service._recalculate_warehouse_pool(cur)

    return build_response(
        True,
        {"deletedIds": list(targets)},
        f"Deleted {len(deleted_header_ids)} return(s).",
    )
