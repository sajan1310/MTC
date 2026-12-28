"""Lines of a record that take goods off the Warehouse Pool.

A wastage record and a return can each hold two kinds of line (migrations 048
and 062). `sourceType` says which, with process_components' two values:
'ITEM' names an Items Master item and debits Items Stock; 'POOL' names a
Warehouse Pool bucket -- an Output Item Name, a Product Tag and a Color -- and
debits that bucket in _recalculate_warehouse_pool's Pass 2b. What a POOL line
has to pass is the same in both records, so it is here, once.

The Warehouse Pool is a stored cache, unlike Items Stock: a save or a delete
that touches a POOL line has to rebuild it.
"""

from __future__ import annotations

from . import stock_service
from . import warehouse_service

ITEM = "ITEM"
POOL = "POOL"


def source_type_of(line: dict, record: str) -> str:
    source_type = str(line.get("sourceType") or ITEM).strip().upper()
    if source_type not in (ITEM, POOL):
        raise ValueError(
            f"Each {record} line must come from Items Stock or the Warehouse Pool."
        )
    return source_type


def _key(name: str, tag: str, color: str) -> tuple:
    """A pool bucket's identity, keyed exactly as warehouse_service's
    get_bucket() keys one: name, tag, colour, case-insensitively."""
    return (name.strip().lower(), tag.strip().lower(), color.strip().lower())


def _label(name: str, tag: str, color: str) -> str:
    label = f'"{name}"'
    if color:
        label += f' in "{color}"'
    if tag:
        label += f" (Product {tag})"
    return label


def _get_bucket(cur, name: str, tag: str, color: str):
    cur.execute(
        """
        SELECT output_item_name, product_tag, color, available_qty, counts_toward_total
        FROM erp.warehouse_pool
        WHERE lower(output_item_name) = lower(%s) AND lower(COALESCE(product_tag, '')) = lower(%s)
              AND lower(COALESCE(color, '')) = lower(%s)
        """,
        (name, tag, color),
    )
    return cur.fetchone()


def saved_before(cur, lines_table: str, header_id) -> tuple[dict, list]:
    """What a record holds, read before an edit rewrites its lines: the units
    its POOL lines take as {bucket key: qty}, so the edit is judged against
    the pool as it stands without this record in it, and (name, size) of each
    Items Stock line."""
    cur.execute(
        "SELECT item_name, size, source_type, product_tag, color, base_qty, qty "
        f"FROM {lines_table} WHERE header_id = %s",
        (header_id,),
    )
    taken: dict = {}
    items: list = []
    for row in cur.fetchall():
        if row["source_type"] != POOL:
            items.append((row["item_name"], row["size"]))
            continue
        key = _key(row["item_name"] or "", row["product_tag"] or "", row["color"] or "")
        taken[key] = taken.get(key, 0.0) + (
            float(row["base_qty"] or 0) or float(row["qty"] or 0)
        )
    return taken, items


def check(cur, lines: list, already_taken: dict, at, sub_group_advice: str) -> str:
    """Validates every POOL line against the live Warehouse Pool, rewrites
    each to its bucket's stored spelling, and returns what the save's message
    has to add. The caller holds the pool's lock (locks.POOL), so this
    decision and the rebuild that applies it cannot interleave with another
    write to the pool.

    A bucket must exist and must hold units. A non-counting bucket is a
    sub-group recorded per colour on units its primary axis already counted
    (migration 043), so a line there would come off something that holds no
    stock of its own -- and, excluded from every total, it would vanish from
    them. Both checks are skipped for a bucket this record was already taking
    from before the edit, so a record whose bucket has since changed can
    still have its date or remarks corrected.

    Over-drawing is a warning, never a refusal -- the same call Production
    makes for a lot drawing more than the pool holds. The negative it leaves
    is how somebody learns a count is owed.

    A record that took effect (`at`) at or before its bucket's latest recount
    is already inside that count, so Pass 2b leaves the bucket where it is
    (see warehouse_service's frozen()). That is correct, and silent: the
    operator would log three frames and watch the pool not move. So it is
    said, and such a line is not measured against availability it will never
    draw on.
    """
    anchors = warehouse_service._get_bucket_anchors(cur)
    need: dict = {}
    counted: dict = {}
    for line in lines:
        if line["sourceType"] != POOL:
            continue
        key = _key(line["name"], line["productTag"], line["color"])
        bucket = _get_bucket(cur, line["name"], line["productTag"], line["color"])
        if key not in already_taken:
            label = _label(line["name"], line["productTag"], line["color"])
            if bucket is None:
                raise ValueError(
                    f"{label} is not in the Warehouse Pool. Pick the item and "
                    "colour from the Warehouse Pool list."
                )
            if not bucket["counts_toward_total"]:
                raise ValueError(
                    f"{label} is a sub-group recorded on units already counted "
                    "under their main colour, so it holds no stock of its own. "
                    f"{sub_group_advice}"
                )
        if bucket is not None:
            line["name"] = bucket["output_item_name"]
            line["productTag"] = bucket["product_tag"] or ""
            line["color"] = bucket["color"] or ""

        label = _label(line["name"], line["productTag"], line["color"])
        anchor = anchors.get(key)
        if anchor is not None and at <= anchor[0]:
            counted.setdefault(key, (label, anchor[0]))
            continue

        entry = need.setdefault(
            key,
            {
                "label": label,
                "available": (float(bucket["available_qty"]) if bucket else 0.0)
                + already_taken.get(key, 0.0),
                "qty": 0.0,
            },
        )
        entry["qty"] += line["baseQty"]

    short = [
        f"Only {e['available']:g} unit(s) of {e['label']} are available in the Warehouse Pool."
        for e in need.values()
        if e["qty"] > e["available"] + 0.0001
    ]
    warning = (
        f" Warning: {' '.join(short)} "
        "Warehouse Pool stock will now show negative for this item."
        if short
        else ""
    )
    return warning + stock_service.recount_note(
        counted.values(), "the Warehouse Pool", at
    )


def any_in(cur, lines_table: str, header_ids: list) -> bool:
    """Does any of these records hold a POOL line? Then deleting them puts its
    units back, and the pool has to be rebuilt."""
    if not header_ids:
        return False
    cur.execute(
        f"SELECT 1 FROM {lines_table} WHERE header_id = ANY(%s) AND source_type = %s LIMIT 1",
        (header_ids, POOL),
    )
    return cur.fetchone() is not None
