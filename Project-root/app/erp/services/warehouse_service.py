"""Warehouse Pool Opening + Warehouse Pool, ported from
Apps_Script/module_warehouse.js. Opens the "in-process inventory" side of
Phase 3 manufacturing -- see migrations/erp/014_warehouse_pool.sql.

Registering WAREHOUSE_POOL_OPENING activates three dormant guarded
cascades/guards from earlier phases with zero code changes:
tags_service._rename_color_everywhere (color rename -> the color column),
process_service._rename_pool_output_item_name_everywhere (Output Item Name
rename -> output_item_name), and process_service._get_process_ids_in_use
(a Process delete-guard). All three were written against this exact
schema's to_snake_case(...) column names.

Warehouse Pool itself is a materialized/cached table -- fully truncated
and rewritten by _recalculate_warehouse_pool() on every mutating call, NOT
computed live like this project's own Stock. getWarehousePoolData (a
plain read) never triggers a rebuild.

Pass 1 (credit Completed lots' output) and Pass 2 (debit POOL-sourced
consumption) landed in Phase 3g (Production), extending Phase 3e's Pass-0
`buckets` accumulator with two more loops rather than rewriting it, guarded
via `TABLE_NAMES.get("PRODUCTION")`. Pass 3 (debit finished-goods buckets
by Dispatch quantity, including the greedy multi-color-bucket drain for a
tagged/untagged key that spans more than one color) landed in Phase 4a
(Dispatch), guarded via `TABLE_NAMES.get("DISPATCH_HEADERS"/"DISPATCH_
LINES")` the same way -- Dispatch itself moved from a flat table to
header+lines in migration 023, so Pass 3 reads a join now, but the
aggregation algorithm is unchanged (see the query's own comment). Pass 2b
debits processed goods written off as wastage (migration 048) and those sent
back to a vendor (migration 062).

getPoolAvailableQty is a genuine exception to this port's usual
{success, data, message} envelope: the source function returns a bare
number, not buildResponse(...) -- same "genuine exception" category as
getNextProcessId/getNextProductId, ported verbatim. getPoolAvailableQtyMap
is an internal batch-read optimization (its own doc comment frames it as
"use this instead of calling getPoolAvailableQty() in a loop" -- advice
for other SERVER code, not a UI consumer) -- ported as a plain Python
helper, not RPC-exposed. _checkPoolCreditRemovalWarning is real as of
Phase 3g too, now that deleteProduction/deleteProductionBulk are real
callers.

adjustWarehousePoolManually's audit trail: the source writes to the
generic Logs sheet (URI-encoded record ID + regex-parsed details string)
-- not ported; same "dedicated audit table, not the GAS Logs-sheet
workaround" treatment stock_service.py's erp.stock_adjustments already
established. erp.warehouse_pool_adjustments mirrors that table's shape
and read pattern (LEFT JOIN to public.users for a display email) exactly.

Not ported: initWarehousePoolSheet/initWarehousePoolOpeningSheet/
ensureWarehousePoolColorColumn (GAS sheet-bootstrap, no Postgres
equivalent needed).
"""

from __future__ import annotations

import bisect
import math
import re
from datetime import date, datetime, time

import psycopg2.extras

import database
from . import items_service
from . import locks
from . import lot_receipts
from . import process_service
from . import units_service
from .current_user import get_current_user_id
from .. import config_maps
from .. import date_utils
from ..envelope import build_response
from ..registry import rpc_method

_COLOR_GROUP_COMMON = config_maps.COMPONENT_COLOR_GROUP_COMMON

# Sort position for a color-breakdown entry whose axis the recipe can no
# longer explain (renamed, removed, or legacy data with no axisKey) -- it
# sorts after every axis the recipe DOES know. See _compose_lot_color_key.
_UNORDERED_AXIS_POSITION = float("inf")


def _get_bucket_count_overrides(cur) -> dict:
    """{(itemLower, tagLower, colorLower): bool} -- the operator's explicit
    "this bucket is / is not stock" answers (migration 044).

    Keyed exactly as _build_warehouse_pool_buckets' own get_bucket() keys a
    bucket, so a lookup is a plain dict hit and the two cannot drift apart.
    """
    cur.execute(
        "SELECT output_item_name, product_tag, color, counts_toward_total "
        "FROM erp.warehouse_pool_bucket_flags"
    )
    return {
        (
            str(r["output_item_name"] or "").strip().lower(),
            str(r["product_tag"] or "").strip().lower(),
            str(r["color"] or "").strip().lower(),
        ): bool(r["counts_toward_total"])
        for r in cur.fetchall()
    }


def _bucket_counts_as_units(bucket: dict) -> bool:
    """Is this pool bucket real output, or an annotation on someone else's?

    An operator's explicit answer wins outright (see migration 044): a
    bucket entered by hand -- Opening Stock, an inline Available Qty
    correction -- has no lot behind it and so no evidence to read, which is
    the case the override exists for. It overrides in BOTH directions, so a
    wrong inference is correctable rather than something to work around.

    Failing that, the lots decide: False only for a bucket whose every
    production credit was a non-counting sub-group entry (countsTowardTotal
    false -- 'Kit Bag 24"' recorded per color on units the primary axis
    already counted). One counting credit anywhere makes it units, and a
    bucket reached only by a debit (Pass 2/3) is units too: real
    consumption of a real item is not an annotation.

    A kit bag or small kit stays an annotation even once somebody has typed
    a figure on its row: it is in the carton of a cycle already counted, so
    20 kit bags entered by hand made 20 packed cycles read as 40 more.

    Stored on the row as counts_toward_total (migration 043) because
    nothing downstream can recover it from a bucket's color string alone.
    """
    override = bucket.get("countsOverride")
    if override is not None:
        return bool(override)  # the operator has answered; stop inferring
    if bucket.get("isKit"):
        return False
    return not (bucket.get("sawSubGroupCredit") and not bucket.get("sawCountingCredit"))


def _validate_number(value, min_value: float, max_value: float) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(n) or n < min_value or n > max_value:
        return 0.0
    return n


def _find_process_master_id(cur, process_id_str: str):
    if not process_id_str:
        return None
    cur.execute(
        "SELECT id FROM erp.process_master WHERE lower(process_id) = lower(%s) AND deleted_at IS NULL",
        (process_id_str,),
    )
    row = cur.fetchone()
    return row["id"] if row else None


def _find_process_record(process_id_str: str, all_processes: list):
    target = str(process_id_str or "").strip().lower()
    for p in all_processes:
        if p["processId"].strip().lower() == target:
            return p
    return None


def color_segments(color) -> list:
    """The individual axis values of a composite bucket color -- "Black /
    Blue-White / Kraft" -> ["Black", "Blue-White", "Kraft"]. Ported from
    module_warehouse.js#_colorSegments.

    Public (no leading underscore) because dispatch_service resolves a
    process's Dispatch Differentiator value by matching these segments
    against that axis's own colors. Segment POSITION is never meaningful:
    mirror axes are folded away and unchecked axes contribute nothing, so a
    composite has no fixed slot per axis.
    """
    return [
        s.strip()
        for s in str(color or "").split(config_maps.COLOR_COMBO_DELIMITER)
        if s.strip()
    ]


def _color_order_key(color) -> str:
    """Order-independent identity for a composite color: its segments
    lowercased and sorted, joined with a delimiter that can't occur in a
    color name. "Blue-White / Black / Grey" and "Blue-White / Grey / Black"
    describe the SAME physical unit -- one frame color, one rim color, one
    mudguard color -- so they must resolve to one bucket.

    Used to catch (and heal) historical rows credited before
    _compose_lot_color_key imposed a canonical order. Ported from
    module_warehouse.js#_colorOrderKey.
    """
    return "\0".join(sorted(s.lower() for s in color_segments(color)))


def _compose_lot_color_key(
    primary_entry: dict, independent_entries: list, axis_order: dict | None
) -> str:
    """A lot's composite bucket color in a CANONICAL, repeatable segment
    order, so the same real combination always keys the same bucket. Ported
    from module_warehouse.js#_composeLotColorKey.

    EVERY axis takes the position THIS PROCESS'S OWN RECIPE gives it -- the
    primary included (see process_service.get_axis_order_by_process). A POOL
    recipe row is the association with the upstream process that produces
    it, so recipe row order is exactly "this process's inputs, in the
    sequence the operator arranged them", and it is also the order the
    Production checklist renders. A recipe listing Fitted Rim above Painted
    Frame credits "Black / Blue-White", and the operator can change that
    reading by reordering the recipe.

    The primary axis is deliberately NOT anchored first: the quantity-bearing
    axis is not necessarily the one you name first, so a lot of frames on
    black rims would otherwise read "Blue-White / Black" no matter where the
    recipe put the rim.

    Order previously came straight from the Color Breakdown array, i.e. from
    checklist order, which followed Warehouse Pool row order -- itself
    rebuilt on every recalculation. Two lots of the very same product could
    therefore be credited as "Blue-White / Black / Grey" and "Blue-White /
    Grey / Black" and have their stock split across two buckets. Needs 3+
    axes (2+ independent ones) to bite.

    A primary color that is itself a composite (inherited from upstream)
    stays intact as one unit -- only its position among this stage's axes is
    decided here, never its internal order.

    `axis_order` is {axisKeyLower: position} for this lot's own process. An
    axis missing from it (renamed, removed, or a legacy entry with no
    axisKey at all) sorts after every known one, then by axis key and color,
    so the result is always fully determined even when the recipe can no
    longer explain an entry.
    """
    order = axis_order or {}

    def sort_key(entry):
        axis_key = str(entry.get("axisKey") or "").strip().lower()
        position = (
            order.get(axis_key, _UNORDERED_AXIS_POSITION)
            if axis_key
            else _UNORDERED_AXIS_POSITION
        )
        # Same (or absent) axis key -- fall back to the color itself so the
        # result is still fully determined rather than input-order dependent.
        return (position, axis_key, str(entry.get("color") or "").strip().lower())

    ordered = sorted(
        (
            e
            for e in [primary_entry, *(independent_entries or [])]
            if e and str(e.get("color") or "").strip()
        ),
        key=sort_key,
    )
    return config_maps.COLOR_COMBO_DELIMITER.join(
        str(e["color"]).strip() for e in ordered
    )


# A cell quantity is compared against a primary entry's own qty, both of
# them operator-typed decimals that have made a round trip through JSON.
_SPLIT_QTY_TOLERANCE = 0.0001


def _explicit_split_cells(primary_entry: dict) -> list:
    """One primary entry's operator-recorded cross-axis allocation, as a
    list of (qty, {axisKeyLower: color}) cells -- or [] when the entry
    carries none.

    Shape on the wire (built by production.js#getCheckedColorQtys and
    preserved verbatim by production_service.save_production):

        {"color": "Blue-White", "qty": 10, "countsTowardTotal": true,
         "axisKey": "pool:painted frame starlight 16 inch d/gaddi",
         "splits": [{"qty": 6, "axes": {"pool:fitted rim 16 inch": "BCP"}},
                    {"qty": 4, "axes": {"pool:fitted rim 16 inch": "Black"}}]}

    A cell's `axes` is a MAP rather than a single color so the one stored
    shape also describes a lot splitting on 2+ axes at once (such a cell
    names one color per axis). The Production form only fills one axis
    today; nothing here assumes that, so widening the form later needs no
    change on this side.
    """
    cells = []
    for raw in primary_entry.get("splits") or []:
        raw = raw or {}
        axes = {
            str(k or "").strip().lower(): str(v or "").strip()
            for k, v in (raw.get("axes") or {}).items()
            if str(k or "").strip() and str(v or "").strip()
        }
        if not axes:
            continue
        try:
            qty = float(raw.get("qty") or 0)
        except (TypeError, ValueError):
            continue
        cells.append((qty, axes))
    return cells


def _lot_split_axis_keys(primary_entries: list) -> set | None:
    """The axis keys a lot's explicit allocation splits on, or None when
    the lot has no usable allocation and Pass 1 must fall back to
    inferring one.

    An allocation is usable only when it reconciles with what the lot
    already claims to have produced: EVERY primary entry carries cells,
    and each entry's cells sum to that entry's own qty. Anything less --
    a half-filled grid, a typo'd cell, an allocation left stale when a
    color was later unchecked -- is discarded whole rather than partly
    honored.

    Discarding whole is the conservative direction on purpose. A partial
    allocation credits the pool a different total than the lot says it
    made, and that discrepancy is invisible at the point it happens: it
    surfaces later as a bucket nobody can reconcile against a physical
    count. Falling back to the bare-color inference is recoverable and
    self-announcing (the bare buckets are visibly wrong); crediting a
    confidently-wrong composite is neither.
    """
    if not primary_entries:
        return None
    axis_keys: set = set()
    for entry in primary_entries:
        cells = _explicit_split_cells(entry)
        if not cells:
            return None
        try:
            entry_qty = float(entry.get("qty") or 0)
        except (TypeError, ValueError):
            return None
        if abs(sum(qty for qty, _ in cells) - entry_qty) > _SPLIT_QTY_TOLERANCE:
            return None
        for _, axes in cells:
            axis_keys.update(axes)
    return axis_keys or None


def _color_names_match(a, b) -> bool:
    """Same hyphen/slash/whitespace-segment substring heuristic as
    production.js's client-side _colorNamesMatch ("Red" matches
    "Red-White") -- used to decide whether a lot's non-primary
    colorBreakdown entry (e.g. a Mudguard Color) is redundant with its
    primary entry (e.g. Rim Color) when combining Pass 1's pool credit.
    """
    x = str(a or "").strip().lower()
    y = str(b or "").strip().lower()
    if not x or not y:
        return False
    if x == y:
        return True
    shorter, longer = (x, y) if len(x) <= len(y) else (y, x)
    escaped = re.escape(shorter)
    return re.search(rf"(^|[-/\s]){escaped}($|[-/\s])", longer) is not None


def _axis_names_every_primary(primary_colors: list, entries: list) -> bool:
    """Does this non-counting axis name a partner for EVERY counting colour
    of the lot? That is what a mirror axis looks like: the counting axis
    restated, the same batch described a second way (Blue / Pink / Red
    mudguards on Blue-White / Pink-White / Red-White frames).
    """
    return bool(primary_colors) and all(
        any(_color_names_match(pc, e.get("color")) for e in entries)
        for pc in primary_colors
    )


def independent_axes_by_process(lot_rows) -> dict:
    """{processIdLower: {axisKeyLower, ...}} -- the non-counting axes that,
    on that process's own lots, do NOT follow the counting colour.

    The name test above is decisive only when a lot counts 2+ colours: one
    rim value matching every one of them is not a coincidence. With ONE
    counting colour a single shared word is no evidence at all -- a Black
    rim under a Red-Black frame "matches" exactly as a Red mudguard would,
    and Pass 1 folded the rim away, crediting "Red-Black" instead of
    "Red-Black / Black" (LOT-FTD001-0014/-0031/-0034).

    So the process's other lots decide for such a lot. An axis whose values,
    lot after lot, fail to name the counting colour (a Black rim on Blue-
    White, Orange-White and Pink-White frames) does not follow it; one that
    names it in most lots does. Every lot votes, the single-colour ones
    included, so one mismatched mudguard among many cannot flip a mirror
    axis. Only an axis that misses MORE often than it matches is listed;
    a tie keeps the name rule.

    Entries without an axisKey (legacy rows) carry no axis identity to keep
    a history for, and stay on the name rule. `lot_rows` are production
    rows with process_id and color_breakdown -- the Completed lots Pass 1
    credits, and getProcessColorAxes reads the same set so the Production
    form's preview agrees with what the pool credits.
    """
    tallies: dict = {}  # (pid, axis key) -> [named every primary, missed]
    for row in lot_rows or []:
        pid = str(row.get("process_id") or "").strip().lower()
        entries = [
            e
            for e in (row.get("color_breakdown") or [])
            if isinstance(e, dict) and str(e.get("color") or "").strip()
        ]
        primary_colors = [
            str(e["color"]).strip()
            for e in entries
            if e.get("countsTowardTotal") is not False
        ]
        if not pid or not primary_colors:
            continue
        by_axis: dict = {}
        for e in entries:
            if e.get("countsTowardTotal") is not False:
                continue
            axis_key = str(e.get("axisKey") or "").strip().lower()
            if axis_key:
                by_axis.setdefault(axis_key, []).append(e)
        for axis_key, axis_entries in by_axis.items():
            tally = tallies.setdefault((pid, axis_key), [0, 0])
            tally[
                0 if _axis_names_every_primary(primary_colors, axis_entries) else 1
            ] += 1

    result: dict = {}
    for (pid, axis_key), (matched, missed) in tallies.items():
        if missed > matched:
            result.setdefault(pid, set()).add(axis_key)
    return result


def lot_color_credits(
    color_breakdown: list, independent_axes: set, axis_order: dict | None
) -> list:
    """The pool rows a lot's colours go into: [(color, qty, counts, entry)].

    Read by Pass 1 for a Completed lot, and by unfinished_pool_colors for one
    still being made -- the same reading, so a colour the Production form
    offers ahead of time is spelled as the pool will spell it.

    `independent_axes` and `axis_order` are the lot's own process's (see
    independent_axes_by_process and process_service.get_axis_order_by_process).
    `entry` is the colorBreakdown row a credit comes from.
    """
    credits: list = []

    def credit_color(color, qty, counts=True, source=None):
        color = str(color or "").strip()
        if color:
            credits.append((color, qty, counts, source))

    primary_entries = [
        e
        for e in color_breakdown
        if e
        and e.get("countsTowardTotal") is not False
        and str(e.get("color") or "").strip()
    ]
    other_entries = [
        e
        for e in color_breakdown
        if e
        and e.get("countsTowardTotal") is False
        and str(e.get("color") or "").strip()
    ]

    combined = False
    if primary_entries:
        # A primary color inherited from upstream can itself be a
        # composite, and its segments are OTHER processes' axes --
        # a downstream axis cannot be a mirror of one of those, it
        # just happens to share the name. Such an entry matches a
        # whole segment EXACTLY (seat "Black" against a frame
        # credited "Black / Blue-White"), whereas a real mirror is
        # a variant of the primary color rather than one of its
        # segments verbatim ("Blue" against "Blue-White"). Only
        # composite primaries get this exception, so a plain
        # single-axis primary keeps exactly its old behavior.
        primary_colors = [str(e.get("color") or "").strip() for e in primary_entries]
        inherited_segments_lower = set()
        for primary_color in primary_colors:
            segments = color_segments(primary_color)
            if len(segments) >= 2:  # a chained/composite primary
                inherited_segments_lower.update(s.lower() for s in segments)

        # Redundancy is a property of an AXIS, not of a single
        # entry. A mirror axis is the primary axis restated --
        # the same batch described a second way -- so it carries
        # a partner for EVERY primary colour (a lot of Blue-White
        # / Pink-White / Red-White frames on colour-matched
        # mudguards lists Blue, Pink and Red on the mudguard
        # axis). An axis that covers only SOME primaries is not a
        # restatement of anything; it is an independent axis that
        # happens to share a word with one primary.
        #
        # Judging entry-by-entry instead got this backwards in
        # both directions. `not any(_color_names_match(pc, e))`
        # over every primary colour meant a single incidental
        # collision spoke for the whole lot: a rim axis holding
        # "Black" against a frame axis that happened to include
        # "Red-Black" was folded away, and every bucket that lot
        # credited lost its rim segment -- not just the colliding
        # one. Those lots landed under bare primary-only names
        # ("Orange-White" instead of "Orange-White / Black"),
        # splitting their stock away from the composite buckets
        # every other lot on the process uses and driving the
        # real bucket negative as downstream consumption kept
        # debiting the composite name.
        #
        # Keying off axisKey identity alone is not the answer
        # either: a genuine mirror IS a different axis (mudguard
        # mirroring frame), so "different axisKey" cannot mean
        # "independent". Coverage is what separates the two.
        axis_entries: dict = {}
        for entry in other_entries:
            axis_key = (
                str(entry.get("axisKey") or "").strip().lower() or "__no_axis_key__"
            )
            axis_entries.setdefault(axis_key, []).append(entry)

        mirror_axis_keys = {
            k
            for k, entries in axis_entries.items()
            if _axis_names_every_primary(primary_colors, entries)
        }
        # One counting colour: the name test proves nothing (a
        # Black rim "matches" a Red-Black frame), so an axis this
        # process's own lots show does not follow the counting
        # colour is never folded on it. 2+ counting colours keep
        # the name test alone -- see independent_axes_by_process.
        if len({c.lower() for c in primary_colors}) == 1:
            mirror_axis_keys -= independent_axes

        def _is_independent(entry):
            color_lower = str(entry.get("color") or "").strip().lower()
            if color_lower in inherited_segments_lower:
                return True  # collision, keep as its own axis
            axis_key = (
                str(entry.get("axisKey") or "").strip().lower() or "__no_axis_key__"
            )
            return axis_key not in mirror_axis_keys

        independent = [e for e in other_entries if _is_independent(e)]
        # A kit is packed beside the cycle, not part of what
        # colour it is: it never names a combination, and keeps a
        # row of its own when the rest combine.
        kits = [e for e in independent if process_service.is_kit_name(e.get("color"))]

        # Each distinct axis among the independent entries must
        # contribute exactly one. Entries carrying a real axisKey
        # are grouped by it, so two DIFFERENT axes (Mudguard +
        # Rim) each contributing one combine safely no matter how
        # many that adds up to. An entry with NO axisKey at all
        # (legacy data, or a free-form color with no real axis
        # structure) has no grouping info to disambiguate by, so
        # every blank-axisKey entry shares ONE pooled key: a
        # single such entry still combines (matching the original
        # one-independent-entry case), but 2+ of them collide and
        # correctly fall back to per-entry crediting -- the exact
        # "no stored cross-axis pairing to tell which goes with
        # which" case this whole block is guarding.

        # An allocation the operator recorded ON THE LOT answers
        # the pairing question outright, so it is honored before
        # the inference below is attempted at all -- including on
        # the shapes that inference deliberately refuses. Four
        # primary colors against a two-value rim axis has 745
        # distinct readings that all satisfy the row and column
        # totals; no rule over the stored quantities can pick the
        # right one, because which frame got which rim is a fact
        # about the shop floor and not about the numbers. That is
        # what this field carries. See _lot_split_axis_keys for
        # when a stored allocation counts as usable.
        split_axis_keys = _lot_split_axis_keys(primary_entries)

        if split_axis_keys:
            # An independent axis NOT being split still holds one
            # value for the whole lot, so it pairs with every
            # cell -- the same reasoning the inference branch
            # applies to `independent` as a whole.
            fixed = [
                e
                for e in independent
                if e not in kits
                and (str(e.get("axisKey") or "").strip().lower() or "__no_axis_key__")
                not in split_axis_keys
            ]
            for primary_entry in primary_entries:
                for cell_qty, cell_axes in _explicit_split_cells(primary_entry):
                    # Synthesized entries, shaped exactly like a
                    # colorBreakdown row, so the canonical
                    # recipe-order segment sort applies to an
                    # allocated cell identically to an inferred
                    # one -- an allocated lot and an inferred lot
                    # of the same real combination must land in
                    # ONE bucket, not two differently-ordered ones.
                    cell_entries = [
                        {"axisKey": k, "color": v} for k, v in cell_axes.items()
                    ]
                    credit_color(
                        _compose_lot_color_key(
                            primary_entry, fixed + cell_entries, axis_order
                        ),
                        cell_qty,
                        source=primary_entry,
                    )
            combined = True
        else:
            axis_counts: dict = {}
            for entry in independent:
                axis_key = (
                    str(entry.get("axisKey") or "").strip().lower() or "__no_axis_key__"
                )
                axis_counts[axis_key] = axis_counts.get(axis_key, 0) + 1

            if not any(count > 1 for count in axis_counts.values()):
                # One composite bucket PER primary color, each
                # carrying its own primary qty. An independent axis
                # holding a single color for the whole lot (Rim =
                # Black on all 40 units) pairs with every primary
                # color -- which goes with which is not in question
                # when that axis only has one.
                named = [e for e in independent if e not in kits]
                for primary_entry in primary_entries:
                    credit_color(
                        _compose_lot_color_key(primary_entry, named, axis_order),
                        primary_entry.get("qty"),
                        source=primary_entry,
                    )
                combined = True

        if combined:
            for kit in kits:
                credit_color(kit["color"], kit.get("qty"), counts=False, source=kit)

    if not combined:
        # No inferable cross-axis pairing, so each entry is
        # credited under its own bare color rather than a
        # composite nobody can justify -- see _lot_split_axis_keys
        # on why that is the conservative direction.
        #
        # The non-counting entries still get their bucket (it
        # carries their own movement, and the per-combination
        # modal lists it), but they are marked as not units:
        # a sub-group is recorded PER COLOR on units the primary
        # axis already counted, so adding it to a process total
        # or to Ready-to-Dispatch availability counts the same
        # goods twice. See migration 043.
        for entry in color_breakdown:
            entry = entry or {}
            credit_color(
                entry.get("color"),
                entry.get("qty"),
                counts=entry.get("countsTowardTotal") is not False,
                source=entry,
            )
    return credits


def _resolve_composite_color_token(
    candidate_colors: list, token_lower: str
) -> str | None:
    """Resolves a single-axis-token colorGroup (e.g. "BCP") against a set of
    live bucket color strings for the same item, one of which may be a
    composite of 2+ independent pool axes (e.g. "BCP / Blue-White" -- see
    config_maps.COLOR_COMBO_DELIMITER). A Process Component recipe row's
    Color Sub-Group is configured manually from Color Master, independently
    of whatever string the upstream item's own credits actually landed
    under, so an exact-string bucket match alone can miss a composite
    bucket that legitimately contains this token.

    Only resolves when EXACTLY ONE candidate composite color contains the
    token as one of its parts -- a token shared by 2+ composite buckets is
    genuinely ambiguous and is deliberately left unresolved rather than
    guessed. `candidate_colors` are already lowercased/trimmed.
    """
    if not token_lower or token_lower in candidate_colors:
        return None
    delimiter = config_maps.COLOR_COMBO_DELIMITER
    matches = {
        c
        for c in candidate_colors
        if delimiter in c
        and any(part.strip() == token_lower for part in c.split(delimiter))
    }
    return next(iter(matches)) if len(matches) == 1 else None


# Pool quantities are operator-typed decimals that have been through JSON and
# NUMERIC; closer than this, two of them are the same.
_POOL_QTY_TOLERANCE = 0.0001


def _color_parts(color) -> list:
    return [s.lower() for s in color_segments(color)]


def color_rows_naming_more(named: str, held: dict) -> list:
    """The colours in `held` ({colour: quantity}) that have stock and say
    everything `named` says and more: "Blue-White / Black" for "Blue-White".
    Whole parts only, so "Pink" never finds "Pink-White"."""
    parts = set(_color_parts(named))
    return [
        color
        for color, qty in held.items()
        if qty > _POOL_QTY_TOLERANCE and parts < set(_color_parts(color))
    ]


def color_row_that_pays(named: str, need: float, held: dict) -> str:
    """Which colour row of a pool item gives up the `need` units a lot drew
    as `named`. `held` is {colour: quantity}, what the item's rows had for it.

    The row it named, whenever that can cover the draw. But the same frames
    can go by two names. A fitting lot that recorded no rim files its frames
    under "Blue-White", and every lot that did record one files them under
    "Blue-White / Black". Both names are offered as colours from then on, so
    a lot can pick the first long after its last frame went. The pool took
    such a lot at its word: LOT-PKG006-0010 packed 40 Rider frames, its four
    bare rows went to about -9 each, and the 40 stayed in stock under
    "... / Black", with no sign of the lot in those ledgers (2026-12-23).

    So when the row named falls short, and exactly one row that says more had
    any stock, and that row's name starts with the one given, and it covers
    the whole draw, it pays. Tried on 1,490 past draws as if each had named
    only the frame colour, that finds the right row for three in four and a
    wrong one never. The rest stay on the row the lot named, short and
    visible, because every relaxed condition would put a negative on a row
    the lot never mentioned:

      - two rims in stock: nobody recorded which frames went;
      - not the first part ("Black" for "Blue-White / Black"): that is a rim,
        and says nothing about the frame it is on;
      - not enough for all of it: then the shortage is real.
    """
    if held.get(named, 0.0) >= need - _POOL_QTY_TOLERANCE:
        return named
    fuller = color_rows_naming_more(named, held)
    if len(fuller) != 1:
        return named
    parts = _color_parts(named)
    if (
        _color_parts(fuller[0])[: len(parts)] != parts
        or held[fuller[0]] < need - _POOL_QTY_TOLERANCE
    ):
        return named
    return fuller[0]


def _naive_local(value):
    """One comparable shape for every moment in this module. Postgres hands
    back timestamptz as aware datetimes and bare dates as dates; mixing the
    two in a comparison raises, so everything is flattened to naive local
    here before anything is ordered against anything else."""
    if value is None:
        return None
    if value.tzinfo is not None:
        return value.astimezone().replace(tzinfo=None)
    return value


def _effective_at(day, created_at):
    """The moment an entry takes effect.

    A row entered on the date it is dated for knows its own time of day and
    uses it. Anything else -- a backdated entry, a bulk import, any row
    written before migration 045 -- knows only the date, and takes the start
    of that day. "Time unknown" therefore sorts before a timed recount on
    the same date, which is the reading the floor confirmed: a count taken
    during the day counts what that day had already produced.

    Everything comes back naive local, so a timestamptz from one table and
    a bare date from another stay comparable with a plain `<=`.
    """
    if day is None:
        return None
    local = _naive_local(created_at)
    if local is not None and local.date() == day:
        return local
    return datetime.combine(day, time.min)


def _lot_freeze_at(row, lot_at):
    """The moment a recount judges a Completed lot by: is it already inside
    the count, or does it move the bucket after it?

    A lot entered on or before its own date was planned ahead and finished
    later -- here, 535 of 753 logged lots were marked Completed after their
    date. Its goods reached the shelf when it was marked Completed, so that
    is its moment (migration 051). Judged by its date instead, a count taken
    during that day swallowed a lot finished hours after it: Fitted Frame
    14 inch Jungle King lost 30 frames to a 13:19 count on 2026-10-02 from a
    lot completed at 17:46.

    A lot entered AFTER its date is past work typed in late, and a count in
    between already holds it -- migration 045's case -- so it keeps `lot_at`.
    So does any lot with no recorded completion (finished before the
    activity log began on 2026-08-26), and any lot whose entry time is
    migration 045's placeholder, midnight of its own date: nobody knows when
    it was entered, so nobody knows it was entered ahead. Those are the 696
    lots dated 08/07-12/09, and many were marked Completed in batches long
    after the work -- July painting lots closed on 25/09 -- so their
    completion says when somebody tidied up, not when the frames came back.

    Only the freeze reads this. Which bucket a drain pays from, and what a
    bucket held on a given day, stay on the lot's date.
    """
    completed = _naive_local(row.get("completed_at"))
    entered = _naive_local(row.get("created_at"))
    day = row.get("production_date")
    if completed is None or entered is None or day is None:
        return lot_at
    if entered == datetime.combine(day, time.min):
        return lot_at
    return completed if entered.date() <= day else lot_at


def _get_warehouse_pool_opening_rows(cur, exclude_ids=frozenset()) -> list:
    cur.execute(
        "SELECT id, output_item_name, process_id, product_tag, color, qty, "
        "opening_date, opening_at, counted_qty, created_at, remarks, bill_header_id "
        "FROM erp.warehouse_pool_opening "
        # Entry order, not date order. Where a date is wrong -- migration 045
        # documents 17 rows whose day and month were transposed by an import
        # -- id still says which correction the operator typed last.
        "ORDER BY opening_date, id"
    )
    rows = []
    for row in cur.fetchall():
        name = str(row["output_item_name"] or "").strip()
        if not name or row["id"] in exclude_ids:
            continue
        # Zero is skipped (no-op); negative IS kept -- a downward manual
        # correction appends a negative delta row and it must survive this
        # read or the correction silently reverts on the next rebuild. A count
        # is kept whatever its delta: zero says the shelf agreed with the
        # book, and _get_bucket_anchors starts the bucket from it.
        qty = float(row["qty"] or 0)
        if qty == 0 and row["counted_qty"] is None:
            continue
        rows.append(
            {
                "outputItemName": name,
                "processId": str(row["process_id"] or "").strip(),
                "productTag": str(row["product_tag"] or "").strip(),
                "color": str(row["color"] or "").strip(),
                "qty": qty,
                # Carried for the ledger only -- the bucket maths ignores both.
                "date": row["opening_date"],
                "remarks": str(row["remarks"] or ""),
                # Non-null => this row is a recount and carries the absolute
                # figure somebody counted (migration 045). `qty` still holds
                # the delta so the ledger line reads as it always has.
                "countedQty": (
                    None if row["counted_qty"] is None else float(row["counted_qty"])
                ),
                "at": _naive_local(row["opening_at"])
                or _effective_at(row["opening_date"], row["created_at"]),
                "id": row["id"],
                "fromBill": row["bill_header_id"] is not None,
            }
        )
    return rows


_CORRECTION_PREFIX = "Correction: "


def _opening_entry_type(counted_qty, remarks, from_bill=False) -> str:
    """What an erp.warehouse_pool_opening row is, as the ledger names it.

    A row carrying counted_qty is a recount whichever path reads it.
    adjustWarehousePoolManually marks the rest of what it writes with a
    "Correction: " remark; a Labor bill's goods are a Bill; anything else is
    opening stock.
    """
    if from_bill:
        return "Bill"
    if counted_qty is not None:
        return "Recount"
    if str(remarks or "").startswith(_CORRECTION_PREFIX):
        return "Manual Correction"
    return "Opening Stock"


def _opening_entry_reason(remarks) -> str:
    """The reason somebody typed, without the "Correction: " marker that
    adjustWarehousePoolManually adds to tell its rows apart."""
    remarks = str(remarks or "")
    if remarks.startswith(_CORRECTION_PREFIX):
        return remarks[len(_CORRECTION_PREFIX) :]
    return remarks


def _get_bucket_anchors(cur, exclude_ids=frozenset()) -> dict:
    """The newest recount per bucket: {bucket key: (moment, counted, row id)}.

    A recount is a statement about a shelf at a moment -- everything dated
    at or before it is already inside that figure, and must never move the
    bucket again however late it is entered or edited. This is what makes
    that enforceable, and it is keyed exactly the way get_bucket() keys a
    bucket: name, tag, colour, case-insensitively, and NOT process id.

    `exclude_ids` answers "which count would govern without these rows":
    the next newest one, or none.
    """
    cur.execute(
        """
        SELECT DISTINCT ON (
                   lower(trim(output_item_name)),
                   lower(trim(coalesce(product_tag, ''))),
                   lower(trim(coalesce(color, '')))
               )
               id, output_item_name, product_tag, color, counted_qty,
               opening_date, opening_at, created_at
          FROM erp.warehouse_pool_opening
         WHERE counted_qty IS NOT NULL
           AND NOT (id = ANY(%s))
         ORDER BY lower(trim(output_item_name)),
                  lower(trim(coalesce(product_tag, ''))),
                  lower(trim(coalesce(color, ''))),
                  opening_at DESC NULLS LAST, opening_date DESC, id DESC
        """,
        (sorted(exclude_ids),),
    )
    anchors = {}
    for row in cur.fetchall():
        key = (
            str(row["output_item_name"] or "").strip().lower(),
            str(row["product_tag"] or "").strip().lower(),
            str(row["color"] or "").strip().lower(),
        )
        moment = _naive_local(row["opening_at"]) or _effective_at(
            row["opening_date"], row["created_at"]
        )
        if moment is None:
            continue
        anchors[key] = (moment, float(row["counted_qty"]), row["id"])
    return anchors


_COMMON_DRAIN_NOTE = (
    "Allocated from colour-agnostic (COMMON) consumption across this item's buckets"
)
_COMMON_DRAIN_SHORTFALL_NOTE = (
    "Colour-agnostic (COMMON) consumption beyond everything this item had available"
)
_DISPATCH_DRAIN_NOTE = (
    "Allocated from dispatched quantity across this product's colour buckets"
)
_DISPATCH_SHORTFALL_NOTE = "Dispatched beyond everything this product had available"
_PART_NAMED_NOTE = 'The lot says "{}", which did not have enough'


def _available_at(bucket: dict, when_date) -> float:
    """What this bucket had available on a given DAY: everything credited on
    or before it, less whatever has already been drained from it.

    The drains allocate by availability, and they used to read it as
    `producedQty - consumedQty` -- a figure that already includes every
    credit in the table, whatever its date. So a draw could be paid out of
    stock that did not exist yet. Measured against the test database: a
    bucket whose only credit was a lot dated 1 December paid a
    colour-agnostic draw dated 15 January, eleven months earlier. The
    comment on the drain claimed this could not happen; the arithmetic did
    not implement it.

    The cutoff is the END of the draw's day, not its timestamp. Ordering
    WITHIN a day is not a fact about the shop floor -- two lots entered the
    same afternoon carry whatever times the operator happened to save them
    at, in whatever order -- so judging by moment would invent shortfalls
    out of data-entry sequence. A day is the granularity production is
    actually recorded at, and it is the granularity that separates the real
    defect (a draw months ahead of its stock) from noise.

    That is deliberately a different question from frozen(), which does
    compare moments: a recount is a physical observation with a real time of
    day, and a count taken at 18:00 genuinely does outrank a lot booked at
    15:00.
    """
    if when_date is None:
        credited = bucket["producedQty"]
    else:
        moments, prefix = _bucket_credit_prefix(bucket)
        cutoff = datetime.combine(when_date, time.max)
        idx = bisect.bisect_right(moments, cutoff)
        credited = prefix[idx - 1] if idx else 0.0
    return max(credited - bucket["consumedQty"], 0.0)


def _bucket_credit_prefix(bucket: dict):
    """(sorted credit moments, running totals) for one bucket, built once.

    Every drain lookup is then a bisect rather than a walk, which matters
    because the drains run per draw per bucket and this is rebuilt on every
    mutating call. Nothing appends to `credits` after Pass 1, so the cache
    cannot go stale mid-rebuild; the length check is cheap insurance.
    """
    cached = bucket.get("_creditIndex")
    if cached is not None and cached[0] == len(bucket["credits"]):
        return cached[1], cached[2]
    entries = sorted(bucket["credits"], key=lambda c: c[0])
    moments = [at for at, _qty in entries]
    prefix = []
    total = 0.0
    for _at, qty in entries:
        total += qty
        prefix.append(total)
    bucket["_creditIndex"] = (len(bucket["credits"]), moments, prefix)
    return moments, prefix


def _held_on(bucket: dict, day, moment) -> float:
    """What this bucket's own book says it held by the end of `day`, for a
    draw a recount would judge by `moment` (its _lot_freeze_at).

    Not _available_at, which reads the bucket as its newest count left it. A
    count taken AFTER the draw has replaced the history that says what was on
    the shelf when the draw was made, and reading past it is how one count
    came to pass an old draw on to another colour (2026-10-06). Here the
    draw starts from the newest count it came after, and only entries that
    followed that count are added, so no later count can change the answer.
    The day is the end of the draw's, for _available_at's reason.
    """
    opening, counted_at = 0.0, None
    for at, _day, _qty, counted in bucket["book"]:
        if (
            counted is not None
            and (moment is None or at < moment)
            and (counted_at is None or at >= counted_at)
        ):
            opening, counted_at = counted, at
    return opening + sum(
        qty
        for at, entry_day, qty, counted in bucket["book"]
        if counted is None
        and (day is None or entry_day is None or entry_day <= day)
        and (counted_at is None or at > counted_at)
    )


def _build_warehouse_pool_buckets(
    cur,
    include_opening: bool = True,
    events: list | None = None,
    apply_anchors: bool = True,
    exclude_opening_ids=frozenset(),
    opening_keys: dict | None = None,
) -> dict:
    """Core of _recalculate_warehouse_pool, factored out so
    _get_real_history_colors_by_process can replay the same Pass 1-3
    credit/debit logic with include_opening=False -- i.e. everything
    EXCEPT the manually-recorded Opening Balances (Pass 0) -- to tell
    "real" Production/Dispatch history apart from a manual entry when
    deciding whether a Warehouse Pool color combination is safe to delete.
    Passes 1-2 are guarded via TABLE_NAMES.get("PRODUCTION"); Pass 3
    (Dispatch debit) via TABLE_NAMES.get("DISPATCH_HEADERS"/"DISPATCH_
    LINES") -- both real and live, not deferred.

    Pass `events` (a list) to have every credit and debit appended to it as
    it happens -- this is what get_warehouse_pool_ledger renders. Recording
    here rather than reconstructing the same arithmetic somewhere else is
    the whole point: a ledger built by a second implementation agrees with
    the pool only until the two drift, and the client-side one it replaces
    had drifted in five separate ways (per-lot output names, composite
    bucket colours on both legs, double-counted manual corrections, and a
    lot credited to its composite AND its bare bucket). With no `events`
    argument nothing is recorded and this function behaves exactly as before.

    `exclude_opening_ids` replays the pool as if those erp.warehouse_pool_
    opening rows had never been entered -- what deleting one would leave,
    worked out without deleting it. Pass `opening_keys` (a dict) to learn
    which bucket each opening row landed in, {row id: bucket key}: Pass 0
    files a WIP process's row under the process's own output name, which is
    not always the name stored on the row.
    """
    buckets: dict = {}
    count_overrides = _get_bucket_count_overrides(cur)
    # A recount is a manual entry, so the "what does real history say"
    # replay (include_opening=False) must not see one.
    #
    # apply_anchors=False lifts the freeze entirely: every pass runs, but
    # nothing is held back as "already inside a count". That is not a
    # second arithmetic -- it is THIS arithmetic without the recount, which
    # is exactly the history a recount absorbed. get_warehouse_pool_ledger
    # replays it that way to show those movements behind the count instead
    # of dropping them, and takes the live balance from the normal replay.
    anchors = (
        _get_bucket_anchors(cur, exclude_opening_ids)
        if (include_opening and apply_anchors)
        else {}
    )

    def frozen(bucket: dict, when, created_at=None) -> bool:
        """Is this event already inside the bucket's latest recount?

        Somebody counted a shelf at a moment. Everything dated at or before
        that moment is, by definition, part of what they counted -- so it
        must not move the bucket a second time, however late it is entered
        or edited. This is the whole of migration 045: without it a lot
        completed after a recount but dated before it silently re-applies.
        """
        anchor_at = bucket.get("anchorAt")
        if anchor_at is None or when is None:
            return False
        moment = when if isinstance(when, datetime) else _effective_at(when, created_at)
        moment = _naive_local(moment)
        return moment is not None and moment <= anchor_at

    def note_credit(bucket: dict, when) -> None:
        """Remember when this bucket first received anything. Called BEFORE
        the freeze test, so a credit a count absorbed still says the bucket
        existed then; an undated credit counts as having always been there,
        the way `credits` already files it at datetime.min."""
        moment = _naive_local(when) if when is not None else datetime.min
        first = bucket["firstCreditAt"]
        if first is None or moment < first:
            bucket["firstCreditAt"] = moment

    def record(
        bucket: dict,
        date,
        entry_type: str,
        ref: str,
        remarks: str,
        qty: float,
        at=None,
        source_id=None,
    ) -> None:
        """One ledger line. `qty` is signed the way the pool sees it --
        positive adds to the bucket, negative takes away -- and is split
        into in/out here so a reversal lot or a downward correction reads as
        an Out rather than as a negative In.

        `at` is the effective moment the pass judged this event by -- the
        same value frozen() tests -- so the ledger can split a replay at a
        recount without re-deriving anyone's dates. `source_id` names the
        erp.warehouse_pool_opening row behind a Pass 0 line, which is how
        the ledger tells the anchor row itself apart from the history
        sitting at the same moment."""
        # A movement of zero moves nothing and is left out. A Recount is not
        # a movement: it states what was on the shelf, and zero is as much a
        # statement as any other figure. get_warehouse_pool_ledger shows the
        # history a count absorbed only behind this line, so dropping it at
        # zero blanked the whole ledger -- a bucket counted from -10 to 0 on
        # 2026-10-05 read "No transaction history found", and showed all of
        # it again when counted at 1.
        if events is None or (not qty and entry_type != "Recount"):
            return
        events.append(
            {
                "bucketKey": (
                    bucket["outputItemName"].strip().lower(),
                    bucket["productTag"].strip().lower(),
                    bucket["color"].strip().lower(),
                ),
                "date": date,
                "type": entry_type,
                "ref": ref or "",
                "remarks": remarks or "",
                "inQty": qty if qty > 0 else 0.0,
                "outQty": -qty if qty < 0 else 0.0,
                "at": _naive_local(at) if at is not None else None,
                "sourceId": source_id,
            }
        )

    def get_bucket(
        output_item_name: str, process_id: str, product_tag: str, color: str
    ) -> dict:
        key = (
            str(output_item_name or "").strip().lower(),
            str(product_tag or "").strip().lower(),
            str(color or "").strip().lower(),
        )
        bucket = buckets.get(key)
        if bucket is None:
            bucket = {
                "outputItemName": str(output_item_name or "").strip(),
                "processId": str(process_id or "").strip(),
                "productTag": str(product_tag or "").strip(),
                "color": str(color or "").strip(),
                "producedQty": 0.0,
                "consumedQty": 0.0,
                # The parts of consumedQty that were written off as wastage
                # (migration 048) and sent back to a vendor (062). Never
                # subtracted on their own -- consumedQty already includes
                # them -- but Ready to Dispatch reads consumed as
                # "Dispatched", and needs these to tell them apart.
                "wastedQty": 0.0,
                "returnedQty": 0.0,
                # Every credit as (effective moment, qty), so a drain can ask
                # what this bucket held on the day it is settling rather than
                # what it holds once all of history is in. See _available_at.
                "credits": [],
                # Evidence for counts_toward_total (migration 043), kept as
                # two independent facts rather than one running boolean: a
                # bucket is NOT units only when every production credit it
                # ever saw was a non-counting sub-group entry. One counting
                # credit anywhere -- an ordinary lot, an opening balance, a
                # manual correction -- makes it units, whatever else also
                # landed there. Both false (a bucket reached only by a Pass
                # 2/3 debit) reads as units too: real consumption of a real
                # item is not an annotation.
                "sawCountingCredit": False,
                "sawSubGroupCredit": False,
                # A kit no lot counted as its quantity; set once every lot has
                # been read. See _bucket_counts_as_units.
                "sawLotCredit": False,
                "isKit": False,
                # None = no explicit answer, fall back to the credits above.
                "countsOverride": count_overrides.get(key),
                # The newest recount for this bucket (migration 045): when it
                # was taken, and WHICH ROW it is. frozen() is the only thing
                # that reads anchorAt; Pass 0 matches the row on anchorId,
                # because two recounts can share a moment but never an id.
                "anchorAt": anchors.get(key, (None, None, None))[0],
                "anchorId": anchors.get(key, (None, None, None))[2],
                "anchorApplied": False,
                # The earliest moment any credit reached this bucket,
                # INCLUDING credits a count has since absorbed -- `credits`
                # loses those, and it is exactly the old ones that answer
                # "did this bucket exist when that dispatch left?". See
                # note_credit and the Pass 3 shortfall.
                "firstCreditAt": None,
                # A coloured row's own history: every credit, draw naming it,
                # write-off and count, as (moment a count judges it by, day,
                # signed qty, the figure if it is a count) -- including what a
                # count has absorbed since, which `credits` no longer knows.
                # Draws that name no colour are settled after its only
                # reader, _held_on, and are not in it.
                "book": [],
            }
            buckets[key] = bucket
        return bucket

    def enter(bucket: dict, at, day, qty: float, counted=None) -> None:
        """Write one movement, or one count, in the row's own book. Called
        BEFORE the freeze test, for note_credit's reason: the book is what
        the row held at the time, whatever was counted later."""
        bucket["book"].append((_naive_local(at) or datetime.min, day, qty, counted))

    all_processes = process_service._get_all_processes(cur)
    process_output_item_map = {
        p["processId"].strip().lower(): p["outputItemName"].strip()
        for p in all_processes
        if p.get("processId") and p.get("outputItemName")
    }
    # Inverse of the above: which process PRODUCES a given output item, so
    # Pass 2 can attribute a debit-only bucket to it instead of leaving the
    # process id blank (see its get_bucket call). Built from the same
    # already-loaded process list rather than a second query. A name produced
    # by more than one process keeps the first in process order -- the pool
    # bucket is keyed by item name anyway, so any producer of that name
    # attributes the row to somewhere it can actually be seen.
    producing_process_by_item: dict = {}
    for p in all_processes:
        item_key = str(p.get("outputItemName") or "").strip().lower()
        if (
            item_key
            and item_key not in producing_process_by_item
            and p.get("processId")
        ):
            producing_process_by_item[item_key] = p["processId"].strip()

    # Only used to decide Pass 1's per-final-stage-lot naming below; Pass 3
    # reuses this same set rather than re-querying processes a second time.
    final_stage_ids = {
        p["processId"].strip().lower() for p in all_processes if p["isFinalStage"]
    }

    # Pass 0: seed buckets from manually-recorded Opening Balances -- the
    # one durable source of "stock that didn't come from a Production lot".
    if include_opening:
        # Effective-moment order, so a bucket's recount is always seeded
        # before any entry that legitimately follows it. Reading these in
        # id order instead would let a post-recount row be applied first and
        # then wiped by the seed.
        opening_rows = sorted(
            _get_warehouse_pool_opening_rows(cur, exclude_opening_ids),
            key=lambda r: (r["at"] or datetime.min, r["id"]),
        )
        for r in opening_rows:
            proc_id = (r["processId"] or "").strip().lower()
            if proc_id in final_stage_ids:
                # Same final-stage exception as Pass 1 below: a per-entry
                # Output Item Name override (see save_warehouse_pool_opening)
                # keeps its own bucket instead of merging into the process
                # default, since nothing downstream sources a POOL
                # component off dispatch-terminal output.
                name = r["outputItemName"] or process_output_item_map.get(proc_id, "")
            else:
                name = process_output_item_map.get(proc_id) or r["outputItemName"]
            bucket = get_bucket(name, r["processId"], r["productTag"], r["color"])
            if opening_keys is not None:
                opening_keys[r["id"]] = (
                    bucket["outputItemName"].strip().lower(),
                    bucket["productTag"].strip().lower(),
                    bucket["color"].strip().lower(),
                )
            note_credit(bucket, r["at"])
            enter(bucket, r["at"], r["date"], r["qty"], r["countedQty"])
            # adjustWarehousePoolManually records a correction as a delta row
            # here AND as an audit row in erp.warehouse_pool_adjustments. Only
            # this one is arithmetic, so only this one becomes a ledger line;
            # reading both is what used to count every correction twice.
            reason = _opening_entry_reason(r["remarks"])

            # Match the anchor by ROW ID, not by moment. _get_bucket_anchors
            # picks the newest recount with `... opening_at DESC, id DESC`,
            # but this loop walks rows in (moment, id) ASCENDING order -- so
            # where two recounts of one bucket share an effective moment,
            # testing `r["at"] == anchorAt` matched the LOWER id first, and
            # anchorApplied then froze the newer one out. The older count
            # won, which is the exact opposite of what the query selected.
            # Two recounts collapse onto one moment whenever both are
            # backdated to the same date, which is how migration 045's own
            # backfill stamps a row whose date it cannot time.
            #
            # An id is exact and needs no tie-break, which also retires the
            # anchorQty field: it existed to carry the selected row's figure
            # and nothing ever read it, because this branch reads the figure
            # off whichever row it matched. That mismatch WAS the bug.
            if (
                r["countedQty"] is not None
                and bucket["anchorId"] is not None
                and r["id"] == bucket["anchorId"]
                and not bucket["anchorApplied"]
            ):
                # This row IS the bucket's newest recount. It states what was
                # physically on the shelf, so it REPLACES the history behind
                # it rather than adding to it -- all of that is already
                # inside the counted figure. Everything dated after it still
                # applies normally, which is what carrying a count forward
                # means.
                bucket["producedQty"] = r["countedQty"]
                bucket["consumedQty"] = 0.0
                bucket["wastedQty"] = 0.0
                bucket["returnedQty"] = 0.0
                # The count REPLACES the credits behind it too -- they are
                # inside the counted figure, so leaving them would let a
                # drain spend them a second time.
                bucket["credits"] = [(r["at"] or datetime.min, r["countedQty"])]
                bucket.pop("_creditIndex", None)
                bucket["anchorApplied"] = True
                # Somebody counted units. Whatever the lots imply, this
                # bucket holds goods.
                bucket["sawCountingCredit"] = True
                record(
                    bucket,
                    r["date"],
                    "Recount",
                    "",
                    reason,
                    r["countedQty"],
                    at=r["at"],
                    source_id=r["id"],
                )
                continue

            if frozen(bucket, r["at"]):
                continue

            bucket["producedQty"] += r["qty"]
            bucket["credits"].append((r["at"] or datetime.min, r["qty"]))
            record(
                bucket,
                r["date"],
                # A row carrying counted_qty IS a recount, whichever replay
                # is reading it. Only the anchor of the CURRENT count takes
                # the branch above; an older one, or this same row under the
                # anchor-free replay, lands here and moves the balance by its
                # delta -- but it is still a count, and naming it a plain
                # correction would misreport what the operator did.
                _opening_entry_type(r["countedQty"], r["remarks"], r["fromBill"]),
                reason if r["fromBill"] else "",
                "" if r["fromBill"] else reason,
                r["qty"],
                at=r["at"],
                # No entry id on a bill's line: it is changed on the bill,
                # like a lot's on the lot. See _opening_entry_effect.
                source_id=None if r["fromBill"] else r["id"],
            )

    if table := config_maps.TABLE_NAMES.get("PRODUCTION"):
        # Pass 1: credit every Completed lot's own output to its pool
        # bucket(s). A color-agnostic lot credits the single blank-color
        # bucket. A multi-color lot's colorBreakdown entries are combined
        # into composite bucket(s) whenever the pairing is unambiguous:
        # every entry that counts toward the lot's total (countsTowardTotal
        # is not False -- the primary axis, or the only entry on a
        # single-axis/legacy lot) becomes its OWN composite bucket carrying
        # its own qty, paired with the genuinely independent other entries.
        # A redundant axis (whose checked value _color_names_match-es a
        # primary -- the same batch described a second way) is folded in
        # rather than credited separately: this is what turns two
        # independent credits (10 under "Red-White", 10 under "Black") into
        # one real "Red-White / Black" bucket.
        #
        # "Unambiguous" means no single axis contributes 2+ independent
        # entries -- see the axis_counts check below. Anything less
        # clean-cut falls back to crediting every entry under its own
        # single color.
        #
        # Axis order for each process's own recipe, so a composite's segment
        # order is canonical rather than colorBreakdown array order (which
        # follows pool row order, itself rebuilt on every recalculation) --
        # otherwise two lots of the same product credit two
        # differently-ordered buckets and split its stock.
        axis_order_by_process = process_service.get_axis_order_by_process(cur)

        # One scan, read twice. Pass 1 and Pass 2 both want every Completed
        # lot -- the same filtered set, over a status predicate no index can
        # serve -- and used to fetch it twice, decoding a JSONB column and
        # building a dict row each time. Pass 2 cannot simply be folded into
        # the loop below (every credit has to land before any debit is
        # settled), so the rows are materialised here and walked again where
        # Pass 2 needs them. Measured on 7,200 lots: the second scan was
        # ~100 ms of a ~474 ms rebuild.
        lot_columns = """
            id, process_id, output_item_name, product_id, color_breakdown, qty,
            lot_number, production_date, created_at, completed_at, remarks,
            components_consumed
        """
        cur.execute(
            f"""
            SELECT {lot_columns}
            FROM {table}
            WHERE deleted_at IS NULL AND lower(status) = 'completed'
            """
        )

        def received_but_not_completed(ids):
            cur.execute(
                f"SELECT {lot_columns} FROM {table} "
                "WHERE deleted_at IS NULL AND lower(status) <> 'completed' "
                "AND id = ANY(%s)",
                (list(ids),),
            )
            return cur.fetchall()

        completed_rows = cur.fetchall()
        # Read off the whole lots, before they are sliced by receipt below,
        # so each lot votes once. See independent_axes_by_process.
        independent_axes = independent_axes_by_process(completed_rows)

        # Lots received in parts (migration 055) join as one slice per
        # receipt, each dated when it was received, plus the rest of a
        # Completed lot. A lot nobody received against passes through as it
        # always did. See lot_receipts.pool_rows.
        completed_lots = lot_receipts.pool_rows(
            cur, completed_rows, received_but_not_completed
        )

        # Every credit, in lot order, entered once all lots have been read:
        # whether a colour a lot only noted may be credited depends on what
        # the other lots, and the counts, say its row holds. See below.
        lot_credits: list = []

        for row in completed_lots:
            lot_ref = str(row["lot_number"] or "")
            lot_date = row["production_date"]
            # When the lot was actually booked, so a same-day recount and a
            # same-day lot have an order. Absent (every row written before
            # migration 045) this falls back to the start of the lot's date.
            lot_at = _effective_at(lot_date, row.get("created_at"))
            freeze_at = _lot_freeze_at(row, lot_at)
            lot_remarks = str(row["remarks"] or "")
            process_id = str(row["process_id"] or "").strip()
            own_output_item_name = str(row["output_item_name"] or "").strip()
            if process_id.lower() in final_stage_ids:
                # Final-stage output is dispatch-terminal -- nothing downstream
                # ever sources a POOL component off it (unlike a WIP process's
                # output, which the else branch below still normalizes so
                # per-lot renames don't fragment a recipe's own upstream
                # lookup). So a per-lot override (e.g. a rework/variant run
                # logged under its own name) keeps its own bucket instead of
                # being folded into the process's default-named one --
                # dispatch_service._compute_ready_to_dispatch_map keys
                # untagged Ready-to-Dispatch rows off this same name, so each
                # distinct per-lot name surfaces there as its own trackable
                # row/qty.
                output_item_name = own_output_item_name or process_output_item_map.get(
                    process_id.lower(), ""
                )
            else:
                output_item_name = (
                    process_output_item_map.get(process_id.lower())
                    or own_output_item_name
                )
            if not output_item_name:
                continue
            product_tag = str(row["product_id"] or "").strip()
            color_breakdown = row["color_breakdown"] or []
            # Set on a slice of a lot received in parts (lot_receipts.
            # pool_rows): every credit below is scaled to what that receipt
            # brought back of the entry it comes from. Scaling the credits
            # rather than the colour breakdown keeps each bucket's NAME
            # exactly what the whole lot would credit.
            receipt_shape = row.get("_receipt_shape")
            receipt_amounts = row.get("_receipt_amounts")

            if color_breakdown:
                # Zero/negative kept -- a negative per-color qty is a
                # correction/reversal lot that credits this bucket back
                # down, mirroring the flat (non-color) path below which
                # never filtered by sign either.
                def credit_color(color, qty, counts=True, source=None):
                    color = str(color or "").strip()
                    if not color:
                        return
                    if receipt_shape is not None:
                        qty = receipt_shape.entry_qty(source, qty, receipt_amounts)
                        if not qty:
                            # Nothing of this colour in this receipt.
                            return
                    bucket = get_bucket(
                        output_item_name, process_id, product_tag, color
                    )
                    if counts:
                        bucket["sawCountingCredit"] = True
                        bucket["sawLotCredit"] = True
                    else:
                        bucket["sawSubGroupCredit"] = True
                    lot_credits.append(
                        (
                            bucket,
                            counts,
                            float(qty or 0),
                            lot_at,
                            freeze_at,
                            lot_date,
                            lot_ref,
                            lot_remarks,
                        )
                    )

                for color, qty, counts, source in lot_color_credits(
                    color_breakdown,
                    independent_axes.get(process_id.lower(), set()),
                    axis_order_by_process.get(process_id.lower()),
                ):
                    credit_color(color, qty, counts, source)
            else:
                qty = float(row["qty"] or 0)
                if receipt_shape is not None:
                    qty = receipt_shape.entry_qty(None, qty, receipt_amounts)
                    if not qty:
                        continue
                bucket = get_bucket(output_item_name, process_id, product_tag, "")
                lot_credits.append(
                    (
                        bucket,
                        True,
                        qty,
                        lot_at,
                        freeze_at,
                        lot_date,
                        lot_ref,
                        lot_remarks,
                    )
                )

        for bucket in buckets.values():
            bucket["isKit"] = not bucket[
                "sawLotCredit"
            ] and process_service.is_kit_name(bucket["color"])

        for (
            bucket,
            counts,
            qty,
            lot_at,
            freeze_at,
            lot_date,
            lot_ref,
            lot_remarks,
        ) in lot_credits:
            if (
                not counts
                and bucket["sawCountingCredit"]
                and _bucket_counts_as_units(bucket)
            ):
                # Seats noted "Grey" on frames of other colours, where "Grey"
                # is a frame colour too: the row holds goods, and these units
                # are in the pool already, under the colour the lot counted.
                # Adding the note as well read 300 packed Jungle King 14 inch
                # cycles as 342 (2026-12-23).
                continue
            note_credit(bucket, lot_at)
            if bucket["color"]:
                enter(bucket, freeze_at, lot_date, qty)
            if frozen(bucket, freeze_at):
                # Already on the shelf when this bucket was counted.
                continue
            bucket["producedQty"] += qty
            bucket["credits"].append((lot_at or datetime.min, qty))
            record(
                bucket,
                lot_date,
                "Production Credit",
                lot_ref,
                lot_remarks,
                qty,
                at=freeze_at,
            )

        # Pass 2: debit POOL-sourced components consumed by Completed lots
        # from the (untagged, intermediate) bucket of the upstream item. A
        # component scoped to a specific color (colorGroup other than
        # COMMON) debits that color's bucket; a COMMON component debits the
        # blank-color bucket. A component with a non-blank Unit is
        # converted to the item's Base Unit first (blank unit means
        # "already in Base Unit"), matching stock_service's identical
        # handling for ITEM-sourced components -- a POOL row's Unit was
        # previously silently ignored, understating pool consumption by
        # whatever that row's conversion factor is (e.g. a Dozen row
        # debiting as if it were 1 Pcs).
        pool_unit_maps: dict = {}
        # COMMON-scoped consumption is aggregated per item and settled after
        # this loop rather than debited inline -- see the greedy drain below
        # for why it cannot be decided one component at a time.
        common_consumption_by_item: dict = {}

        # A draw naming a colour that other rows name in full -- "Blue-White"
        # beside "Blue-White / Black" -- is held back as well: whether the
        # row it names could pay depends on the draws that name their row
        # outright, so those land first. See color_row_that_pays. The rows
        # are read here, with every credit in and no draw yet, so a row that
        # only a draw opens is never taken for one that holds goods.
        part_named_draws: list = []
        colored_rows_by_item: dict = {}
        for b in buckets.values():
            # A count is somebody saying the row holds goods. Pass 0 notes
            # that only where the count is in force, and the replay behind
            # one has to settle a draw on the same row as the live one does.
            counted = b["countsOverride"] is None and any(
                figure is not None for _at, _day, _qty, figure in b["book"]
            )
            if (
                b["color"]
                and not b["productTag"]
                and (counted or _bucket_counts_as_units(b))
            ):
                colored_rows_by_item.setdefault(b["outputItemName"].lower(), []).append(
                    b
                )
        fuller_rows: dict = {}

        def rows_naming_more(item_key: str, color_key: str) -> list:
            """The item's rows whose name holds every part of this colour and
            more. Remembered per colour: lots name the same few hundred."""
            rows = fuller_rows.get((item_key, color_key))
            if rows is None:
                parts = set(_color_parts(color_key))
                rows = fuller_rows[(item_key, color_key)] = [
                    b
                    for b in colored_rows_by_item.get(item_key, ())
                    if parts < set(_color_parts(b["color"]))
                ]
            return rows

        def use_up(item_name, color, qty, lot_date, lot_ref, remarks, freeze_at):
            # Attribute the debit to the process that PRODUCES this item,
            # not to a blank id. get_bucket keys on
            # (outputItemName, productTag, color) and only reads
            # process_id when it CREATES a bucket, so this changes nothing
            # for a bucket Pass 0/1 already credited -- it only names the
            # process on one that consumption opens by itself.
            #
            # Those self-opened buckets were previously written with
            # process_id = '', and the Warehouse Pool table joins pool
            # rows to processes by exact processId (static/erp/stock.js's
            # computeLeafRowsForProcess), so a blank one matched no
            # process and could never be rendered at all: real
            # consumption, permanently invisible instead of showing as
            # the negative balance it is.
            debited = get_bucket(
                item_name,
                producing_process_by_item.get(item_name.lower(), ""),
                "",
                color,
            )
            enter(debited, freeze_at, lot_date, -qty)
            if not frozen(debited, freeze_at):
                debited["consumedQty"] += qty
                record(
                    debited,
                    lot_date,
                    "Production Consumption",
                    lot_ref,
                    remarks,
                    -qty,
                    at=freeze_at,
                )

        for row in completed_lots:  # the same scan Pass 1 read, not a second one
            lot_ref = str(row["lot_number"] or "")
            lot_date = row["production_date"]
            lot_at = _effective_at(lot_date, row.get("created_at"))
            freeze_at = _lot_freeze_at(row, lot_at)
            lot_remarks = str(row["remarks"] or "")
            receipt_shape = row.get("_receipt_shape")
            for comp in row["components_consumed"] or []:
                comp = comp or {}
                if str(comp.get("sourceType") or "").strip().upper() != "POOL":
                    continue
                item_name = str(comp.get("itemName") or "").strip()
                if not item_name:
                    continue
                qty = float(comp.get("qty") or 0)
                if receipt_shape is not None:
                    # A slice of a lot received in parts uses up only what
                    # went into the goods it brought back -- see Pass 1.
                    qty = receipt_shape.component_qty(
                        comp, qty, row["_receipt_amounts"]
                    )
                    if not qty:
                        continue

                qty = pool_component_qty(cur, comp, qty, pool_unit_maps)

                # poolColor before colorGroup: the bucket this row draws
                # FROM, which is only the lot's own output colour in the
                # ordinary case. See production_service._pool_bucket_color
                # -- and note _build_pool_needed_map resolves it the same
                # way, so the availability check and this debit cannot
                # disagree about which bucket is being spent.
                color_group = (
                    str(comp.get("poolColor") or "").strip()
                    or str(comp.get("colorGroup") or "").strip()
                )
                color = (
                    color_group
                    if color_group and color_group.upper() != _COLOR_GROUP_COMMON
                    else ""
                )

                if not color:
                    # Held back for the post-loop settlement. Colour-specific
                    # debits still land inline below, so by the time the
                    # drain runs every bucket already carries the claims that
                    # named it explicitly -- COMMON then takes what is left,
                    # which is the correct precedence.
                    key = item_name.lower()
                    entry = common_consumption_by_item.get(key)
                    if entry is None:
                        common_consumption_by_item[key] = {
                            "itemName": item_name,
                            "qty": qty,
                            # Each draw keeps its own moment and reference.
                            # Collapsing them into one undated lump is what
                            # let the settlement below run after every
                            # recount and take the balance -- 1,810 of the
                            # 2,003 units it drained against this database
                            # were dated before the count they drained.
                            # The last field is the moment the freeze
                            # judges the draw by (_lot_freeze_at); the
                            # first still orders the settlement.
                            "draws": [
                                (lot_at, lot_date, qty, lot_ref, lot_remarks, freeze_at)
                            ],
                        }
                    else:
                        entry["qty"] += qty
                        entry["draws"].append(
                            (lot_at, lot_date, qty, lot_ref, lot_remarks, freeze_at)
                        )
                    continue

                # See _resolve_composite_color_token -- a manually
                # -configured single-token Color Sub-Group can legitimately
                # refer to one part of a composite bucket credited under
                # Pass 1 above; resolve it to that bucket's real key when
                # unambiguous, rather than debiting a phantom single-token
                # bucket that was never credited.
                if color and (item_name.lower(), "", color.lower()) not in buckets:
                    item_name_lower = item_name.lower()
                    candidates = [
                        b
                        for b in buckets.values()
                        if b["outputItemName"].lower() == item_name_lower
                        and not b["productTag"]
                    ]

                    # A consumption recorded before _compose_lot_color_key
                    # imposed a canonical segment order names the same
                    # combination in a different order ("Blue-White / Grey /
                    # Black" for what is now credited as "Blue-White / Black
                    # / Grey"). Match on the order-independent identity
                    # first, so historical rows debit the real bucket instead
                    # of opening a phantom negative one. Only when exactly
                    # one bucket carries that segment set -- otherwise there
                    # is nothing to disambiguate with.
                    want_order_key = _color_order_key(color)
                    order_matches = [
                        b
                        for b in candidates
                        if _color_order_key(b["color"]) == want_order_key
                    ]
                    if len(order_matches) == 1:
                        color = order_matches[0]["color"]
                    else:
                        resolved = _resolve_composite_color_token(
                            [b["color"].lower() for b in candidates], color.lower()
                        )
                        if resolved is None:
                            # _resolve_composite_color_token only ever matches
                            # a WHOLE delimiter-segment of a COMPOSITE bucket,
                            # so two shapes it cannot see still opened phantom
                            # negative buckets that no live bucket balances:
                            # a recipe token naming part of a hyphenated
                            # colour ("Wine" against a bucket credited
                            # "Purple-Wine / Black"), and a non-composite
                            # bucket entirely ("Pink" against "Pink-White",
                            # which carries no delimiter at all and is
                            # skipped outright).
                            #
                            # Fall back to the same hyphen/slash-segment
                            # heuristic Pass 1 folds mirror axes with, so the
                            # credit side and the debit side agree on when two
                            # colour names describe the same thing. Still only
                            # when EXACTLY one candidate matches -- an
                            # ambiguous token is left alone deliberately, as
                            # before.
                            name_matches = [
                                b
                                for b in candidates
                                if _color_names_match(b["color"], color)
                            ]
                            if len(name_matches) == 1:
                                resolved = name_matches[0]["color"]
                        if resolved:
                            color = resolved

                # A reversal (a negative draw) gives back to the row it names.
                if qty > 0 and rows_naming_more(item_name.lower(), color.lower()):
                    moment = _naive_local(freeze_at)
                    # The day the lot is judged on: its own, or the day it
                    # was finished when that is later. A lot dated Tuesday
                    # and completed on Thursday can hold Wednesday's frames.
                    day = lot_date
                    if moment is not None and (day is None or moment.date() > day):
                        day = moment.date()
                    part_named_draws.append(
                        {
                            "itemName": item_name,
                            "color": color,
                            "qty": qty,
                            "day": day,
                            "moment": moment,
                            "lotDate": lot_date,
                            "lotRef": lot_ref,
                            "lotRemarks": lot_remarks,
                            "freezeAt": freeze_at,
                        }
                    )
                    continue

                use_up(item_name, color, qty, lot_date, lot_ref, lot_remarks, freeze_at)

        # Pass 2b: debit processed goods that left by hand -- written off as
        # wastage (migration 048), e.g. painted frames that came out of the
        # booth with a run in them, or sent back to a vendor (062).
        #
        # Placed between the colour-specific debits above and the
        # colour-agnostic settlement below, for the reason those two are
        # already in that order: such a line names its bucket outright, so it
        # is an explicit claim and lands before the drains share out what is
        # left. Settled after them, a drain could pay a lot out of frames
        # that were already in the scrap bin.
        #
        # After Pass 2 rather than before it on purpose, too. Pass 2 decides
        # whether a recipe token names a real bucket by whether that bucket
        # EXISTS, and a line here opening one first would change its answer.
        cur.execute(
            """
            SELECT 'Wastage' AS kind, h.wastage_id AS ref, h.wastage_date AS day,
                   h.id AS header_id, l.id AS line_id, h.created_at,
                   l.item_name, l.product_tag, l.color, l.qty, l.base_qty, l.reason
              FROM erp.wastage_lines l
              JOIN erp.wastage_headers h ON h.id = l.header_id
             WHERE h.deleted_at IS NULL AND l.source_type = 'POOL'
            UNION ALL
            SELECT 'Return', h.return_number, h.return_date, h.id, l.id, h.created_at,
                   l.item_name, l.product_tag, l.color, l.qty, l.base_qty,
                   concat_ws(': ', NULLIF(btrim(h.vendor), ''), NULLIF(btrim(l.reason), ''))
              FROM erp.return_lines l
              JOIN erp.return_headers h ON h.id = l.header_id
             WHERE h.deleted_at IS NULL AND l.source_type = 'POOL'
             ORDER BY day, kind DESC, header_id, line_id
            """
        )
        for row in cur.fetchall():
            item_name = str(row["item_name"] or "").strip()
            if not item_name:
                continue
            qty = float(row["base_qty"] or 0) or float(row["qty"] or 0)
            tag = str(row["product_tag"] or "").strip()
            color = str(row["color"] or "").strip()

            # The line names a bucket the operator picked off the live pool,
            # so it is normally an exact key. The one way it stops being one
            # is a composite colour whose segment order has moved since --
            # reordering a recipe re-orders every lot's bucket name (see
            # _compose_lot_color_key) -- which is the same combination under
            # a new spelling. Matched on the order-independent identity, and
            # only where exactly one bucket carries it. Nothing looser than
            # that: a line that names no live bucket opens one and goes
            # negative, which is the signal that it needs looking at.
            key = (item_name.lower(), tag.lower(), color.lower())
            if color and key not in buckets:
                want_order_key = _color_order_key(color)
                order_matches = [
                    b
                    for b in buckets.values()
                    if b["outputItemName"].lower() == key[0]
                    and b["productTag"].lower() == key[1]
                    and _color_order_key(b["color"]) == want_order_key
                ]
                if len(order_matches) == 1:
                    color = order_matches[0]["color"]

            bucket = get_bucket(
                item_name,
                producing_process_by_item.get(item_name.lower(), ""),
                tag,
                color,
            )
            left_at = _effective_at(row["day"], row["created_at"])
            enter(bucket, left_at, row["day"], -qty)
            if frozen(bucket, left_at):
                # Already gone when somebody counted this shelf.
                continue
            bucket["consumedQty"] += qty
            bucket["wastedQty" if row["kind"] == "Wastage" else "returnedQty"] += qty
            record(
                bucket,
                row["day"],
                row["kind"],
                str(row["ref"] or ""),
                str(row["reason"] or ""),
                -qty,
                at=left_at,
            )

        # Settle the draws that named only part of a colour, oldest first, so
        # the lot that used the frames first is the one that gets them and
        # the answer never depends on the order lots were read in.
        #
        # Every row is judged by its own book on the lot's day, which the
        # live replay and the one behind a count (apply_anchors=False) keep
        # alike. So a lot is on the same row in both, and is in one ledger:
        # not in two, and not in none.
        part_named_draws.sort(
            key=lambda d: (
                d["day"] or date.min,
                d["moment"] or datetime.min,
                d["lotRef"],
                d["itemName"].lower(),
                d["color"].lower(),
            )
        )
        for d in part_named_draws:
            item_key, named = d["itemName"].lower(), d["color"]
            own_row = buckets.get((item_key, "", named.lower()))
            held = {named: _held_on(own_row, d["day"], d["moment"]) if own_row else 0.0}
            if held[named] < d["qty"]:
                for b in rows_naming_more(item_key, named.lower()):
                    held[b["color"]] = _held_on(b, d["day"], d["moment"])
            pays = color_row_that_pays(named, d["qty"], held)
            remarks = d["lotRemarks"]
            if pays != named:
                note = _PART_NAMED_NOTE.format(named)
                remarks = f"{remarks} -- {note}" if remarks else note
            use_up(
                d["itemName"],
                pays,
                d["qty"],
                d["lotDate"],
                d["lotRef"],
                remarks,
                d["freezeAt"],
            )

        # Settle the COMMON-scoped consumption held back above.
        #
        # A COMMON component means "this recipe consumes the item whatever
        # colour it is", so it used to debit the blank-colour bucket and only
        # that one. Where the upstream item is colour-tracked, though, EVERY
        # credit it has lands in a NAMED bucket and the blank one is never
        # credited at all -- so the debit sank a bucket that structurally
        # cannot hold stock, while the real coloured buckets never drained.
        # That is the whole of the -111 on "Fitted Rim 20 inch Mega Hub
        # Black" and six more like it: not over-consumption, just consumption
        # pointed at a bucket with nothing in it.
        #
        # Pass 3 already solved this exact shape for Dispatch, which likewise
        # carries no colour of its own: take the blank bucket first (so
        # nothing changes wherever a real colourless credit exists), then
        # greedily drain whichever coloured buckets still have stock, and
        # dump any true shortfall back on the blank one so the total debited
        # still equals the total consumed and a genuine over-consumption
        # stays visible as a negative instead of being silently absorbed.
        for key, entry in common_consumption_by_item.items():
            item_name = entry["itemName"]
            process_id_for_item = producing_process_by_item.get(key, "")
            blank_bucket = get_bucket(item_name, process_id_for_item, "", "")

            # Which buckets can pay depends on the ITEM, not on the draw, and
            # nothing inside the draw loop below creates a bucket -- so build
            # the candidate set once here rather than per draw.
            #
            # Per draw it was the single most expensive thing the rebuild did:
            # a full scan and re-sort of every bucket in the pool for every
            # colour-agnostic draw. Profiled on 7,200 lots that came to
            # 5.8 MILLION str.lower() calls and ~7,000 list sorts, dwarfing the
            # SQL it was all built from (260 ms of scans against a 1.2 s
            # rebuild). The result was identical every time.
            #
            # Stable order so a rebuild is repeatable rather than dependent on
            # dict insertion order, which follows whichever lot happened to be
            # credited first.
            # Units only, exactly as Pass 3 filters its own candidates --
            # credit and debit have to agree on which buckets are goods
            # (migration 043). A non-counting bucket is a packing set
            # recorded per colour on units the primary axis already counted,
            # so draining it takes stock off something that never held any,
            # and the shortfall it should have shown never appears.
            #
            # Pass 3 got this filter when 043 landed; this drain did not, and
            # the live pool shows what that cost: "Fitted Frame 20 inch
            # Crysta S/Rim" read 2 units HIGHER than it held, because 2 units
            # of consumption sat on its SeaGreen annotation bucket where the
            # item total -- which excludes annotations -- could not see them.
            # Overstating what Dispatch may ship is the direction that hurts.
            colored = [
                b
                for b in buckets.values()
                if b["outputItemName"].lower() == key
                and not b["productTag"]
                and b["color"]
                and _bucket_counts_as_units(b)
            ]
            colored.sort(key=lambda b: _color_order_key(b["color"]))

            # Settle draw by draw, oldest first, instead of as one undated
            # lump applied after everything else. Two things follow, and
            # both were wrong before:
            #
            #   - a draw can be frozen out of a bucket that was recounted
            #     after it, because those parts had already left the shelf
            #     when somebody counted what was on it;
            #   - which bucket pays is decided against the stock that
            #     existed ON THAT DAY, not against final balances. You
            #     cannot consume stock that had not been made yet.
            #
            # The second of those was a claim this comment made long before
            # the arithmetic kept it: availability was read straight off
            # producedQty - consumedQty, which contains every credit in the
            # table whatever its date. _available_at is what makes it true,
            # and its docstring covers why the cutoff is a day rather than a
            # timestamp.
            draws = sorted(
                entry.get("draws") or [(None, None, entry["qty"], "", "", None)],
                key=lambda d: (d[0] or datetime.min, str(d[3])),
            )
            # One summarising line per bucket per draw: which bucket pays is
            # decided by this settlement rather than by any single lot, but
            # the lot that caused the draw is still the honest reference.
            for (
                _draw_at,
                draw_date,
                draw_qty,
                draw_ref,
                draw_remarks,
                freeze_at,
            ) in draws:
                remaining = draw_qty
                blank_eligible = not frozen(blank_bucket, freeze_at)

                if blank_eligible:
                    available_blank = _available_at(blank_bucket, draw_date)
                    take = min(remaining, available_blank)
                    if take:
                        blank_bucket["consumedQty"] += take
                        remaining -= take
                        record(
                            blank_bucket,
                            draw_date,
                            "Colour-agnostic Consumption",
                            draw_ref,
                            _COMMON_DRAIN_NOTE,
                            -take,
                            at=freeze_at,
                        )

                if remaining > 0:
                    for bucket in colored:
                        if remaining <= 0:
                            break
                        if frozen(bucket, freeze_at):
                            continue
                        available = _available_at(bucket, draw_date)
                        take = min(remaining, available)
                        if not take:
                            continue
                        bucket["consumedQty"] += take
                        remaining -= take
                        record(
                            bucket,
                            draw_date,
                            "Colour-agnostic Consumption",
                            draw_ref,
                            _COMMON_DRAIN_NOTE,
                            -take,
                            at=freeze_at,
                        )

                # What nothing could pay belongs to the ITEM -- which colour
                # ran short is exactly what is not known -- so it is the
                # colourless bucket's to show, and only that bucket's. It
                # stays a negative rather than being absorbed, because that
                # negative is the signal.
                #
                # Once the colourless bucket has been counted after the draw,
                # that count has settled it: somebody looked at the row
                # carrying the shortfall and said what is there. Booking it
                # anywhere else would re-apply the very consumption the
                # freeze just excluded.
                #
                # It used to be booked anyway, on the first colour in
                # `colored` order with no count after the draw -- and a
                # colour first made AFTER the draw never has one. Reported
                # 2026-10-06: LOT-PKG011-0002, dated 21/07, read -30 on
                # "Blue-Sky Blue / BCP" and then -35 on "Orange-White / BCP",
                # rows whose first frames were made on 06/10 and whose own
                # stock was never short. Each count entered to clear it
                # handed it to the next uncounted colour, and every colour
                # made later was next in line.
                if remaining > 0 and blank_eligible:
                    blank_bucket["consumedQty"] += remaining
                    record(
                        blank_bucket,
                        draw_date,
                        "Colour-agnostic Consumption",
                        draw_ref,
                        _COMMON_DRAIN_SHORTFALL_NOTE,
                        -remaining,
                        at=freeze_at,
                    )

    if (headers_table := config_maps.TABLE_NAMES.get("DISPATCH_HEADERS")) and (
        lines_table := config_maps.TABLE_NAMES.get("DISPATCH_LINES")
    ):
        # Pass 3: debit finished-goods buckets by Dispatch quantity. A
        # Product-tagged bucket is matched by its tag; an untagged
        # final-stage bucket has no tag, so Dispatch's own "Product ID"
        # for that lot is the Output Item Name itself (see
        # dispatch_service._compute_ready_to_dispatch_map) -- fall back to
        # matching on that, restricted to final-stage buckets so an
        # untagged intermediate-WIP bucket sharing the same Output Item
        # Name from a non-final process is never touched. Dispatch is
        # header+lines (migration 023) -- this aggregation already treated
        # every row as just a (product_id, qty) contribution regardless of
        # which physical row it came from, so switching the source query to
        # a join needs no change to the aggregation itself.
        cur.execute(
            f"SELECT l.id, l.product_id, l.qty, h.dispatch_date, h.created_at, "
            f"h.dispatch_number FROM {lines_table} l "
            f"JOIN {headers_table} h ON h.id = l.header_id WHERE h.deleted_at IS NULL"
        )
        # Per dispatch, not summed across all of them: a dispatch that left
        # before a bucket was recounted is already missing from what was
        # counted, and debiting it again takes the same goods off twice.
        dispatch_draws_by_key: dict = {}
        for row in cur.fetchall():
            product_id = str(row["product_id"] or "").strip()
            if not product_id:
                continue
            key = product_id.lower()
            dispatch_draws_by_key.setdefault(key, []).append(
                (
                    _effective_at(row["dispatch_date"], row.get("created_at")),
                    row["dispatch_date"],
                    float(row["qty"] or 0),
                    str(row["dispatch_number"] or ""),
                    # Two lines on ONE header for ONE product tie on every
                    # other key -- same date, same moment, same reference --
                    # so without the line's own id the sort falls back to the
                    # order dispatch_lines was read in, and that query has no
                    # ORDER BY. The bucket totals came out the same either
                    # way (the drain is greedy over a fixed candidate list),
                    # but the ledger split one dispatch into different rows
                    # on different rebuilds: 40 + 10 one time, 20 + 30 the
                    # next, for the same two lines.
                    row["id"],
                )
            )

        # Dispatch carries no color of its own, so a Product Tag (or
        # untagged Output Item Name) credited across multiple color
        # buckets (a multi-color final-stage lot) can't be debited by
        # color -- greedily drain whichever color buckets have stock
        # first, dumping any leftover (over-dispatch beyond total
        # availability) on the first bucket so the total consumedQty
        # across all matching buckets still equals the total dispatched
        # qty.
        for key, draws in dispatch_draws_by_key.items():
            # Units only. The drain is color-blind by necessity (Dispatch
            # carries no color), so left unfiltered it happily debits a
            # sub-group bucket -- and once those buckets stopped being
            # summed as availability, a debit landing there would vanish
            # from the figure the over-dispatch guard reads, leaving stock
            # that could be dispatched again and again without the
            # available qty ever moving. The live Packing case had 30 of
            # its 40 dispatched units sitting on 'Kit Bag 24"' / 'Small Kit
            # 24"' for exactly this reason. Credit and debit have to agree
            # on which buckets are goods.
            matching = [
                b
                for b in buckets.values()
                if b["productTag"]
                and b["productTag"].lower() == key
                and _bucket_counts_as_units(b)
            ]
            if not matching:
                matching = [
                    b
                    for b in buckets.values()
                    if not b["productTag"]
                    and b["outputItemName"].lower() == key
                    and b["processId"]
                    and b["processId"].lower() in final_stage_ids
                    and _bucket_counts_as_units(b)
                ]
            if not matching:
                continue

            # Stable order, for exactly the reason the colour-agnostic drain
            # above sorts its own candidates: which bucket pays must be a
            # property of the DATA, not of the order rows came back in.
            #
            # `buckets` is a dict, so iterating it follows insertion order,
            # which follows the Pass 1 production query -- and that query has
            # no ORDER BY. Two colour buckets of 50 against a dispatch of 60
            # gave Red 50 / Blue 10 or Blue 50 / Red 10 purely according to
            # which lot happened to be read first, and a sequential scan
            # changes its mind whenever a row is updated or the table is
            # vacuumed. Editing an unrelated lot could therefore move stock
            # between colour buckets with no quantity changing anywhere.
            #
            # The item-level total was always right -- this only ever
            # misattributed WITHIN a product -- but a per-colour figure that
            # will not reproduce is a figure nobody can act on, and the usual
            # response to one is a manual correction, which then freezes the
            # wrong history in place.
            #
            # Name before colour because a Product Tag can legitimately span
            # more than one output item name.
            matching.sort(
                key=lambda b: (
                    b["outputItemName"].lower(),
                    _color_order_key(b["color"]),
                )
            )

            for draw_at, draw_date, draw_qty, draw_ref, _line_id in sorted(
                draws, key=lambda d: (d[0] or datetime.min, str(d[3]), d[4])
            ):
                remaining = draw_qty
                for bucket in matching:
                    if remaining <= 0:
                        break
                    if frozen(bucket, draw_at):
                        # Left the building before this bucket was counted.
                        continue
                    available = _available_at(bucket, draw_date)
                    take = min(remaining, available)
                    if not take:
                        continue
                    bucket["consumedQty"] += take
                    remaining -= take
                    record(
                        bucket,
                        draw_date,
                        "Dispatch",
                        draw_ref,
                        _DISPATCH_DRAIN_NOTE,
                        -take,
                        at=draw_at,
                    )

                if remaining > 0:
                    # Only a colour that existed when the goods left can have
                    # been in them, so only one of those -- with no count
                    # since -- may carry what nothing could pay. If every
                    # colour that existed then has been counted since, those
                    # counts already reflect the departure, and charging it
                    # again takes the same units off twice.
                    #
                    # It used to go to the first colour with no count after
                    # the dispatch, and a colour first made AFTER it never
                    # has one: Blue and Red made in July and since counted,
                    # and a July dispatch landed on the first Green lot of
                    # October. The colour-agnostic settlement above did the
                    # same with frames (reported 2026-10-06).
                    #
                    # Where none of the product was on record yet that day, a
                    # date is wrong somewhere and no count can have absorbed
                    # the dispatch. It stays on the first uncounted colour,
                    # as before: dropping it would let Ready to Dispatch
                    # offer the same goods twice.
                    cutoff = (
                        datetime.combine(draw_date, time.max)
                        if draw_date is not None
                        else None
                    )
                    existed = [
                        b
                        for b in matching
                        if cutoff is None
                        or (
                            b["firstCreditAt"] is not None
                            and b["firstCreditAt"] <= cutoff
                        )
                    ]
                    shortfall_bucket = next(
                        (b for b in (existed or matching) if not frozen(b, draw_at)),
                        None,
                    )
                    if shortfall_bucket is not None:
                        # Dispatched beyond anything this product had. It
                        # stays as a negative rather than being absorbed --
                        # see the audit note on migration 045: a -230
                        # belongs to the ITEM, and pinning it to one
                        # arbitrary colour is misattribution, not
                        # arithmetic.
                        shortfall_bucket["consumedQty"] += remaining
                        record(
                            shortfall_bucket,
                            draw_date,
                            "Dispatch",
                            draw_ref,
                            _DISPATCH_SHORTFALL_NOTE,
                            -remaining,
                            at=draw_at,
                        )

    return buckets


_POOL_COLUMNS = (
    "output_item_name, process_id, product_tag, produced_qty, consumed_qty, "
    "available_qty, color, counts_toward_total, wasted_qty, returned_qty"
)


def _as_written(row: dict) -> tuple:
    """A stored pool row as _recalculate_warehouse_pool writes one."""
    return (
        row["output_item_name"],
        row["process_id"],
        row["product_tag"],
        float(row["produced_qty"]),
        float(row["consumed_qty"]),
        float(row["available_qty"]),
        row["color"],
        row["counts_toward_total"],
        float(row["wasted_qty"]),
        float(row["returned_qty"]),
    )


def _recalculate_warehouse_pool(cur, events: list | None = None) -> None:
    """Full rebuild of erp.warehouse_pool from source data -- mirrors
    recalculateStock()'s "always rebuild from source data" approach.
    Pass `events` (a list) to have its ledger lines appended to it.
    """
    # DATA-002. DELETE-then-INSERT the whole table is about as
    # concurrency-hostile as a write gets: two transactions doing it at once
    # each delete the other's not-yet-committed rows from their own snapshot,
    # and the loser's INSERTs land on top of a table the winner also rebuilt.
    # The result is a pool that reflects neither run.
    #
    # Rebuilt from history, so it is self-healing across runs -- but only if
    # the runs do not interleave. This is called from eight different save
    # and delete paths across production, dispatch and process, so two of them
    # overlapping is ordinary, not exotic.
    #
    # Namespace-wide rather than per-bucket: the rebuild has no per-key
    # granularity to exploit. So every save that touches the pool waits for
    # the one before it, and what this function costs is what they wait.
    locks.lock_namespace(cur, locks.POOL)

    buckets = _build_warehouse_pool_buckets(cur, include_opening=True, events=events)

    rows = [
        (
            bucket["outputItemName"],
            bucket["processId"],
            bucket["productTag"],
            float(bucket["producedQty"]),
            float(bucket["consumedQty"]),
            float(bucket["producedQty"] - bucket["consumedQty"]),
            bucket["color"],
            _bucket_counts_as_units(bucket),
            float(bucket["wastedQty"]),
            float(bucket["returnedQty"]),
        )
        for bucket in buckets.values()
        if bucket["outputItemName"]
    ]

    # Many saves move nothing here -- a lot still being made, a remark -- and
    # then there is nothing to write.
    cur.execute(f"SELECT {_POOL_COLUMNS} FROM erp.warehouse_pool ORDER BY id")
    if rows == [_as_written(row) for row in cur.fetchall()]:
        return

    # All of it rather than the rows that differ: readers that do not sort
    # get the rows in the order they were written, and for the colour axes
    # (process_service._pool_items_by_colors) the first row of an item
    # decides. In one statement, not one per row: 2,946 of those took most of
    # a second on the production server (2026-12-28).
    cur.execute("DELETE FROM erp.warehouse_pool")
    psycopg2.extras.execute_values(
        cur,
        f"INSERT INTO erp.warehouse_pool ({_POOL_COLUMNS}) VALUES %s",
        rows,
        page_size=1000,
    )


def _get_real_history_colors_by_process(cur) -> dict:
    """processIdLower -> set of colorLower with real (non-manual) history:
    produced via a Completed Production lot (Pass 1) or consumed via a
    Pool-sourced component / Dispatch (Pass 2-3). Deliberately excludes
    Pass 0 (Opening Balances and adjustWarehousePoolManually corrections,
    both recorded in erp.warehouse_pool_opening) so a color whose only
    warehouse_pool activity is manual can be told apart from one with real
    production/consumption history -- see exclude_warehouse_pool_colors,
    which uses this instead of erp.warehouse_pool's own produced/consumed
    qty (that column includes Pass 0 and so can't make the distinction).
    """
    buckets = _build_warehouse_pool_buckets(cur, include_opening=False)
    result: dict = {}
    for bucket in buckets.values():
        process_id = bucket["processId"].strip().lower()
        color = bucket["color"].strip().lower()
        if not process_id or not color:
            continue
        if bucket["producedQty"] == 0 and bucket["consumedQty"] == 0:
            continue
        result.setdefault(process_id, set()).add(color)

    # A Labor bill's goods are a Pass 0 row but no manual entry: excluding the
    # colour would purge them from under the bill.
    cur.execute(
        "SELECT process_id, color FROM erp.warehouse_pool_opening "
        "WHERE bill_header_id IS NOT NULL AND btrim(COALESCE(color, '')) <> ''"
    )
    for row in cur.fetchall():
        result.setdefault(row["process_id"].strip().lower(), set()).add(
            row["color"].strip().lower()
        )
    return result


def _get_warehouse_pool_bucket_available_qty(
    cur, output_item_name: str, product_tag: str, color: str
) -> float:
    cur.execute(
        """
        SELECT available_qty FROM erp.warehouse_pool
        WHERE lower(output_item_name) = lower(%s) AND lower(COALESCE(product_tag, '')) = lower(%s)
              AND lower(COALESCE(color, '')) = lower(%s)
        """,
        (
            str(output_item_name or "").strip(),
            str(product_tag or "").strip(),
            str(color or "").strip(),
        ),
    )
    row = cur.fetchone()
    return float(row["available_qty"]) if row else 0.0


def _get_warehouse_pool_bucket_produced_qty(
    cur, output_item_name: str, product_tag: str, color: str
) -> float:
    cur.execute(
        """
        SELECT produced_qty FROM erp.warehouse_pool
        WHERE lower(output_item_name) = lower(%s) AND lower(COALESCE(product_tag, '')) = lower(%s)
              AND lower(COALESCE(color, '')) = lower(%s)
        """,
        (
            str(output_item_name or "").strip(),
            str(product_tag or "").strip(),
            str(color or "").strip(),
        ),
    )
    row = cur.fetchone()
    return float(row["produced_qty"]) if row else 0.0


def _assert_produced_stays_nonnegative(
    cur, output_item_name: str, product_tag: str, color: str, delta: float
) -> None:
    """Rejects a manual entry that would drive a bucket's produced_qty below
    zero. produced_qty is the SUM OF CREDITS -- opening balances plus
    Completed lot output -- so a negative one is not a stock shortage, it is
    arithmetically impossible: it says the bucket was produced a negative
    number of times.

    A negative AVAILABLE qty is left entirely alone by this check. That is
    the legitimate over-consumption signal (a lot was completed drawing more
    than the pool held -- see production_service._validate_pool_availability,
    which warns and proceeds by design) and it must stay visible so the
    shortfall gets counted and entered. This guards only the arithmetic that
    cannot be true, never the balance that is merely unwelcome.

    Both manual write paths funnel through here, because both append a delta
    row to erp.warehouse_pool_opening and neither had a floor: an inline
    correction typed as a negative Available Qty went straight in.
    "14 inch Ford D/Gaddi Steel Rim" [Blue] reached produced = -19 that way
    -- +20, then -20 ("no stock entered yet"), then -19 whose own remark
    reads "bug" -- and, its process since deleted, became uncorrectable.
    """
    current = _get_warehouse_pool_bucket_produced_qty(
        cur, output_item_name, product_tag, color
    )
    if current + delta < -0.0001:
        label = f'"{output_item_name}"'
        if color:
            label += f' in color "{color}"'
        raise ValueError(
            f"This correction would take {label} to a produced quantity of "
            f"{current + delta:g}, which cannot happen -- produced stock is the sum of opening "
            f"balances and completed lots, so it can never be negative. Its current produced "
            f"quantity is {current:g}. Record the physical count you actually have instead; if "
            f"stock was consumed that was never entered, leave the negative Available Qty "
            f"standing -- that is the signal that a count is owed."
        )


def _get_pool_available_qty_map(cur) -> dict:
    """{itemNameLower: {"total": n, "byColor": {colorLower: n}}} for every
    UNTAGGED (intermediate WIP) bucket -- a component scoped to COMMON may
    draw from `total`; one scoped to a specific color draws from
    `byColor[colorLower]`. Internal batch-read helper, not RPC-exposed --
    see module docstring.

    `total` leaves out a row marked "Not stock" (migration 043), as the
    colour-agnostic drain does: such a draw can never be paid from one.
    """
    result: dict = {}
    cur.execute(
        "SELECT output_item_name, product_tag, color, available_qty, counts_toward_total "
        "FROM erp.warehouse_pool"
    )
    for row in cur.fetchall():
        item_name = str(row["output_item_name"] or "").strip().lower()
        product_tag = str(row["product_tag"] or "").strip()
        if not item_name or product_tag:
            continue
        color = str(row["color"] or "").strip().lower()
        available_qty = float(row["available_qty"] or 0)

        entry = result.setdefault(item_name, {"total": 0.0, "byColor": {}})
        if row["counts_toward_total"]:
            entry["total"] += available_qty
        entry["byColor"][color] = entry["byColor"].get(color, 0.0) + available_qty
    return result


def pool_stock_by_color(cur, output_item_name: str) -> dict:
    """{colour: available} for one intermediate pool item's coloured rows,
    leaving out those that only annotate units another row counts
    (migration 043)."""
    cur.execute(
        """
        SELECT color, available_qty FROM erp.warehouse_pool
        WHERE lower(output_item_name) = lower(%s)
              AND btrim(COALESCE(product_tag, '')) = ''
              AND btrim(COALESCE(color, '')) <> ''
              AND counts_toward_total
        ORDER BY lower(color)
        """,
        (str(output_item_name or "").strip(),),
    )
    return {
        row["color"].strip(): float(row["available_qty"] or 0) for row in cur.fetchall()
    }


def pool_component_qty(cur, comp: dict, qty: float, unit_maps: dict) -> float:
    """`qty` of a POOL component in pieces, which is what the pool counts
    (items_service.pool_unit_info). The one conversion Pass 2 debits by and
    the availability check reads, so a 2 Dozen draw is 24 out of the bucket in
    both. `unit_maps` is the caller's dict, so a scan reads the two masters
    once."""
    unit = str(comp.get("unit") or "").strip()
    if not unit:
        return qty
    if not unit_maps:
        unit_maps["items"] = items_service.get_item_unit_info_map(cur)
        unit_maps["units"] = units_service.get_units_map(cur)
    item_name = str(comp.get("itemName") or "").strip()
    unit_info = items_service.pool_unit_info(
        unit_maps["items"], unit_maps["units"], item_name
    )
    try:
        return units_service.convert_qty_to_base_unit(
            qty, unit, unit_info, unit_maps["units"]
        )
    except ValueError:
        # Unconvertible (e.g. no Weight-per-Base-Unit set yet) -- fall back
        # to the as-entered qty rather than blocking the whole recalculation
        # over one bad recipe row.
        return qty


def pool_balances(cur) -> dict:
    """{(item, colour): (label, available)} of the untagged rows, as the pool
    stands: what credit_removal_warning compares with afterwards."""
    cur.execute(
        "SELECT output_item_name, color, available_qty FROM erp.warehouse_pool "
        "WHERE btrim(COALESCE(product_tag, '')) = ''"
    )
    balances = {}
    for row in cur.fetchall():
        name, color = row["output_item_name"] or "", row["color"] or ""
        balances[(name.strip().lower(), color.strip().lower())] = (
            f'"{name}"' + (f" ({color})" if color else ""),
            float(row["available_qty"] or 0),
        )
    return balances


def credit_removal_warning(cur, before: dict) -> str | None:
    """Warns (never blocks) when goods just taken back out of the Warehouse
    Pool -- a lot or a Labor bill deleted -- had already been used: a row the
    rebuild left below zero, and lower than in `before` (pool_balances, read
    ahead of the delete).

    Read off the pool rather than worked out from the lot. A lot's goods are
    under its colours combined ("Red-White / Black") and its process's own
    item name, and a guess by the lot's plain colours warned about rows it
    never touched and missed the ones it had.
    """
    short = []
    for key, (label, now) in pool_balances(cur).items():
        if now < -0.0001 and now < before.get(key, ("", 0.0))[1] - 0.0001:
            short.append(f"{label}: {now:.2f}")
    if not short:
        return None
    short.sort()
    listed = ", ".join(short[:5])
    if len(short) > 5:
        listed += f" and {len(short) - 5} more"
    return (
        f"Warning: this leaves the Warehouse Pool negative for {listed} "
        "-- these goods had already been used. The pool balance will show negative until corrected."
    )


# ─────────────────────────────────────────────────────────────────────────
# Warehouse Pool Opening
# ─────────────────────────────────────────────────────────────────────────


@rpc_method("getWarehousePoolOpeningData")
def get_warehouse_pool_opening_data():
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        process_name_by_id = {
            p["processId"].strip().lower(): p["processName"]
            for p in process_service._get_all_processes(cur)
        }
        cur.execute(
            """
            SELECT id, output_item_name, process_id, product_tag, color, qty, opening_date, remarks,
                   bill_header_id
            FROM erp.warehouse_pool_opening
            """
        )
        rows = cur.fetchall()

    records = []
    for row in rows:
        output_item_name = row["output_item_name"] or ""
        if not output_item_name:
            continue
        process_id = row["process_id"] or ""
        records.append(
            {
                "rowIdx": row["id"],
                "outputItemName": output_item_name,
                "processId": process_id,
                "processName": process_name_by_id.get(process_id.lower(), process_id),
                "productTag": row["product_tag"] or "",
                "color": row["color"] or "",
                "qty": float(row["qty"]),
                "date": date_utils.to_display_string(row["opening_date"]) or "",
                "dateRaw": date_utils.to_iso_string(row["opening_date"]) or "",
                "remarks": row["remarks"] or "",
                "fromBill": row["bill_header_id"] is not None,
            }
        )

    records.sort(key=lambda r: (r["dateRaw"] or "", r["rowIdx"]), reverse=True)
    return build_response(True, records)


def unfinished_pool_colors(cur, item_names=None, pool_rows=None) -> list:
    """What the lots still being made will bring into the pool, by colour.

    The pool has a row only for what a Completed lot made, so the next stage
    could not name a colour until the lot before it was Completed. These rows
    let its form offer the colours of a Pending or In Progress lot too, each
    spelled as Pass 1 will spell it (lot_color_credits). They are never
    written to the pool: nothing is in stock until the lot is Completed.

    One row per lot and colour, in _get_all_warehouse_pool_rows_for_color_axes'
    shape plus the quantity still to come -- a lot received in parts has the
    rest of it to come, what was received being in the pool already --
    and `unfinished`. `item_names` narrows them to those outputs.
    """
    table = config_maps.TABLE_NAMES.get("PRODUCTION")
    if not table:
        return []
    cur.execute(
        f"""
        SELECT id, lot_number, process_id, output_item_name, product_id,
               color_breakdown, qty, status, assigned_to, production_date
        FROM {table}
        WHERE deleted_at IS NULL
          AND lower(coalesce(status, '')) IN ('pending', 'in progress', '')
        ORDER BY production_date, id
        """
    )
    lots = [row for row in cur.fetchall() if row["color_breakdown"]]
    if not lots:
        return []

    # Which pool item each lot makes, as Pass 1 decides it.
    processes = {
        p["processId"].strip().lower(): p
        for p in process_service._get_all_processes(cur)
    }
    lots_by_item: dict = {}
    for lot in lots:
        process = processes.get(str(lot["process_id"] or "").strip().lower()) or {}
        own = str(lot["output_item_name"] or "").strip()
        default = str(process.get("outputItemName") or "").strip()
        name = own or default if process.get("isFinalStage") else default or own
        if name:
            lots_by_item.setdefault(name.lower(), []).append((name, lot))

    if item_names is None:
        wanted = list(lots_by_item)
    else:
        asked = {str(n or "").strip().lower() for n in item_names}
        wanted = [key for key in lots_by_item if key in asked]
    if not wanted:
        return []

    if pool_rows is None:
        pool_rows = process_service._get_all_warehouse_pool_rows_for_color_axes(cur)
    color_links = process_service._get_all_process_color_links(cur)
    receipts_by_lot = lot_receipts.load_receipts(cur, [lot["id"] for lot in lots])
    rows_by_item: dict = {}
    readings: dict = {}

    def reading_of(process_id: str) -> tuple:
        """(independent axes, axis order) of one process -- the order with
        what ITS inputs have coming, so a cycle fitted on frames still being
        painted is named frame first, as it will be once they are done."""
        if process_id not in readings:
            components = process_service._fetch_process_components(cur, process_id)
            coming = [
                row
                for key in process_service._pool_item_keys(components)
                for row in rows_of(key)
            ]
            axes = process_service._compute_color_axes_for_process(
                process_id, components, pool_rows + coming, color_links
            )
            readings[process_id] = (
                set(process_service._independent_axis_keys(cur, process_id)),
                {axis["key"].lower(): i for i, axis in enumerate(axes)},
            )
        return readings[process_id]

    def rows_of(item_key: str) -> list:
        if item_key in rows_by_item:
            return rows_by_item[item_key]
        # Set before it is filled: a recipe that leads back to itself stops here.
        rows = rows_by_item[item_key] = []
        for name, lot in lots_by_item.get(item_key, []):
            breakdown = lot["color_breakdown"]
            process_id = str(lot["process_id"] or "").strip()
            noted = any((e or {}).get("countsTowardTotal") is False for e in breakdown)
            independent, order = reading_of(process_id) if noted else (set(), None)
            shape = balance = None
            if receipts := receipts_by_lot.get(lot["id"]):
                shape = lot_receipts.LotShape(breakdown, lot["qty"])
                balance = shape.balance(lot_receipts.received_amounts(receipts))
            for color, qty, counts, entry in lot_color_credits(
                breakdown, independent, order
            ):
                qty = float(qty or 0)
                if shape is not None:
                    qty = shape.entry_qty(entry, qty, balance)
                if qty <= 0:
                    continue
                rows.append(
                    {
                        "outputItemName": name,
                        "processId": process_id,
                        "productTag": str(lot["product_id"] or "").strip(),
                        "color": color,
                        "counts": counts,
                        "qty": qty,
                        "lotNumber": str(lot["lot_number"] or ""),
                        "status": str(lot["status"] or ""),
                        "assignedTo": str(lot["assigned_to"] or ""),
                        "date": lot["production_date"],
                        "unfinished": True,
                    }
                )
        return rows

    return [row for key in wanted for row in rows_of(key)]


@rpc_method("getUnfinishedPoolColors")
def get_unfinished_pool_colors():
    """The pool colours still being made, for the Production Lot form: what
    is coming beside what is available, and which lots it comes from. One
    entry per pool item and colour.

    A product's own (tagged) goods are left out, as the form leaves them out
    of what is available: no lot can draw on them."""
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        rows = [r for r in unfinished_pool_colors(cur) if not r["productTag"]]

    counted = {
        (r["outputItemName"].lower(), r["color"].lower()) for r in rows if r["counts"]
    }
    entries: dict = {}
    for r in rows:
        key = (r["outputItemName"].lower(), r["color"].lower())
        if not r["counts"] and key in counted:
            # A colour one lot only notes (seats "Grey") and another counts:
            # the noted units are counted under their own colour already.
            continue
        entry = entries.setdefault(
            key,
            {
                "outputItemName": r["outputItemName"],
                "processId": r["processId"],
                "color": r["color"],
                "qty": 0.0,
                "lots": [],
            },
        )
        entry["qty"] += r["qty"]
        lot = next((x for x in entry["lots"] if x["lotNumber"] == r["lotNumber"]), None)
        if lot is not None:
            lot["qty"] += r["qty"]
            continue
        entry["lots"].append(
            {
                "lotNumber": r["lotNumber"],
                "status": r["status"],
                "assignedTo": r["assignedTo"],
                "qty": r["qty"],
            }
        )
    return build_response(True, list(entries.values()))


def _known_pool_colors(cur, process_id: str) -> list:
    """The colours a process keeps its stock under: the list the opening
    stock form's own Color dropdown shows. Empty for a colourless process."""
    components = process_service._fetch_process_components(cur, process_id)
    pool_rows_for_axes = process_service._pool_rows_with_unfinished(cur, components)
    color_links = process_service._get_all_process_color_links(cur)
    overrides = process_service._get_all_process_color_overrides(cur).get(
        process_id.lower()
    )
    logged_colors = list(
        process_service._get_production_logged_colors_by_process(cur, process_id).get(
            process_id.lower(), []
        )
    )
    return process_service._compute_known_colors_for_process(
        process_id,
        components,
        pool_rows_for_axes,
        color_links,
        logged_colors,
        overrides,
    )["colors"]


def bill_line_pool_color(cur, process: dict, color: str, known_by_process: dict) -> str:
    """The colour a Labor bill line's goods go into the pool under, spelled
    as the process spells it. The line's colour is typed on the bill, and in
    the pool a typing slip is not a label: it opens a bucket of its own that
    no lot draws on. `known_by_process` is the caller's, so a bill reads each
    process's colours once."""
    process_id = process["processId"]
    known = known_by_process.get(process_id)
    if known is None:
        known = known_by_process[process_id] = _known_pool_colors(cur, process_id)
    if not known:
        return ""
    if not color:
        raise ValueError(
            f'"{process["processName"]}" keeps its stock by colour. '
            "Choose a Color on each line to add it to the Warehouse Pool."
        )
    for name in known:
        if name.lower() == color.lower():
            return name
    raise ValueError(
        f'"{color}" is not a colour of "{process["processName"]}", so it can\'t go '
        "into the Warehouse Pool. Pick one of its colours, or add it to the process first."
    )


def set_bill_pool_entries(
    cur, header_id: int, entries: list, reference: str, bill_date, booked_at
) -> None:
    """Makes what a Labor bill holds in the pool match `entries`, each
    {process, color, qty}. Rewritten whole, as the bill's own lines are, so an
    edit can never add its goods a second time.

    The moment comes from the bill, never from this save. Stamped "now", an
    edit would land after a recount that already includes these goods and
    count them twice. It is the rule a lot follows, and for the same reason.
    """
    cur.execute(
        "DELETE FROM erp.warehouse_pool_opening WHERE bill_header_id = %s",
        (header_id,),
    )
    had_entries = cur.rowcount > 0

    merged: dict = {}
    for entry in entries:
        process = entry["process"]
        key = (process["processId"], entry["color"].lower())
        merged.setdefault(key, {**entry, "qty": 0.0})["qty"] += entry["qty"]
    merged = {key: e for key, e in merged.items() if e["qty"]}
    if not merged and not had_entries:
        return

    user_id = get_current_user_id()
    entry_at = _effective_at(bill_date, booked_at)
    for entry in merged.values():
        process = entry["process"]
        cur.execute(
            """
            INSERT INTO erp.warehouse_pool_opening
                (output_item_name, process_id, process_master_id, product_tag, color, qty,
                 opening_date, opening_at, remarks, created_by, bill_header_id)
            VALUES (%s, %s, %s, '', %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                process["outputItemName"],
                process["processId"],
                _find_process_master_id(cur, process["processId"]),
                entry["color"],
                entry["qty"],
                bill_date,
                entry_at,
                reference,
                user_id,
                header_id,
            ),
        )
    _recalculate_warehouse_pool(cur)


def drop_bill_pool_entries(cur, header_id: int) -> str | None:
    """Takes a deleted bill's goods back out of the pool. Returns the warning
    deleting a lot gives when they have already been used, or None."""
    before = pool_balances(cur)
    cur.execute(
        "DELETE FROM erp.warehouse_pool_opening WHERE bill_header_id = %s",
        (header_id,),
    )
    if not cur.rowcount:
        return None
    _recalculate_warehouse_pool(cur)
    return credit_removal_warning(cur, before)


@rpc_method("saveWarehousePoolOpening", mutation=True)
@database.transactional
def save_warehouse_pool_opening(conn, cur, form_data):
    form_data = form_data or {}

    process_id = str(form_data.get("processId") or "").strip()
    if not process_id:
        raise ValueError("A Process is required.")

    all_processes = process_service._get_all_processes(cur)
    process = _find_process_record(process_id, all_processes)
    if process is None:
        raise ValueError("Selected Process was not found.")
    if not process["outputItemName"]:
        raise ValueError(
            f'Process "{process["processName"]}" has no Output Item Name configured.'
        )

    # Product Tag is meaningful only for a final-stage process's own
    # finished output -- silently blanked (not rejected) for any other
    # process, matching the source exactly.
    product_tag = (
        str(form_data.get("productTag") or "").strip()
        if process["isFinalStage"]
        else ""
    )
    color = str(form_data.get("color") or "").strip()

    # A per-entry Output Item Name override -- same final-stage-only
    # reasoning as Product Tag above, and mirrors Production's own per-lot
    # override (production_service.save_production). Silently ignored (not
    # rejected) for a WIP process: _build_warehouse_pool_buckets's Pass 0
    # only keeps a non-default name segregated for final-stage output, so
    # accepting one here for a WIP process would just merge back into the
    # process default at the next recalculation anyway.
    output_item_name = process["outputItemName"]
    if process["isFinalStage"]:
        override = str(form_data.get("outputItemName") or "").strip()
        if override:
            output_item_name = override

    # A process with known colors (from its own component recipe, linked
    # processes, or colors already seen in Production/Warehouse Pool) tracks
    # stock per-color -- an opening balance logged without one would land in
    # an untagged bucket a color-aware Production/Dispatch lot never looks
    # at. Mirrors the same _compute_known_colors_for_process call the form's
    # own Color dropdown (getProcessColorGroups) is populated from, so
    # "the dropdown showed choices" and "a color is required" always agree.
    if not color:
        if _known_pool_colors(cur, process_id):
            raise ValueError(
                f'Process "{process["processName"]}" tracks stock per-color -- choose a Color for this opening balance.'
            )

    qty = _validate_number(form_data.get("qty"), -10000000, 10000000)
    if qty == 0:
        raise ValueError("Opening Quantity cannot be zero.")

    # A downward opening entry is a correction and may legitimately be
    # negative -- but only down to zero produced, never past it.
    if qty < 0:
        _assert_produced_stays_nonnegative(
            cur, output_item_name, product_tag, color, qty
        )

    opening_date = date_utils.to_safe_date(form_data.get("date")) or date.today()
    # No MAX_REMARKS_LENGTH truncation here -- a genuine inconsistency in
    # the source (Process/BOM/Contractor Rate all truncate, this doesn't),
    # faithfully preserved.
    remarks = str(form_data.get("remarks") or "").strip()

    process_master_id = _find_process_master_id(cur, process["processId"])
    user_id = get_current_user_id()

    # Stamp the effective moment explicitly, by the same rule the reader
    # infers one with. Left to the column's DEFAULT NOW() (migration 045)
    # this said "takes effect the instant it was typed", so an opening
    # balance BACKDATED three weeks landed after a recount taken today and
    # was credited on top of a count that already included it -- exactly the
    # double-apply 045 exists to stop, on the one table it was written for.
    #
    # Production and Dispatch never had the problem because neither stores a
    # booked-at moment it could get wrong: both call _effective_at on the
    # row's own date. This does the same thing at write time, so a row dated
    # today keeps its time of day and a backdated one takes the start of the
    # day it is dated for.
    opening_at = _effective_at(opening_date, datetime.now())

    cur.execute(
        """
        INSERT INTO erp.warehouse_pool_opening
            (output_item_name, process_id, process_master_id, product_tag, color, qty, opening_date, opening_at, remarks, created_by)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        (
            output_item_name,
            process["processId"],
            process_master_id,
            product_tag,
            color,
            qty,
            opening_date,
            opening_at,
            remarks,
            user_id,
        ),
    )

    _recalculate_warehouse_pool(cur)

    return build_response(
        True, None, f'Opening stock for "{output_item_name}" recorded.'
    )


def _opening_entry_id(row_idx) -> int:
    try:
        return int(row_idx)
    except (TypeError, ValueError):
        raise ValueError("Invalid opening stock entry selected for deletion.")


def _opening_entry_effect(cur, entry_id: int, predict_after: bool = True) -> dict:
    """One manual Warehouse Pool entry, and what deleting it does to its
    bucket.

    Deleting a manual entry does not simply take its quantity back off. A
    recount REPLACES the history behind it, so removing the newest one
    hands the bucket back to the count before it -- or, with none left, to
    whatever its lots and entries add up to -- and removing an older count,
    already inside a newer one, moves nothing at all. Which of those applies
    is the pool's own arithmetic, so the answer comes from running it with
    and without the entry. predict_after=False skips the second run, for a
    caller about to delete the row and recalculate for real.
    """
    cur.execute(
        "SELECT id, output_item_name, product_tag, color, qty, counted_qty, "
        "opening_date, remarks, bill_header_id FROM erp.warehouse_pool_opening "
        "WHERE id = %s",
        (entry_id,),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError("That entry no longer exists. Refresh and try again.")
    if row["bill_header_id"] is not None:
        raise ValueError(
            f"This stock came from {row['remarks']}. Edit or delete the bill instead."
        )

    keys: dict = {}
    before = _build_warehouse_pool_buckets(cur, opening_keys=keys)
    key = keys.get(entry_id) or (
        str(row["output_item_name"] or "").strip().lower(),
        str(row["product_tag"] or "").strip().lower(),
        str(row["color"] or "").strip().lower(),
    )
    bucket = before.get(key) or {}

    def available(buckets: dict) -> float:
        b = buckets.get(key)
        return b["producedQty"] - b["consumedQty"] if b else 0.0

    counted = None if row["counted_qty"] is None else float(row["counted_qty"])
    effect = {
        "rowIdx": row["id"],
        # The two values deleteWarehousePoolOpening's drift check compares,
        # as stored on the row -- not the bucket's names, which Pass 0 can
        # resolve differently for a WIP process.
        "outputItemName": row["output_item_name"] or "",
        "qty": float(row["qty"]),
        "type": _opening_entry_type(counted, row["remarks"]),
        "date": date_utils.to_display_string(row["opening_date"]) or "",
        "remarks": _opening_entry_reason(row["remarks"]),
        "countedQty": counted,
        "bucketName": bucket.get("outputItemName", row["output_item_name"] or ""),
        "bucketProductTag": bucket.get("productTag", row["product_tag"] or ""),
        "bucketColor": bucket.get("color", row["color"] or ""),
        "currentQty": available(before),
    }
    if predict_after:
        effect["qtyAfter"] = available(
            _build_warehouse_pool_buckets(
                cur, exclude_opening_ids=frozenset({entry_id})
            )
        )
    return effect


@rpc_method("previewDeleteWarehousePoolOpening")
def preview_delete_warehouse_pool_opening(row_idx):
    """What deleting one manual Warehouse Pool entry would leave the bucket
    at, without deleting it.

    The confirmation used to say "This will reduce the Warehouse Pool bucket
    by that quantity", which is true of opening stock and not of a recount.
    Metallic Purple-Purple's +10 correction of 2026-10-05, once a later count
    stood on top of it, would have been announced as taking 10 off -- and
    deleting it moves nothing. Asking the server is the only way to say what
    will actually happen, and it also lets somebody see what a bucket reads
    without an entry, without deleting anything.
    """
    target_id = _opening_entry_id(row_idx)
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        effect = _opening_entry_effect(cur, target_id)
    return build_response(True, effect)


@rpc_method("deleteWarehousePoolOpening", mutation=True)
@database.transactional
def delete_warehouse_pool_opening(
    conn, cur, row_idx, expected_output_item_name=None, expected_qty=None
):
    target_id = _opening_entry_id(row_idx)

    cur.execute(
        "SELECT output_item_name, qty FROM erp.warehouse_pool_opening WHERE id = %s",
        (target_id,),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError("Invalid opening stock entry selected for deletion.")

    # Optimistic-concurrency check, only applied if BOTH expected values
    # were provided -- matches delete_contractor_payment's precedent.
    if expected_output_item_name is not None and expected_qty is not None:
        if (
            str(row["output_item_name"] or "").strip().lower()
            != str(expected_output_item_name or "").strip().lower()
            or abs(float(row["qty"]) - float(expected_qty)) > 0.0001
        ):
            raise ValueError(
                "Data mismatch: The entry has been modified or shifted. Please refresh."
            )

    # Read the bucket under the pool lock, so the "before" recorded below is
    # the figure this delete changes and not one a concurrent rebuild is
    # about to replace. _recalculate_warehouse_pool takes the same lock
    # again, which a transaction-scoped advisory lock allows.
    locks.lock_namespace(cur, locks.POOL)
    entry = _opening_entry_effect(cur, target_id, predict_after=False)

    cur.execute("DELETE FROM erp.warehouse_pool_opening WHERE id = %s", (target_id,))
    _recalculate_warehouse_pool(cur)

    before = entry["currentQty"]
    after = _get_warehouse_pool_bucket_available_qty(
        cur, entry["bucketName"], entry["bucketProductTag"], entry["bucketColor"]
    )

    # A deleted entry moves a pool figure with no lot behind it, exactly as
    # a correction does, so it goes in the same history: who, when, and
    # what the bucket read either side. Without this the history kept
    # listing a correction that no longer existed, and nothing said who had
    # taken it out.
    what = (
        f"counted {entry['countedQty']:g}"
        if entry["countedQty"] is not None
        else f"{entry['qty']:+g}"
    )
    reason = f"Deleted {entry['type']} dated {entry['date']} ({what})"
    if entry["remarks"]:
        reason += f": {entry['remarks']}"
    cur.execute(
        """
        INSERT INTO erp.warehouse_pool_adjustments (output_item_name, product_tag, color, old_value, new_value, reason, created_by)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
        """,
        (
            entry["bucketName"],
            entry["bucketProductTag"],
            entry["bucketColor"],
            before,
            after,
            reason,
            get_current_user_id(),
        ),
    )

    label = entry["bucketName"] + (
        f" · {entry['bucketColor']}" if entry["bucketColor"] else ""
    )
    if abs(after - before) < 0.0001:
        message = f"Entry deleted. {label} is unchanged at {after:g}."
    else:
        message = f"Entry deleted. {label} went from {before:g} to {after:g}."
    return build_response(
        True, {"oldAvailableQty": before, "newAvailableQty": after}, message
    )


@rpc_method("adjustWarehousePoolManually", mutation=True)
@database.transactional
def adjust_warehouse_pool_manually(
    conn,
    cur,
    output_item_name,
    process_id,
    product_tag,
    color,
    new_available_qty,
    reason,
):
    item_name = str(output_item_name or "").strip()
    if not item_name:
        raise ValueError("Output Item Name is required.")

    proc_id = str(process_id or "").strip()
    if not proc_id:
        raise ValueError("Originating Process is required.")

    all_processes = process_service._get_all_processes(cur)
    if _find_process_record(proc_id, all_processes) is None:
        raise ValueError("Originating Process was not found.")

    try:
        new_qty = float(new_available_qty)
    except (TypeError, ValueError):
        new_qty = math.nan
    if not math.isfinite(new_qty):
        raise ValueError("Corrected quantity must be a valid number.")

    reason_text = str(reason or "").strip()
    if not reason_text:
        raise ValueError("A reason is required for manual stock corrections.")

    tag = str(product_tag or "").strip()
    color_val = str(color or "").strip()

    old_qty = _get_warehouse_pool_bucket_available_qty(cur, item_name, tag, color_val)
    delta = new_qty - old_qty
    # A shelf that agrees with the book is a count like any other, and is
    # recorded, as stock_service.adjust_stock_manually does: turned away as
    # "nothing to adjust", the bucket went on starting from an older count,
    # and a lot dated before this one still moved it. Below zero there is no
    # shelf to agree with.
    if delta == 0 and new_qty < 0:
        # buildResponse() forces data to null on failure -- bypassed here
        # (matches the source) so the UI can reconcile a stale on-screen
        # value instead of being stuck re-submitting a rejected no-op edit.
        return {
            "success": False,
            "data": {"oldAvailableQty": old_qty, "newAvailableQty": old_qty},
            "message": "The Warehouse Pool shows this shortfall already. Enter what is on the shelf.",
        }

    if delta < 0:
        _assert_produced_stays_nonnegative(cur, item_name, tag, color_val, delta)

    process_master_id = _find_process_master_id(cur, proc_id)
    user_id = get_current_user_id()

    # counted_qty is what makes this row a RECOUNT rather than a delta
    # (migration 045): the pool seeds the bucket with this figure and
    # discards everything dated at or before opening_at, because all of it
    # is already inside what was counted. opening_at is NOW() rather than
    # today's date so a count taken this afternoon outranks a lot booked
    # this morning -- the two used to be indistinguishable.
    cur.execute(
        """
        INSERT INTO erp.warehouse_pool_opening
            (output_item_name, process_id, process_master_id, product_tag, color, qty,
             counted_qty, opening_date, opening_at, remarks, created_by)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, NOW(), %s, %s)
        """,
        (
            item_name,
            proc_id,
            process_master_id,
            tag,
            color_val,
            delta,
            new_qty,
            date.today(),
            f"Correction: {reason_text}",
            user_id,
        ),
    )
    _recalculate_warehouse_pool(cur)
    settled_qty = _get_warehouse_pool_bucket_available_qty(
        cur, item_name, tag, color_val
    )

    # There used to be a settling loop here: measure how far the bucket
    # landed from the typed figure, widen this same opening row by the
    # residual, recalculate, repeat up to three times. It was written when a
    # correction was a plain delta on produced_qty and the colour-agnostic
    # (COMMON) settlement could eat part of it the instant it was credited.
    #
    # Migration 045 removed both halves of that. A correction now carries
    # counted_qty and Pass 0 SEEDS the bucket with it -- `qty` is not read
    # for the anchor row at all -- so widening `qty` cannot move the result
    # by even one unit. And the draws that used to eat the correction are
    # dated before the count, so the freeze already excludes them.
    #
    # What was left was a loop that could not converge and did damage
    # trying: three full pool rebuilds under the namespace lock, and a
    # stored `qty` walked to whatever the residual happened to make it. A
    # bucket holding a lot dated after the count went 28 -> 16 -> 4 -> -8,
    # so getWarehousePoolOpeningData listed "-8" against a count of 40 and
    # deleteWarehousePoolOpening's concurrency check compared against it.
    #
    # It was also aiming at the wrong target. A lot, an opening or a
    # dispatch dated AFTER the count is supposed to move the bucket off the
    # counted figure -- that is what carrying a count forward means. Forcing
    # settled == counted would have subtracted real, later production. So
    # the count is recorded as the count, later movement applies on top of
    # it, and any gap is explained rather than fought.
    cur.execute(
        """
        INSERT INTO erp.warehouse_pool_adjustments (output_item_name, product_tag, color, old_value, new_value, reason, created_by)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
        """,
        (item_name, tag, color_val, old_qty, settled_qty, reason_text, user_id),
    )

    # The count stands. Where the bucket does not read it back, that is
    # movement dated after the count carrying forward on top of it, which is
    # correct behaviour and not a failed correction -- so it is named as
    # such, with somewhere to go and look.
    moved_since = settled_qty - new_qty
    if abs(moved_since) > 0.0001:
        direction = "added to" if moved_since > 0 else "taken from"
        message = (
            f"Counted {new_qty:g}; this bucket now reads {settled_qty:g}. "
            f"{abs(moved_since):g} was {direction} it by movement dated after the "
            f"count, which carries forward on top of it. Open the ledger to see "
            f"what moved."
        )
    elif delta == 0:
        message = (
            f"Counted {new_qty:g}, the same as the book. "
            "The Warehouse Pool starts from this count."
        )
    else:
        message = "Warehouse Pool stock adjusted successfully."

    return build_response(
        True,
        {
            "oldAvailableQty": old_qty,
            "newAvailableQty": settled_qty,
            "requestedQty": new_qty,
            # Kept for the client, which reads both. They no longer diverge:
            # a count is recorded as the count, never widened past it.
            "appliedDelta": delta,
            "expectedDelta": delta,
            # What the bucket actually holds now, so the caller can show it
            # instead of deriving it from a delta. Pass 0 REPLACES a
            # recounted bucket's produced/consumed rather than adding to
            # them, so (old produced + delta) is not what is stored.
            "producedQty": _get_warehouse_pool_bucket_produced_qty(
                cur, item_name, tag, color_val
            ),
        },
        message,
    )


@rpc_method("getWarehousePoolAdjustmentHistory")
def get_warehouse_pool_adjustment_history():
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute(
            """
            SELECT wpa.output_item_name, wpa.product_tag, wpa.color, wpa.old_value, wpa.new_value,
                   wpa.reason, wpa.created_at, u.email AS user_email
            FROM erp.warehouse_pool_adjustments wpa
            LEFT JOIN public.users u ON u.user_id = wpa.created_by
            ORDER BY wpa.created_at DESC
            """
        )
        rows = cur.fetchall()

    records = [
        {
            "date": row["created_at"].isoformat(),
            "outputItemName": row["output_item_name"],
            "productTag": row["product_tag"] or "",
            "color": row["color"] or "",
            "oldValue": float(row["old_value"]),
            "newValue": float(row["new_value"]),
            "reason": row["reason"] or "",
            "user": row["user_email"] or "",
        }
        for row in rows
    ]
    return build_response(True, records)


# ─────────────────────────────────────────────────────────────────────────
# Warehouse Pool
# ─────────────────────────────────────────────────────────────────────────


@rpc_method("setWarehousePoolBucketCountsTowardTotal", mutation=True)
@database.transactional
def set_warehouse_pool_bucket_counts_toward_total(
    conn, cur, output_item_name, process_id, product_tag, color, counts_toward_total
):
    """Declare whether one Warehouse Pool bucket is stock or an annotation.

    The process-level totals and Ready-to-Dispatch availability sum only
    the buckets that are stock (migration 043). Where a production lot
    credited the bucket, that verdict is read off the lot's colorBreakdown
    and needs no help. Where one never did -- a bucket opened by Opening
    Stock or an inline Available Qty correction -- there is nothing to read
    and no safe way to guess (see migration 044 on why the colour-name
    heuristic was measured and rejected), so the operator says.

    Stored in its own table, not on erp.warehouse_pool: that table is a
    cache _recalculate_warehouse_pool rewrites in full on every mutating
    call, so a flag written there would last until the next save. Setting
    one recalculates immediately, so the totals move while the operator is
    still looking at the row they changed.

    `counts_toward_total` is required and boolean -- there is no "clear it
    and go back to guessing" through this path, because a bucket the
    operator has looked at is a bucket with an answer.
    """
    item_name = str(output_item_name or "").strip()
    if not item_name:
        raise ValueError("Output Item Name is required.")

    if isinstance(counts_toward_total, str):
        flag_text = counts_toward_total.strip().lower()
        if flag_text not in ("true", "false"):
            raise ValueError("Counts-toward-total must be true or false.")
        counts = flag_text == "true"
    elif isinstance(counts_toward_total, bool):
        counts = counts_toward_total
    else:
        raise ValueError("Counts-toward-total must be true or false.")

    proc_id = str(process_id or "").strip()
    tag = str(product_tag or "").strip()
    color_val = str(color or "").strip()
    if not color_val:
        # The blank-colour bucket is the process's whole output when it has
        # no colour breakdown at all. Excluding it would zero the process
        # rather than describe it, which is never what this control means.
        raise ValueError(
            "A colour-less bucket is the process's own output and always counts."
        )

    cur.execute(
        """
        INSERT INTO erp.warehouse_pool_bucket_flags
            (output_item_name, process_id, product_tag, color, counts_toward_total, updated_by)
        VALUES (%s, %s, %s, %s, %s, %s)
        ON CONFLICT (lower(output_item_name), lower(product_tag), lower(color))
        DO UPDATE SET counts_toward_total = EXCLUDED.counts_toward_total,
                      process_id = EXCLUDED.process_id,
                      updated_by = EXCLUDED.updated_by,
                      updated_at = NOW()
        """,
        (item_name, proc_id, tag, color_val, counts, get_current_user_id()),
    )

    _recalculate_warehouse_pool(cur)
    return build_response(
        True,
        {"countsTowardTotal": counts},
        f'"{color_val}" is now counted as {"stock" if counts else "a sub-group"}.',
    )


@rpc_method("getWarehousePoolData")
def get_warehouse_pool_data():
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute(
            """
            SELECT id, output_item_name, process_id, product_tag, produced_qty, consumed_qty, available_qty, color,
                   counts_toward_total
            FROM erp.warehouse_pool
            """
        )
        rows = cur.fetchall()

    records = [
        {
            "rowIdx": row["id"],
            "outputItemName": row["output_item_name"] or "",
            "processId": row["process_id"] or "",
            "productTag": row["product_tag"] or "",
            "producedQty": float(row["produced_qty"]),
            "consumedQty": float(row["consumed_qty"]),
            # False for a non-counting sub-group bucket -- still listed as
            # its own combination, but excluded from any PROCESS-level sum
            # (see migration 043 and stock.js's pool row totals).
            "countsTowardTotal": bool(row["counts_toward_total"]),
            "availableQty": float(row["available_qty"]),
            "color": row["color"] or "",
        }
        for row in rows
        if row["output_item_name"]
    ]
    records.sort(key=lambda r: (r["outputItemName"].lower(), r["color"].lower()))
    return build_response(True, records)


@rpc_method("getWarehousePoolLedger")
def get_warehouse_pool_ledger(output_item_name, product_tag=None, color=None):
    """Every movement in and out of ONE Warehouse Pool bucket, in date order,
    with a running balance that closes on that bucket's real Available Qty.

    Built by replaying _build_warehouse_pool_buckets with an event sink, so
    the ledger IS the pool's own arithmetic rather than a second reading of
    it.

    Where a bucket has been recounted, the movements the count absorbed are
    replayed too (apply_anchors=False) and shown behind it, flagged
    `superseded`. The pool's arithmetic is untouched by this -- those
    movements still do not move the bucket, which is the whole of migration
    045 -- but an operator asking "how did it get to this number" can now
    see the history, the balance the book had reached, and the variance the
    count booked against it. Hiding them answered the arithmetic question
    and lost the audit one.

    The client used to assemble this itself from getProductionData +
    getWarehousePoolOpeningData + getWarehousePoolAdjustmentHistory, and had
    drifted from the backend in five separate ways -- a per-lot output item
    name hid a lot entirely, neither leg could match a COMPOSITE bucket
    colour, a lot was credited to its composite AND its bare bucket, and
    every manual correction was counted twice because it is recorded in two
    tables. Buckets fed by the colour-agnostic (COMMON) or Dispatch drains
    could not be reproduced client-side at all, those being settlements
    across an item rather than per-lot lines.
    """
    # Reject a non-string rather than str()-ing it into a name no bucket can
    # have. A caller that passes its arguments as one list (Api.call is
    # variadic -- call(method, ...args) -- so an array arrives as a single
    # argument) otherwise gets HTTP 200, success true and an empty ledger,
    # which is indistinguishable from a bucket that genuinely has no history.
    # That cost a long hunt over a bucket with 19 movements in it.
    for label, value in (
        ("Output Item Name", output_item_name),
        ("Product Tag", product_tag),
        ("Colour", color),
    ):
        if value is not None and not isinstance(value, str):
            raise ValueError(
                f"{label} must be text, got {type(value).__name__}. "
                f"Pass the ledger's arguments individually, not as one list."
            )

    name = str(output_item_name or "").strip()
    if not name:
        raise ValueError("Output Item Name is required.")
    tag = str(product_tag or "").strip()
    col = str(color or "").strip()

    want = (name.lower(), tag.lower(), col.lower())

    events: list = []
    absorbed_events: list = []
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        anchor = _get_bucket_anchors(cur).get(want)
        _build_warehouse_pool_buckets(cur, include_opening=True, events=events)
        if anchor is not None:
            # Same passes, freeze lifted -- see _build_warehouse_pool_buckets.
            # Only run when this bucket actually has a count to look behind.
            _build_warehouse_pool_buckets(
                cur, include_opening=True, events=absorbed_events, apply_anchors=False
            )

    return build_response(
        True, pool_ledger_lines(want, anchor, events, absorbed_events)
    )


def pool_ledger_lines(want, anchor, events, absorbed_events) -> list:
    """One bucket's ledger, newest first, from the pool's own replay: `events`
    with its recounts in force, `absorbed_events` with them lifted (only read
    when `anchor`, the bucket's newest recount, is given). Apart so the audit
    can draw every bucket's ledger from one replay instead of two per bucket."""
    live = [e for e in events if e["bucketKey"] == want]

    # Settlement lines (the COMMON and Dispatch drains) are an allocation
    # across the item rather than a single lot's line, but they carry the
    # moment of the draw that caused them, so they sort into the dated
    # history like anything else. An undated line still sorts last, and the
    # closing balance still lands on Available Qty.
    def in_date_order(rows: list) -> list:
        # Sorting on the date alone is a STABLE sort, so two movements on the
        # same day kept the order their source query returned them in -- and
        # neither the production nor the dispatch query has an ORDER BY. The
        # closing balance was unaffected, but the intermediate balances were
        # not: the same two lots could read 40 then 65, or 35 then 65, on
        # consecutive openings of the same ledger.
        #
        # `at` breaks the tie with the effective moment the passes already
        # judged each event by, which is also the more correct reading: a lot
        # booked at 15:00 belongs before one booked at 18:00, and a backdated
        # entry (moment unknown, so start-of-day) belongs before both. The
        # remaining keys only exist so that two events sharing even that are
        # still ordered by something fixed rather than by luck.
        return sorted(
            rows,
            key=lambda e: (
                e["date"] is None,
                e["date"] or date.min,
                e["at"] or datetime.min,
                e["type"],
                e["ref"],
                e["sourceId"] or 0,
            ),
        )

    # The Recount line Pass 0 wrote for the CURRENT anchor, if there is one.
    recount = next((e for e in live if e["type"] == "Recount"), None)

    absorbed: list = []
    if anchor is not None and recount is not None:
        anchor_at, _counted_qty, anchor_id = anchor
        absorbed = in_date_order(
            [
                e
                for e in absorbed_events
                if e["bucketKey"] == want
                and e["at"] is not None
                and e["at"] <= anchor_at
                # The anchor row itself is the Recount line below, not part
                # of the history it absorbed.
                and e["sourceId"] != anchor_id
            ]
        )

    def emit(e, in_qty, out_qty, balance, superseded, extra=None):
        row = {
            "date": date_utils.to_display_string(e["date"]) if e["date"] else "",
            "dateRaw": date_utils.to_iso_string(e["date"]) if e["date"] else "",
            "type": e["type"],
            "ref": e["ref"],
            "remarks": e["remarks"],
            "inQty": in_qty,
            "outQty": out_qty,
            "balance": balance,
            # True = this movement is already inside a later count, so it is
            # shown for audit but does not carry into the live balance.
            "superseded": superseded,
            # The erp.warehouse_pool_opening row behind a manual line --
            # opening stock, a correction or a recount -- which is what
            # deleteWarehousePoolOpening takes. None for a lot, a dispatch
            # or a write-off: those are deleted where they were entered.
            "entryId": e["sourceId"],
        }
        if extra:
            row.update(extra)
        return row

    records = []
    balance = 0.0

    if absorbed:
        # What the pool made of this bucket BEFORE anybody counted it. These
        # movements are real and they are why the shelf held what it held --
        # dropping them left an operator with a balance and no way to see
        # how it was arrived at. They keep their own running balance, which
        # closes on the figure the book had when the count was taken.
        for e in absorbed:
            balance += e["inQty"] - e["outQty"]
            records.append(emit(e, e["inQty"], e["outQty"], balance, True))

        computed = balance
        counted = recount["inQty"] - recount["outQty"]
        # The count enters the ledger as what it actually did to the book:
        # the difference between what was counted and what was computed. That
        # keeps ONE running balance continuous from the first movement to the
        # last -- computed + variance = counted -- instead of restarting it,
        # and the variance is the number a stocktake exists to produce.
        variance = counted - computed
        records.append(
            emit(
                recount,
                variance if variance > 0 else 0.0,
                -variance if variance < 0 else 0.0,
                counted,
                False,
                {
                    "countedQty": counted,
                    "computedBalance": computed,
                    "variance": variance,
                },
            )
        )
        balance = counted
        tail = in_date_order([e for e in live if e is not recount])
    else:
        # No count, or nothing behind it: unchanged: the Recount (if any)
        # states the shelf and opens the ledger on that figure.
        tail = in_date_order(live)

    for e in tail:
        balance += e["inQty"] - e["outQty"]
        records.append(emit(e, e["inQty"], e["outQty"], balance, False))

    records.reverse()  # newest first, as the modal renders it
    return records


@rpc_method("getPoolAvailableQty")
def get_pool_available_qty(output_item_name):
    # Bare number return, not build_response(...) -- see module docstring.
    target = str(output_item_name or "").strip().lower()
    if not target:
        return 0
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        entry = _get_pool_available_qty_map(cur).get(target)
    return entry["total"] if entry else 0


# ─────────────────────────────────────────────────────────────────────────
# Pool item photos (migrations 058, 060)
# ─────────────────────────────────────────────────────────────────────────
#
# One photo per pool item -- a Process's Output Item Name -- and colour: a
# Red-White frame and a Black one each have their own. The colour is the
# bucket's, as the bucket spells it; product tags share it; '' is the item's
# photo with no colour. Seen and set on the Warehouse Pool screens and on an
# inspection checklist (inspection_service.attach_photos), and served by its
# own address like an Items Master photo (items_service), at
# /erp/pool-photo/<id>?v=<row_version>, so it loads only when shown.
#
# A colour with no photo of its own shows none: another colour's photo, or
# the no-colour one, would show the inspector the wrong colour.


def pool_photo_url(photo_id, row_version) -> str:
    return (
        f"/erp/pool-photo/{int(photo_id)}?v={items_service.photo_version(row_version)}"
    )


def _name_keys(names) -> list:
    return sorted({str(n or "").strip().lower() for n in names} - {""})


def pool_photo_key(output_item_name, color="") -> tuple:
    """How a pool photo is looked up: (name, colour), each trimmed and
    lower-cased, '' for no colour."""
    return (
        str(output_item_name or "").strip().lower(),
        str(color or "").strip().lower(),
    )


def _pool_photo_rows(cur, names=None) -> list:
    sql = "SELECT id, output_item_name, color, row_version FROM erp.pool_item_photos"
    params: tuple = ()
    if names is not None:
        keys = _name_keys(names)
        if not keys:
            return []
        sql += " WHERE lower(output_item_name) = ANY(%s)"
        params = (keys,)
    cur.execute(sql + " ORDER BY lower(output_item_name), lower(color)", params)
    return cur.fetchall()


def pool_photo_urls(cur, names=None) -> dict:
    """{pool_photo_key: photo address} for every photo of the pool items
    that have one -- all of them, or only those named in `names`."""
    return {
        pool_photo_key(r["output_item_name"], r["color"]): pool_photo_url(
            r["id"], r["row_version"]
        )
        for r in _pool_photo_rows(cur, names)
    }


def pool_item_names(cur, names) -> dict:
    """{name lower-cased: the name as the pool spells it} for those of
    `names` that are pool items: a live Process's Output Item, or a name a
    bucket holds."""
    keys = _name_keys(names)
    if not keys:
        return {}
    cur.execute(
        """
        SELECT output_item_name FROM erp.warehouse_pool
         WHERE lower(output_item_name) = ANY(%s)
        UNION ALL
        SELECT output_item_name FROM erp.process_master
         WHERE deleted_at IS NULL AND lower(output_item_name) = ANY(%s)
        """,
        (keys, keys),
    )
    found: dict = {}
    for row in cur.fetchall():
        name = str(row["output_item_name"] or "").strip()
        if name:
            found.setdefault(name.lower(), name)
    return found


def pool_photo_label(output_item_name, color="") -> str:
    """A photo's name: "Painted Frame · Red-White", or the name alone for no
    colour."""
    return " · ".join(
        part
        for part in (str(output_item_name or "").strip(), str(color or "").strip())
        if part
    )


def save_pool_photo(cur, output_item_name, image, color="") -> dict:
    """Puts `image` on the pool item `output_item_name` in `color` ('' for
    no colour), in place of any photo that colour had; the item's other
    colours keep theirs. Returns {"outputItemName", "color", "photoUrl"}. The
    caller has checked that the name is a pool item and that the user may
    do this."""
    image = items_service.check_servable_photo(image)
    name = str(output_item_name or "").strip()
    if not name:
        raise ValueError("Output Item Name is required.")
    color = str(color or "").strip()
    if len(color) > 255:
        raise ValueError("That colour name is too long for a photo.")
    cur.execute(
        """
        INSERT INTO erp.pool_item_photos (output_item_name, color, image, updated_by)
        VALUES (%s, %s, %s, %s)
        ON CONFLICT (lower(output_item_name), lower(color))
        DO UPDATE SET image = EXCLUDED.image, updated_by = EXCLUDED.updated_by
        RETURNING id, output_item_name, color, row_version
        """,
        (name, color, image, get_current_user_id()),
    )
    row = cur.fetchone()
    return {
        "outputItemName": row["output_item_name"],
        "color": row["color"],
        "photoUrl": pool_photo_url(row["id"], row["row_version"]),
    }


def get_pool_photo(photo_id: int):
    """(mimetype, bytes, version) for a pool item's photo, or None when there
    is no such photo or it is not a raster image."""
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute(
            "SELECT image, row_version FROM erp.pool_item_photos WHERE id = %s",
            (photo_id,),
        )
        row = cur.fetchone()
    if row is None:
        return None
    decoded = items_service.decode_photo(row["image"])
    if decoded is None:
        return None
    return decoded[0], decoded[1], items_service.photo_version(row["row_version"])


def get_pool_photo_version(photo_id: int):
    """The version get_pool_photo would answer with, read without the photo
    itself (see items_service.get_item_photo_version), or None."""
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT row_version FROM erp.pool_item_photos WHERE id = %s", (photo_id,)
        )
        row = cur.fetchone()
    return None if row is None else items_service.photo_version(row[0])


@rpc_method("getPoolItemPhotos")
def get_pool_item_photos():
    """Every pool photo, as [{outputItemName, color, photoUrl}], color ''
    for an item's no-colour photo. The Warehouse Pool screens look a bucket
    up by its Output Item Name and colour; a Process with no bucket yet
    still finds its photos.

    A list rather than the {name: address} map migration 058 sent, so a
    screen still running the older script finds no photo under a name, and
    shows a camera, instead of taking a colour map for an address."""
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        return build_response(
            True,
            [
                {
                    "outputItemName": r["output_item_name"],
                    "color": r["color"],
                    "photoUrl": pool_photo_url(r["id"], r["row_version"]),
                }
                for r in _pool_photo_rows(cur)
            ],
        )


@rpc_method("setPoolItemPhoto", mutation=True)
@database.transactional
def set_pool_item_photo(conn, cur, output_item_name, image, color=""):
    """Adds or changes the photo of one colour of a pool item ('' for the
    item with no colour) from the Warehouse Pool screens. It is that
    colour's photo everywhere: every product tag of it, and every
    inspection checklist row that draws on it. The item's other colours
    keep theirs."""
    name = pool_item_names(cur, [output_item_name]).get(
        str(output_item_name or "").strip().lower()
    )
    if name is None:
        raise ValueError(
            f"{str(output_item_name or '').strip() or 'That item'} is not an "
            "Output Item of any Process, so it is not a Warehouse Pool item."
        )
    saved = save_pool_photo(cur, name, image, color)
    label = pool_photo_label(saved["outputItemName"], saved["color"])
    return build_response(True, saved, f"Photo saved for {label}.")
