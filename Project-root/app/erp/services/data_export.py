"""Everything the company has entered, as one Excel workbook, for a super admin.

The nightly snapshot (db_backup.py) is the backup: it restores the system, and
only a technician can open it. This is the copy a person can read.

A sheet for each table that has rows. Left out are sign-in secrets and the app's
own housekeeping (_HOUSEKEEPING, _is_secret); a photo or the logo is a note in its
cell, because a cell holds 32,767 characters. A new table is in it by itself,
which is why _is_secret goes by the column's name and not by a list of tables.
"""

from __future__ import annotations

import json
import tempfile
from datetime import date, datetime
from decimal import Decimal
from typing import IO

import psycopg2.extras
import xlsxwriter
from psycopg2 import sql

import database

_HOUSEKEEPING = {
    "app_settings",  # the backup's progress, and the hash of the recipe password
    "audit_finding_reviews",
    "audit_runs",
    "bom_access_tokens",
    "copy_computers",
    "ledger_audit_log",
    "migrations_applied",
    "password_reset_tokens",
    "rpc_mutations",
}

_LONGEST_CELL = 32_767
_MOST_ROWS = 1_048_575  # and the heading


def _is_secret(column: str) -> bool:
    return (
        "password_hash" in column
        or "secret" in column
        or column == "token"
        or column.endswith("_token")
    )


def _heading(name: str) -> str:
    return name.replace("_", " ").capitalize()


def _tables(cur) -> list[tuple[str, str, list[str]]]:
    cur.execute(
        """
        SELECT table_schema, table_name,
               array_agg(column_name::text ORDER BY ordinal_position)
        FROM information_schema.columns
        JOIN information_schema.tables USING (table_schema, table_name)
        WHERE table_schema IN ('erp', 'public') AND table_type = 'BASE TABLE'
        GROUP BY 1, 2 ORDER BY 2
        """
    )
    return [
        (schema, table, [name for name in columns if not _is_secret(name)])
        for schema, table, columns in cur.fetchall()
        if table not in _HOUSEKEEPING
    ]


def _write(sheet, row: int, column: int, value, formats) -> None:
    if value is None:
        return
    if isinstance(value, bool):
        sheet.write_string(row, column, "Yes" if value else "No")
    elif isinstance(value, (int, float, Decimal)) and abs(value) < 10**15:
        sheet.write_number(row, column, value)
    elif isinstance(value, datetime):
        sheet.write_datetime(row, column, value, formats["time"])
    elif isinstance(value, date):
        sheet.write_datetime(row, column, value, formats["day"])
    else:
        # Always as text: a name that begins with "=" is no formula.
        text = (
            json.dumps(value, ensure_ascii=False)
            if isinstance(value, (dict, list))
            else str(value)
        )
        if text.startswith("data:image/"):
            text = "(picture)"
        sheet.write_string(row, column, text[:_LONGEST_CELL])


def workbook() -> tuple[IO[bytes], int]:
    """The file, open at its beginning, and how many rows it has."""
    out = tempfile.TemporaryFile()
    book = xlsxwriter.Workbook(
        out, {"constant_memory": True, "remove_timezone": True, "nan_inf_to_errors": 1}
    )
    formats = {
        "bold": book.add_format({"bold": True}),
        "day": book.add_format({"num_format": "dd/mm/yyyy"}),
        "time": book.add_format({"num_format": "dd/mm/yyyy hh:mm"}),
    }
    contents = book.add_worksheet("Contents")
    contents.set_column(0, 0, 36)
    contents.write_row(0, 0, ("Sheet", "Rows"), formats["bold"])
    total = 0
    with database.get_conn() as (conn, cur):
        # One moment for all sheets, so a bill and its lines belong together.
        cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        listed = 0
        for schema, table, columns in _tables(cur):
            query = sql.SQL("SELECT {} FROM {} ORDER BY 1 LIMIT {}").format(
                sql.SQL(", ").join(map(sql.Identifier, columns)),
                sql.Identifier(schema, table),
                sql.Literal(_MOST_ROWS),
            )
            sheet, count = None, 0
            # Named, so that the rows come in parts and not all into memory.
            with conn.cursor(
                name="data_export", cursor_factory=psycopg2.extensions.cursor
            ) as rows:
                rows.execute(query)
                for count, row in enumerate(rows, start=1):
                    if sheet is None:
                        sheet = book.add_worksheet(_heading(table)[:31])
                        sheet.set_column(0, len(columns) - 1, 18)
                        sheet.freeze_panes(1, 0)
                        sheet.write_row(0, 0, map(_heading, columns), formats["bold"])
                    for column, value in enumerate(row):
                        _write(sheet, count, column, value, formats)
            listed += 1
            contents.write_string(listed, 0, _heading(table))
            contents.write_number(listed, 1, count)
            total += count
    book.close()
    out.seek(0)
    return out, total
