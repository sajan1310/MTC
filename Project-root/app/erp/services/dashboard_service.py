"""Dashboard, ported from Apps_Script/module_dashboard.js -- closes out
the port's "real feature" surface (only Audit, a backend-only cron job
with no UI, is left after this).

Read-only aggregator. It owns no table of its own -- no migration except
033_dashboard_date_indexes.sql, which indexes four OTHER modules' date
columns purely so the queries below can seek instead of scan.

Two kinds of number live here, and the split is deliberate:

  1. Aggregates that are a plain date-bounded rollup -- Bills/Returns/
     Wastage "this month vs last month", and the 30-day dispatch trend --
     are SQL, in the _*_TWO_MONTH_SQL / _DISPATCH_TREND_SQL constants,
     all sharing the one connection getDashboardData opens.

  2. Numbers whose derivation is genuinely intricate -- current stock
     (initial + billed - consumed, per item+size), ready-to-dispatch
     (completed final-stage lots less what already shipped), contractor
     balances, production lot status and the WIP pipeline, and the Open PO
     summary -- reuse the already-ported getter that owns that logic
     rather than re-deriving it in SQL here. Re-implementing them would
     mean two copies of some of the subtlest business rules in the system,
     silently drifting apart.

Group (1) used to be group (2): every KPI was derived by calling a
module's full getter and reducing the result in Python, so a dashboard
load pulled the ENTIRE bill, return, wastage and dispatch history into
memory -- O(all history), on an endpoint that auto-refreshes every 5
minutes per open browser tab -- to produce a handful of scalars. Those
four getter calls are gone. The remaining four are bounded by item count
and open-lot count rather than by history, and each is still called as a
full standalone RPC-style function with its own connection, matching the
established pattern elsewhere in this port (e.g.
production_service.get_process_wip_data calling
process_service.get_process_components_data the same way).

The SQL in group (1) must reproduce its source getter's DOCUMENT grouping
exactly -- a "bill" is a vendor+bill-number pair, not a header row -- so
each constant carries a comment naming the getter it mirrors. Deviating
there changes a KPI silently.

_month_window deliberately does NOT replicate a real, unintentional bug in
source's own last-month calculation (`last.setMonth(last.getMonth() - 1)`
incorrectly rolls into the wrong month on the 29th-31st of a month whose
predecessor is shorter -- e.g. March 31 minus one month lands around
March 2-3 in JS, not February). This is clearly accidental, not a design
choice worth preserving bug-for-bug.

There is deliberately NO caching layer in front of any of this. The app
runs 4 gunicorn workers (Procfile), so a process-local cache would let
consecutive refreshes land on different workers and show the user numbers
that jump backwards -- a worse failure than the latency it would save now
that the history scans are gone.

getMobileDashboard went the same way on 2026-11-06. It loaded the full
production and dispatch histories -- getProductionData's every lot with its
components, 8 MB by then -- for two counters and five activity rows. Phones
call it on every Home visit. On the cold morning of 2026-11-06 it took 66
and 117 s and then failed, because building that list outlasted Postgres's
idle-in-transaction limit. The two counters are now COUNT queries, and the
activity rows two LIMIT 5 reads (see _get_recent_activity for why five of
each give exactly the old top five). Low stock still comes from
getStockData, as on the desktop dashboard.

getMobileDashboard's userEmail reuses a small
current_user.get_current_user_email() helper (mirrors the existing
get_current_user_id() in the same module) rather than a DB round-trip --
Flask-Login's current_user already carries .email.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import psycopg2.extras

import database
from . import bill_service
from . import contractors_service
from . import dispatch_service
from . import lot_receipts
from . import po_service
from . import process_service
from . import stock_service
from .current_user import get_current_user_email
from .. import config_maps
from .. import date_utils
from ..envelope import build_response
from ..registry import rpc_method

# The two halves of "open work", now told apart everywhere the dashboard
# draws them. "In Progress" is material actually on the floor; "Pending" is
# a lot that has been logged but not started. Folding both into one WIP
# pipeline overstated every stage total with work nobody had touched yet,
# which is exactly the number a shop floor reads to decide where to go
# next. They are still fetched together -- one query, one process-master
# read -- and only split when the payload is built.
_STATUS_PENDING = "Pending"
_STATUS_IN_PROGRESS = "In Progress"
_ACTIVE_PRODUCTION_STATUSES = (_STATUS_PENDING, _STATUS_IN_PROGRESS)

_T = config_maps.TABLE_NAMES

# One row per Bill document, exactly as bill_service._load_bill_list groups
# them: keyed on lower/trimmed vendor + bill number (NOT header id -- two
# headers sharing a vendor+number are one bill to that getter), dated from
# the lowest-id header in the group (its "first row ORDER BY h.id, l.id"),
# and valued as the sum of per-line ROUND(qty * price * (1 + gst%), 2).
#
# btrim() trims spaces where the Python str.strip() it replaces trimmed all
# whitespace. Vendor names and bill numbers reach the DB through web form
# input, so a leading tab or newline is not a case that occurs; if one ever
# did, it would group as its own document rather than corrupt a total.
#
# Rounding note: the Python it replaces rounds each line in float and uses
# banker's rounding; Postgres rounds numeric half-away-from-zero. The two
# can differ by one paisa on a line whose exact total lands on a half-paisa
# boundary -- accepted deliberately, since the alternative is shipping the
# whole bill ledger to Python on every dashboard load to save a rounding
# case worth <= Rs 0.01 on a headline KPI.
_BILLS_TWO_MONTH_SQL = f"""
    SELECT (array_agg(h.bill_date ORDER BY h.id))[1] AS doc_date,
           SUM(ROUND(l.qty * l.price * (1 + l.gst_rate_pct / 100.0), 2)) AS amount
    FROM {_T["BILL_HEADERS"]} h
    JOIN {_T["BILL_LINES"]} l ON l.header_id = h.id
    WHERE h.deleted_at IS NULL
      AND h.bill_date >= %s AND h.bill_date < %s
    GROUP BY btrim(lower(h.vendor)) || '|' || btrim(lower(h.bill_number))
"""

# One row per Return document -- return_service._load_return_list keys on a
# bare return_number (no lower/trim), so this GROUP BY must not add either.
_RETURNS_TWO_MONTH_SQL = f"""
    SELECT (array_agg(h.return_date ORDER BY h.id))[1] AS doc_date,
           SUM(ROUND(l.qty * l.price, 2)) AS amount
    FROM {_T["RETURN_HEADERS"]} h
    JOIN {_T["RETURN_LINES"]} l ON l.header_id = h.id
    WHERE h.deleted_at IS NULL
      AND h.return_date >= %s AND h.return_date < %s
    GROUP BY h.return_number
"""

# One row per Wastage document. "amount" here is a QUANTITY, not money --
# the Wastage KPI trends units wasted, and wastage_service sums raw qty per
# document with no per-line rounding, so neither does this.
_WASTAGE_TWO_MONTH_SQL = f"""
    SELECT (array_agg(h.wastage_date ORDER BY h.id))[1] AS doc_date,
           SUM(l.qty) AS amount
    FROM {_T["WASTAGE_HEADERS"]} h
    JOIN {_T["WASTAGE_LINES"]} l ON l.header_id = h.id
    WHERE h.deleted_at IS NULL
      AND h.wastage_date >= %s AND h.wastage_date < %s
    GROUP BY h.wastage_id
"""

# Dispatched qty per day. getDispatchData is a FLAT per-line record set, so
# summing l.qty per header date is the same total the Python bucketing
# produced -- with no header/line grouping step to replicate.
_DISPATCH_TREND_SQL = f"""
    SELECT h.dispatch_date AS d, SUM(l.qty) AS qty
    FROM {_T["DISPATCH_HEADERS"]} h
    JOIN {_T["DISPATCH_LINES"]} l ON l.header_id = h.id
    WHERE h.deleted_at IS NULL
      AND h.dispatch_date >= %s AND h.dispatch_date <= %s
    GROUP BY h.dispatch_date
"""

_DISPATCH_TREND_DAYS = 30

# Rows in the phone Home's "recent activity" list.
_MOBILE_ACTIVITY_ROWS = 5

# The newest lots, in getProductionData's own order: date, then id, newest
# first (production_service.get_production_data sorts on (dateRaw, rowIdx)).
_RECENT_LOTS_SQL = f"""
    SELECT id, production_date, qty, status, lot_number, process_id
    FROM {_T["PRODUCTION"]}
    WHERE deleted_at IS NULL AND production_date IS NOT NULL
    ORDER BY production_date DESC, id DESC
    LIMIT %s
"""

# The newest dispatch LINES, in getDispatchData's own order: date, then
# dispatch number, then line id, newest first. COLLATE "C" because that sort
# compared the numbers as Python strings (code point by code point), which a
# locale collation does not do for punctuation or case.
_RECENT_DISPATCH_LINES_SQL = f"""
    SELECT h.dispatch_number, h.dispatch_date, h.client_name, l.id AS line_id, l.qty
    FROM {_T["DISPATCH_HEADERS"]} h
    JOIN {_T["DISPATCH_LINES"]} l ON l.header_id = h.id
    WHERE h.deleted_at IS NULL AND h.dispatch_date IS NOT NULL
    ORDER BY h.dispatch_date DESC, h.dispatch_number COLLATE "C" DESC, l.id DESC
    LIMIT %s
"""

# Today's dispatches, each counted once however many lines it has -- the
# owner's call on 2026-11-06. The phone's tile used to count lines (it summed
# getDispatchData, which is one record per line), so a three-line dispatch
# read as three. The join keeps to dispatches that carry a line, the same
# ones the line count saw.
_TODAYS_DISPATCHES_SQL = f"""
    SELECT count(DISTINCT h.id) AS n
    FROM {_T["DISPATCH_HEADERS"]} h
    JOIN {_T["DISPATCH_LINES"]} l ON l.header_id = h.id
    WHERE h.deleted_at IS NULL AND h.dispatch_date = %s
"""


def _round2(n: float) -> float:
    return round(n, 2)


def _get_open_po_summary(cur) -> dict:
    billed_map = bill_service._aggregate_billed_base_qty_by_po(cur)
    pos = po_service._load_po_list(cur, billed_map)

    open_count = 0
    open_value = 0.0
    for po in pos:
        # The PO Ledger's own pendingQty: in each line's unit, identical lines
        # sharing their bills, nothing on a PO completed or cancelled by hand.
        # Valued at the line's own price for that unit -- a stored base rate
        # can be off by the unit's factor (a line saved while its unit was
        # missing holds Rs 100 a Gross as Rs 100 a piece).
        open_lines = [item for item in po["items"] if item["pendingQty"] > 0.0001]
        if open_lines:
            open_count += 1
            open_value += sum(item["pendingQty"] * item["price"] for item in open_lines)

    return {"count": open_count, "value": _round2(open_value)}


def _month_window() -> tuple:
    """(last_month_start, this_month_start, next_month_start).

    Every two-month KPI queries the half-open range
    [last_month_start, next_month_start), then splits the rows it gets back
    on this_month_start. Deliberately does NOT replicate a real, unintentional
    bug in the Apps Script source's own last-month calculation
    (`last.setMonth(last.getMonth() - 1)` rolls into the wrong month on the
    29th-31st of a month whose predecessor is shorter): stepping back one day
    from the 1st lands on the previous calendar month unconditionally.
    """
    this_start = date.today().replace(day=1)
    last_start = (this_start - timedelta(days=1)).replace(day=1)
    next_start = (this_start + timedelta(days=32)).replace(day=1)
    return last_start, this_start, next_start


def _summarize_two_months(cur, sql: str) -> dict:
    """Run a two-month rollup query and split its rows into this/last month.

    `sql` takes (window_start, window_end) and returns one row per ledger
    DOCUMENT with columns `doc_date` and `amount` -- see the three
    _*_TWO_MONTH_SQL constants, each of which reproduces its own ledger
    getter's document grouping. Splitting the two months in Python rather
    than with a second GROUP BY keeps those queries readable and costs
    nothing: the result is already narrowed to two months of documents.

    This replaces a version that pulled every bill/return/wastage record
    ever written through that module's full getter and bucketed the lot in
    Python -- an O(all history) scan per dashboard load, for two months of
    numbers.
    """
    last_start, this_start, next_start = _month_window()
    cur.execute(sql, (last_start, next_start))

    this_count = last_count = 0
    this_value = last_value = 0.0
    for row in cur.fetchall():
        amount = float(row["amount"] or 0)
        if row["doc_date"] >= this_start:
            this_count += 1
            this_value += amount
        else:
            last_count += 1
            last_value += amount

    return {
        "thisMonth": {"count": this_count, "value": _round2(this_value)},
        "lastMonth": {"count": last_count, "value": _round2(last_value)},
    }


def _stage_group_title(model_name: str, color, size) -> str:
    """Title of one breakdown row inside a stage, in narrowing order: what
    is being made, in which colour, in which size.

    `color` was previously dropped, and that is why almost every stage in
    the WIP pipeline rendered a single group labelled "Unspecified". Two
    facts combine to produce it: productName is written ONLY for a
    final-stage process (production_service._save, `... if is_final_stage
    else ""`), so every intermediate stage -- fitting, painting, packing --
    stores an empty one; and `size` is optional on a colour breakdown entry
    while `color` is mandatory (save_production rejects a breakdown whose
    entries have no colour, and silently drops any entry that does). So for
    an intermediate colour-tracked lot both of the parts this used to read
    were empty and the one part that was always populated went unused --
    collapsing a real per-colour split into one "Unspecified" bucket that
    merely restated the stage total.

    "Unspecified" still appears, correctly, for a lot with no breakdown at
    all on a non-final stage: nothing about that lot is tagged.
    """
    parts = [model_name, str(color or "").strip(), str(size or "").strip()]
    return " ".join(x for x in parts if x) or "Unspecified"


def _build_stages(lots: list, processes: list, today: date) -> list:
    """`lots` folded into one entry per process stage, in process sequence.

    The caller narrows `lots` first -- to one status, and for a date group
    to one date as well -- so the same fold serves both the stage totals and
    each day's share of them.

    Each stage carries `oldestDays`, the age of the oldest lot sitting in
    it. Units alone say how much is somewhere; age says whether it is
    moving. A stage holding 400 units logged this morning is a busy stage;
    one holding 40 units logged three weeks ago is a stuck one, and the old
    rollup could not tell those apart.

    Units are the ones each lot counts. A mudguard or kit colour recorded
    beside the frames is the same cycles again, so adding it read 274 units
    in progress as 304.

    Lot counts are counts of DISTINCT lots. They used to be counts of
    colour-breakdown ENTRIES -- one `+= 1` per breakdown row -- so a single
    lot split across four colours reported itself as four lots, and the
    pipeline summary's "N lots" was inflated by exactly the amount of
    colour tracking the shop does.
    """
    # {process_key: {group title: {"qty", "lots": {lot id, ...}}}}
    groups_by_process: dict = {}
    # {process_key: {lot id, ...}} -- a lot spanning several groups is still
    # one lot at its stage.
    lots_by_process: dict = {}
    # {process_key: earliest production_date seen}
    oldest_by_process: dict = {}

    for lot in lots:
        process_key = str(lot.get("processId") or "").strip().lower()
        if not process_key:
            continue

        lot_id = lot.get("rowIdx")
        bucket = groups_by_process.setdefault(process_key, {})
        lots_by_process.setdefault(process_key, set()).add(lot_id)
        model_name = str(lot.get("productName") or "").strip()
        breakdown = [
            cb
            for cb in lot.get("colorBreakdown") or []
            if cb.get("countsTowardTotal") is not False
        ]

        lot_date = date_utils.to_safe_date(lot.get("date"))
        if lot_date:
            seen = oldest_by_process.get(process_key)
            if seen is None or lot_date < seen:
                oldest_by_process[process_key] = lot_date

        def add_to_group(
            color, size, qty, bucket=bucket, model_name=model_name, lot_id=lot_id
        ):
            entry = bucket.setdefault(
                _stage_group_title(model_name, color, size), {"qty": 0.0, "lots": set()}
            )
            entry["qty"] += qty
            entry["lots"].add(lot_id)

        if breakdown:
            for cb in breakdown:
                add_to_group(cb.get("color"), cb.get("size"), float(cb.get("qty") or 0))
        else:
            add_to_group("", "", float(lot.get("qty") or 0))

    stages = []
    for p in processes:
        process_key = p["processId"].strip().lower()
        total_lot_count = len(lots_by_process.get(process_key, ()))
        if total_lot_count == 0:
            continue
        groups = sorted(
            (
                {
                    "title": title,
                    "qty": _round2(entry["qty"]),
                    "lotCount": len(entry["lots"]),
                }
                for title, entry in groups_by_process.get(process_key, {}).items()
            ),
            key=lambda g: g["qty"],
            reverse=True,
        )
        oldest = oldest_by_process.get(process_key)
        stages.append(
            {
                "processId": p["processId"],
                "processName": p["processName"],
                # The stage chart bands its columns by this. Six distinct
                # values across 262 processes, so it is the one grouping
                # here with a low enough cardinality to label an axis -- a
                # process NAME cannot be labelled under a thin column, but
                # "Packing" over a band of them can.
                "processType": p.get("processType") or "",
                "sequence": p["sequence"],
                "totalQty": _round2(sum(g["qty"] for g in groups)),
                "totalLotCount": total_lot_count,
                "oldestDays": max(0, (today - oldest).days) if oldest else None,
                "groups": groups,
            }
        )
    stages.sort(key=lambda p: p["sequence"])
    return stages


def _get_stage_rollups(production_lots: list) -> dict:
    """Per-process rollups keyed by lot status, in process sequence.

    Returns {"In Progress": {"stages", "byDate"}, "Pending": {...}} -- the
    WIP pipeline and the Upcoming Lots queue respectively. Both statuses
    share a single process-master read, the only query this function makes;
    the alternative (a per-status version called twice) would double it.

    `stages` is one entry per stage over all of that status's lots: what
    the stage chart and the section's totals read. `byDate` is the same
    fold again, one group per production date, so the cards can say WHEN
    each lot was logged rather than merging a lot from last week into the
    same card as one from this morning -- which is what made a stage's age
    badge the only clue that anything there was old. Oldest date first (the
    user's call, 2026-10-01): in a queue, what has waited longest is what
    to start, or chase, first.
    """
    processes = process_service.get_process_data(True)["data"]
    today = date.today()

    rollups: dict = {}
    for status in _ACTIVE_PRODUCTION_STATUSES:
        lots = [lot for lot in production_lots or [] if lot.get("status") == status]

        by_day: dict = {}
        for lot in lots:
            by_day.setdefault(date_utils.to_safe_date(lot.get("date")), []).append(lot)

        date_groups = []
        # An undated lot cannot be placed in time, so it goes last rather
        # than being dropped -- its units are still part of the totals.
        for day in sorted(by_day, key=lambda d: (d is None, d or date.min)):
            stages = _build_stages(by_day[day], processes, today)
            if not stages:
                # Every lot that day sits on a process no longer in Process
                # Master; the stage totals leave those out too.
                continue
            date_groups.append(
                {
                    "date": day.isoformat() if day else "",
                    "ageDays": max(0, (today - day).days) if day else None,
                    "totalQty": _round2(sum(s["totalQty"] for s in stages)),
                    "totalLotCount": sum(s["totalLotCount"] for s in stages),
                    "stages": stages,
                }
            )

        rollups[status] = {
            "stages": _build_stages(lots, processes, today),
            "byDate": date_groups,
        }

    return rollups


def _get_production_status_breakdown(cur) -> list:
    """Lot counts per status, counted by the database (PERF-006).

    This used to fold a list of EVERY production lot -- fetched by
    get_production_data(), whose row mapper parses each lot's JSONB columns --
    into a dict of counts. At five years of volume that is thousands of rows
    and thousands of json.loads() calls to produce a handful of integers.
    """
    table = config_maps.TABLE_NAMES.get("PRODUCTION")
    if not table:
        return []
    cur.execute(
        f"""
        SELECT COALESCE(NULLIF(btrim(status), ''), 'Pending') AS status, count(*) AS n
        FROM {table}
        WHERE deleted_at IS NULL
        GROUP BY 1
        """
    )
    return [{"status": row["status"], "count": int(row["n"])} for row in cur.fetchall()]


def _get_active_production_kpis(cur) -> dict:
    """Open-lot counts and the oldest open lot's date, split by status.

    Returns {"count", "inProgressCount", "pendingCount", "oldestDate"} --
    `count` staying the combined open-lot total the "Production" tile has
    always shown, with the two halves alongside it so that tile can say how
    the total divides between work on the floor and work still queued.
    Without the split it read "Production In Progress: 11" directly above a
    pipeline totalling 8 lots.

    All of it was derived by materialising every lot and filtering in
    Python; the GROUP BY costs nothing over the single-row count it
    replaces.
    """
    empty = {"count": 0, "inProgressCount": 0, "pendingCount": 0, "oldestDate": None}
    table = config_maps.TABLE_NAMES.get("PRODUCTION")
    if not table:
        return empty
    cur.execute(
        f"""
        SELECT status, count(*) AS n, min(production_date) AS oldest
        FROM {table}
        WHERE deleted_at IS NULL AND status = ANY(%s)
        GROUP BY status
        """,
        (list(_ACTIVE_PRODUCTION_STATUSES),),
    )

    kpis = dict(empty)
    by_status = {
        _STATUS_IN_PROGRESS: "inProgressCount",
        _STATUS_PENDING: "pendingCount",
    }
    oldest_dates = []
    for row in cur.fetchall():
        n = int(row["n"] or 0)
        kpis["count"] += n
        key = by_status.get(row["status"])
        if key:
            kpis[key] = n
        if row["oldest"]:
            oldest_dates.append(row["oldest"])
    if oldest_dates:
        kpis["oldestDate"] = min(oldest_dates)
    return kpis


def _get_active_production_lots(cur) -> list:
    """Only the lots the two stage rollups actually draw, with only the
    columns they read (PERF-006).

    _get_stage_rollups discards every non-active lot on its first line, so
    fetching completed and cancelled history to throw it away is pure cost --
    and the row mapper it went through parses each lot's components_consumed
    and custom_components JSONB, neither of which the rollups touch.
    Active lots are a small minority of a mature table.
    """
    table = config_maps.TABLE_NAMES.get("PRODUCTION")
    if not table:
        return []
    cur.execute(
        f"""
        SELECT id, production_date, process_id, product_name, qty, color_breakdown, status
        FROM {table}
        WHERE deleted_at IS NULL AND status = ANY(%s)
        """,
        (list(_ACTIVE_PRODUCTION_STATUSES),),
    )
    rows = cur.fetchall()
    # What has already come back is not work in progress any more: a lot
    # received in part (migration 055) is on the floor for its balance only.
    receipts_by_lot = lot_receipts.load_receipts(cur, [row["id"] for row in rows])
    lots = []
    for row in rows:
        qty = float(row["qty"] or 0)
        breakdown = row["color_breakdown"] or []
        receipts = receipts_by_lot.get(row["id"])
        if receipts:
            qty, breakdown = lot_receipts.outstanding(
                breakdown, qty, lot_receipts.received_amounts(receipts)
            )
        lots.append(
            {
                # id and production_date are read by _get_stage_rollups only:
                # the first so a colour-split lot counts once rather than once
                # per colour, the second for each stage's oldest-lot age.
                "rowIdx": row["id"],
                "date": row["production_date"],
                "status": row["status"],
                "processId": row["process_id"] or "",
                "productName": row["product_name"] or "",
                "qty": qty,
                "colorBreakdown": breakdown,
            }
        )
    return lots


def _get_dispatch_trend(cur) -> list:
    """Dispatched qty for each of the last 30 days, oldest first.

    Asks Postgres for just that window instead of summing the entire
    dispatch history in Python; days with no dispatch still get an explicit
    0 row, so the client always renders a fixed-width 30-point series.
    """
    today = date.today()
    start = today - timedelta(days=_DISPATCH_TREND_DAYS - 1)

    cur.execute(_DISPATCH_TREND_SQL, (start, today))
    qty_by_date = {row["d"]: float(row["qty"] or 0) for row in cur.fetchall()}

    trend = []
    for i in range(_DISPATCH_TREND_DAYS):
        day = start + timedelta(days=i)
        trend.append({"date": day.isoformat(), "qty": _round2(qty_by_date.get(day, 0))})
    return trend


@rpc_method("getDashboardData")
def get_dashboard_data():
    # Four getters that used to be called here -- getBillData, getReturnData,
    # getWastageData and getDispatchData -- are gone: each returned its
    # module's ENTIRE history so this function could derive a two-month
    # rollup or a 30-day trend from it. Those four are now date-bounded SQL
    # aggregates sharing the single connection opened below. The four that
    # remain derive genuinely intricate per-row state (current stock from
    # billed/consumed maps, ready-to-dispatch from completed final-stage
    # lots less dispatched, contractor balances, lot status/pipeline) and
    # are reused rather than re-implemented in SQL.
    # PRODUCTION no longer comes through get_production_data() (PERF-006).
    #
    # That call returned EVERY lot ever recorded, each mapped through
    # _row_to_production_record, which parses two JSONB columns per row. At
    # five years of volume it was the single most expensive part of this
    # request -- profiled at 486ms of a 789ms dashboard, including ~18,000
    # json.loads() calls -- and all three things the dashboard derives from it
    # are either a pure aggregate (lot counts, oldest active date) or need
    # only the small minority of lots in an ACTIVE status (the WIP pipeline).
    # Both are now asked of the database directly, below.
    stock_records = stock_service.get_stock_data()["data"]
    ready_records = dispatch_service.get_ready_to_dispatch_data()["data"]
    contractor_ledger = contractors_service.get_contractor_ledger_data()["data"]

    low_stock_full = sorted(
        (
            {
                "name": item["name"],
                "size": item["size"],
                "currentStock": item["currentStock"],
                "threshold": item["threshold"],
                "deficit": _round2(item["threshold"] - item["currentStock"]),
            }
            for item in stock_records
            if item["isLowStock"]
        ),
        key=lambda i: i["deficit"],
        reverse=True,
    )
    low_stock_items = low_stock_full[:10]
    low_stock_total_deficit = _round2(sum(max(i["deficit"], 0) for i in low_stock_full))

    # Filled from SQL inside the connection block below.
    pending_production_count = 0
    in_progress_production_count = 0
    queued_production_count = 0
    oldest_pending_production_days = None
    active_production_lots: list = []
    production_status_breakdown: list = []

    ready_to_dispatch_units = sum(max(r["readyQty"], 0) for r in ready_records)
    ready_to_dispatch_full = sorted(
        (
            {
                "productId": r["productId"],
                "productName": r["productName"],
                "readyQty": _round2(r["readyQty"]),
            }
            for r in ready_records
            if r["readyQty"] > 0.0001
        ),
        key=lambda r: r["readyQty"],
        reverse=True,
    )
    ready_to_dispatch_items = ready_to_dispatch_full[:10]

    contractor_payables_full = sorted(
        (
            {
                "contractorName": c["contractorName"],
                "balanceDue": _round2(c["balanceDue"]),
            }
            for c in contractor_ledger
            if c["balanceDue"] > 0.0001
        ),
        key=lambda c: c["balanceDue"],
        reverse=True,
    )
    contractor_payables_due = contractor_payables_full[:10]

    # One connection for every aggregate that can be expressed as SQL.
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        open_po_summary = _get_open_po_summary(cur)
        bills_months = _summarize_two_months(cur, _BILLS_TWO_MONTH_SQL)
        returns_months = _summarize_two_months(cur, _RETURNS_TWO_MONTH_SQL)
        wastage_months = _summarize_two_months(cur, _WASTAGE_TWO_MONTH_SQL)
        dispatch_trend = _get_dispatch_trend(cur)

        # Production, on this same connection (PERF-006).
        active_kpis = _get_active_production_kpis(cur)
        pending_production_count = active_kpis["count"]
        in_progress_production_count = active_kpis["inProgressCount"]
        queued_production_count = active_kpis["pendingCount"]
        if active_kpis["oldestDate"]:
            oldest = date_utils.to_safe_date(active_kpis["oldestDate"])
            if oldest:
                oldest_pending_production_days = max(0, (date.today() - oldest).days)
        production_status_breakdown = _get_production_status_breakdown(cur)
        active_production_lots = _get_active_production_lots(cur)

    total_contractor_payable_due = sum(
        max(c["balanceDue"], 0) for c in contractor_ledger
    )

    stage_rollups = _get_stage_rollups(active_production_lots)

    return build_response(
        True,
        {
            "generatedAt": datetime.now(timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
            "kpis": {
                "openPoCount": open_po_summary["count"],
                "openPoValue": open_po_summary["value"],
                "billsThisMonthCount": bills_months["thisMonth"]["count"],
                "billsThisMonthValue": bills_months["thisMonth"]["value"],
                "billsLastMonthCount": bills_months["lastMonth"]["count"],
                "billsLastMonthValue": bills_months["lastMonth"]["value"],
                "returnsThisMonthCount": returns_months["thisMonth"]["count"],
                "returnsThisMonthValue": returns_months["thisMonth"]["value"],
                "returnsLastMonthCount": returns_months["lastMonth"]["count"],
                "returnsLastMonthValue": returns_months["lastMonth"]["value"],
                "wastageThisMonthCount": wastage_months["thisMonth"]["count"],
                "wastageThisMonthQty": wastage_months["thisMonth"]["value"],
                "wastageLastMonthCount": wastage_months["lastMonth"]["count"],
                "wastageLastMonthQty": wastage_months["lastMonth"]["value"],
                "lowStockCount": len(low_stock_full),
                "lowStockTotalDeficit": low_stock_total_deficit,
                "pendingProductionCount": pending_production_count,
                "inProgressProductionCount": in_progress_production_count,
                "queuedProductionCount": queued_production_count,
                "oldestPendingProductionDays": oldest_pending_production_days,
                "readyToDispatchUnits": _round2(ready_to_dispatch_units),
                "readyToDispatchProductCount": len(ready_to_dispatch_full),
                "contractorPayablesDue": _round2(total_contractor_payable_due),
                "contractorPayablesCount": len(contractor_payables_full),
            },
            # Only ACTIVE lots reach the rollups -- they discard every other
            # status on their first line anyway (PERF-006) -- and the two
            # active statuses go to two different places on the page: the WIP
            # pipeline draws what is genuinely on the floor, Upcoming Lots
            # draws what is queued behind it.
            "pipeline": stage_rollups[_STATUS_IN_PROGRESS]["stages"],
            "upcoming": stage_rollups[_STATUS_PENDING]["stages"],
            # The same lots by production date, oldest first: what the
            # cards draw. The two lists above stay whole for the stage
            # chart and the phone's Home, which read stage totals.
            "pipelineByDate": stage_rollups[_STATUS_IN_PROGRESS]["byDate"],
            "upcomingByDate": stage_rollups[_STATUS_PENDING]["byDate"],
            "productionStatusBreakdown": production_status_breakdown,
            "dispatchTrend": dispatch_trend,
            "lowStockItems": low_stock_items,
            "lowStockTotalCount": len(low_stock_full),
            "contractorPayables": contractor_payables_due,
            "contractorPayablesTotalCount": len(contractor_payables_full),
            "readyToDispatchItems": ready_to_dispatch_items,
            "readyToDispatchTotalCount": len(ready_to_dispatch_full),
        },
    )


def _get_recent_activity(cur, limit: int) -> list:
    """The `limit` newest lots and dispatch lines, newest first.

    What this replaces built one entry per lot and per dispatch line, from
    the full lists in their getters' own order -- lots first, then lines --
    and stable-sorted the combined list by date, newest first. Both lists
    were already newest-first, so ties kept that order: on one day, its lots
    by id, then its lines by dispatch number and id.

    So the top `limit` of that sort take at most `limit` from each list, and
    only ever its first ones: anything ahead of a row in its own list is at
    least as new, and so is ahead of it in the merge too. Reading the first
    `limit` of each, in the same order, and merging them the same way gives
    the same rows -- without the two histories.
    """
    activity = []
    cur.execute(_RECENT_LOTS_SQL, (limit,))
    for row in cur.fetchall():
        activity.append(
            {
                "type": "production",
                "title": row["lot_number"] or row["process_id"] or "",
                "subtitle": f"{float(row['qty'])} unit(s) · {row['status'] or ''}",
                "dateRaw": date_utils.to_iso_string(row["production_date"]) or "",
            }
        )
    cur.execute(_RECENT_DISPATCH_LINES_SQL, (limit,))
    for row in cur.fetchall():
        activity.append(
            {
                "type": "dispatch",
                "title": row["dispatch_number"] or "",
                "subtitle": f"{row['client_name'] or 'Direct supply'} · {float(row['qty'])} unit(s)",
                "dateRaw": date_utils.to_iso_string(row["dispatch_date"]) or "",
            }
        )
    activity.sort(key=lambda a: a["dateRaw"], reverse=True)
    return activity[:limit]


@rpc_method("getMobileDashboard")
def get_mobile_dashboard():
    # Same reader as the desktop's "Low-stock alerts" tile. Called before the
    # connection below is opened, not inside it: it opens its own.
    stock_records = stock_service.get_stock_data()["data"]
    low_stock_count = sum(1 for s in stock_records if s["isLowStock"])

    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        # The open-lot total the desktop's Production tile shows: lots whose
        # status is exactly Pending or In Progress.
        pending_production_count = _get_active_production_kpis(cur)["count"]
        cur.execute(_TODAYS_DISPATCHES_SQL, (date.today(),))
        todays_dispatch_count = int(cur.fetchone()["n"] or 0)
        recent_activity = _get_recent_activity(cur, _MOBILE_ACTIVITY_ROWS)

    return build_response(
        True,
        {
            "pendingProductionCount": pending_production_count,
            "todaysDispatchCount": todays_dispatch_count,
            "lowStockCount": low_stock_count,
            "recentActivity": recent_activity,
            "appVersion": config_maps.APP_VERSION,
            "userEmail": get_current_user_email(),
        },
    )
