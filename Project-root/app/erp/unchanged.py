"""Answering "nothing has changed" in place of a whole list.

The screens hold whole lists: search, totals and the matching of bills to
orders all run over every row in the browser, so a list cannot be sent a page
at a time without giving those up. But most reads of a list come back exactly
as they did the time before. Someone opens Bills, looks at a PO and goes back:
half a second of work and ten megabytes of JSON, for what the page already has.

So a list goes out with the version of the data it was read from
(X-Data-Version), the browser sends that back the next time it asks
(api.js, `known`), and while the version is the same the answer is one line.

What makes a version
--------------------
`pg_current_snapshot()` is the same text for as long as no transaction that
wrote anything has ended, anywhere on this database server. There is nothing
to maintain -- no trigger to add with the next table, no table to forget --
and it can only err towards sending a list that had not changed. It is read
BEFORE the list, so a save landing in between makes the version too old, never
too new.

The rest is what an answer depends on besides the data: who is asking and what
they may see of prices, the code that builds it, and the clock. The clock
counts in steps of KEPT_SECONDS. Several figures are "as of today", and midnight
in this time zone falls on a step; and nothing here can be more than one step
out of date, whatever else it turns out to depend on.
"""

from __future__ import annotations

import hashlib
import time
from pathlib import Path

import database

# The reads that are worth it: a whole table's worth, or slow to work out.
# Each takes no arguments and answers from the database alone. One that read
# a file, or a clock finer than the day, would not belong here.
WHOLE_LISTS = frozenset(
    {
        "getAllProcessColorGroups",
        "getBillData",
        "getDashboardData",
        "getDispatchData",
        "getInspectionLots",
        "getItemRates",
        "getItemsData",
        "getMobileDashboard",
        "getPOData",
        "getProcessComponentsData",
        "getProductionList",
        "getStockData",
    }
)

KEPT_SECONDS = 600


def _code_version() -> str:
    """A hash of the application's own code. A deploy that brings no migration
    leaves the database as it was, and may still answer differently. Of the
    contents, not the dates: those differ between servers running the same
    release, and each would answer the other's version with the whole list."""
    app_folder = Path(__file__).resolve().parents[1]
    code = hashlib.sha256()
    for path in sorted(app_folder.rglob("*.py")):
        code.update(path.relative_to(app_folder).as_posix().encode("utf-8"))
        code.update(path.read_bytes())
    return code.hexdigest()


_CODE = _code_version()


def version(user, prices) -> str | None:
    """The version of everything this user would be sent now, or None if it
    cannot be told (the list is then simply sent)."""
    try:
        with database.get_conn(autocommit=True) as (_conn, cur):
            cur.execute(
                "SELECT pg_current_snapshot()::text, pg_postmaster_start_time()::text"
            )
            data, server = cur.fetchone()
    except Exception:  # noqa: BLE001 -- the list's own read reports what is wrong
        return None
    made_from = [
        data,
        server,  # the counter starts lower on a restored server
        _CODE,
        str(user.get_id()),
        str(getattr(user, "role", "")),
        str(prices),
        str(int(time.time() // KEPT_SECONDS)),
    ]
    return hashlib.sha256("\n".join(made_from).encode("utf-8")).hexdigest()[:32]
