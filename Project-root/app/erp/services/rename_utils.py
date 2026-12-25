"""Shared helpers for the rename-cascade functions ported from
module_units.js#_renameUnitEverywhere and module_tags.js#_renameColorEverywhere/
_renameProcessTypeEverywhere.

Uses to_regclass() to silently skip tables that don't exist yet, the SQL
equivalent of the source's try/catch around a missing sheet -- and critically
safer than a literal try/except translation, since to_regclass() never raises
and so can't poison the enclosing transaction the way an UPDATE against a
nonexistent table would.

`table`/`column` arguments always come from our own config (config_maps.
TABLE_NAMES + to_snake_case of hardcoded field literals), never from request
input, so the f-string interpolation of identifiers below is not a SQL
injection risk.
"""

from __future__ import annotations


def _table_exists(cur, table: str) -> bool:
    # Aliased so this works under both a plain tuple cursor and the
    # RealDictCursor database.transactional uses (which has no positional
    # [0] access -- only column-name keys).
    cur.execute("SELECT to_regclass(%s) AS relid", (table,))
    return cur.fetchone()["relid"] is not None


def _has_deleted_at(cur, table: str) -> bool:
    """Child tables with no independent lifecycle (e.g. erp.po_lines,
    erp.item_vendors) don't have their own deleted_at -- they're invisible
    via their parent's deleted_at join filter instead. Rename cascades must
    not assume every target has this column.
    """
    schema, _, name = table.partition(".")
    cur.execute(
        "SELECT 1 FROM information_schema.columns WHERE table_schema = %s AND table_name = %s AND column_name = 'deleted_at'",
        (schema, name),
    )
    return cur.fetchone() is not None


def _deleted_at_clause(cur, table: str) -> str:
    """SQL fragment excluding soft-deleted rows, or "" if `table` has no deleted_at column."""
    return " AND deleted_at IS NULL" if _has_deleted_at(cur, table) else ""


def rename_in_column(
    cur, table: str, column: str, old: str, new: str, extra_where: str = ""
) -> None:
    """UPDATE table SET column = new WHERE lower(column) = lower(old).

    No-ops silently if `table` doesn't exist yet in this phase. `extra_where`
    is an optional caller-supplied SQL fragment (e.g. " AND source_type =
    'POOL'") appended to the WHERE clause -- same identifier-safety guarantee
    as `table`/`column`: always a hardcoded literal from our own code, never
    request input.
    """
    if not _table_exists(cur, table):
        return
    where_extra = _deleted_at_clause(cur, table)
    cur.execute(
        f"UPDATE {table} SET {column} = %s WHERE lower({column}) = lower(%s){where_extra}{extra_where}",
        (new, old),
    )


def rename_composite_key(
    cur,
    table: str,
    name_col: str,
    size_col: str,
    old_name: str,
    old_size: str,
    new_name: str,
    new_size: str,
    extra_where: str = "",
) -> None:
    """UPDATE table SET name_col=new_name, size_col=new_size WHERE
    lower(name_col)=lower(old_name) AND lower(size_col)=lower(old_size).

    For rename cascades keyed on a (name, size) composite, e.g. an Items
    Master rename propagating into erp.po_lines.item_name/size. No-ops
    silently if `table` doesn't exist yet in this phase. `extra_where` is an
    optional caller-supplied SQL fragment appended to the WHERE clause (e.g.
    module_items.js's backfillProcessComponentItemRefs only rewrites
    SOURCE_TYPE 'ITEM' rows, never 'POOL' ones).
    """
    if not _table_exists(cur, table):
        return
    where_extra = _deleted_at_clause(cur, table)
    cur.execute(
        f"UPDATE {table} SET {name_col} = %s, {size_col} = %s "
        f"WHERE lower({name_col}) = lower(%s) AND lower({size_col}) = lower(%s){where_extra}{extra_where}",
        (new_name, new_size, old_name, old_size),
    )


def drop_composite_key_collisions(
    cur,
    table: str,
    scope_col: str,
    name_col: str,
    size_col: str,
    old_name: str,
    old_size: str,
    new_name: str,
    new_size: str,
) -> None:
    """DELETE each (old_name, old_size) row whose `scope_col` already holds a
    (new_name, new_size) row. Run immediately before rename_composite_key on
    a table unique over (scope_col, lower(name_col), lower(size_col)), where
    relabelling that row would duplicate its neighbour and abort the whole
    transaction -- an item merge where both items share a stock group.

    Only for rows that carry nothing beyond their key (membership): the row
    that survives already says everything the dropped one did. Requires an
    `id` column; `n.id <> o.id` stops a case-only rename ("Widget" ->
    "WIDGET") matching a row against itself and deleting it.
    """
    if not _table_exists(cur, table):
        return
    cur.execute(
        f"""
        DELETE FROM {table} o
        WHERE lower(o.{name_col}) = lower(%s) AND lower(o.{size_col}) = lower(%s)
          AND EXISTS (
              SELECT 1 FROM {table} n
              WHERE n.{scope_col} = o.{scope_col} AND n.id <> o.id
                AND lower(n.{name_col}) = lower(%s) AND lower(n.{size_col}) = lower(%s)
          )
        """,
        (old_name, old_size, new_name, new_size),
    )


def rename_bill_party(cur, old: str, new: str, *, extra_where: str) -> None:
    """Whom bills name, `extra_where` saying which bills. A bill number is
    used once per party, so two parties' bills can't always come together
    under one name; which one is meant is for the operator to say."""
    cur.execute(
        f"""
        SELECT o.bill_number FROM erp.bill_headers o
          JOIN erp.bill_headers n ON lower(n.bill_number) = lower(o.bill_number) AND n.id <> o.id
         WHERE o.deleted_at IS NULL AND n.deleted_at IS NULL
           AND lower(o.vendor) = lower(%s) AND lower(n.vendor) = lower(%s)
           {extra_where.format(bill="o")}
         ORDER BY o.id LIMIT 1
        """,
        (old, new),
    )
    if clash := cur.fetchone():
        raise ValueError(
            f'"{old}" and "{new}" both have a Bill #{clash["bill_number"]}. '
            "Change the number of one of them first."
        )
    cur.execute(
        f"""
        UPDATE erp.bill_headers h
           SET vendor = %s,
               vendor_id = (SELECT id FROM erp.vendors
                             WHERE lower(vendor_name) = lower(%s) AND deleted_at IS NULL)
         WHERE h.deleted_at IS NULL AND lower(h.vendor) = lower(%s)
           {extra_where.format(bill="h")}
        """,
        (new, new, old),
    )


# A Labor Job bill's "vendor" is a contractor.
LABOR_BILLS = (
    " AND EXISTS (SELECT 1 FROM erp.bill_lines l"
    " WHERE l.header_id = {bill}.id AND l.bill_type = 'LABOR')"
)


def rename_in_either_column(
    cur, table: str, column_a: str, column_b: str, old: str, new: str
) -> None:
    """Like rename_in_column, but for a value that may live in either of two
    columns on the same row (module_tags.js's PROCESS_COLOR_LINKS_COL: a
    paired color lives in COLOR_A or COLOR_B depending on which side of the
    (directional) link row it's on).
    """
    if not _table_exists(cur, table):
        return
    where_extra = _deleted_at_clause(cur, table)
    cur.execute(
        f"""
        UPDATE {table}
        SET {column_a} = CASE WHEN lower({column_a}) = lower(%(old)s) THEN %(new)s ELSE {column_a} END,
            {column_b} = CASE WHEN lower({column_b}) = lower(%(old)s) THEN %(new)s ELSE {column_b} END
        WHERE (lower({column_a}) = lower(%(old)s) OR lower({column_b}) = lower(%(old)s)){where_extra}
        """,
        {"old": old, "new": new},
    )
