"""What every save of an existing record keeps, whichever screen it came from.

1. A field the form did not send keeps what is saved: kept_text for the
   record's own, saved_lines_of to find which saved line a line's come from.

   The phone's forms show fewer fields than the desktop's, and a missing one
   used to be read as blank: changing a PO's remarks on the phone cleared its
   description, and a Labor Job bill became a Goods bill, its frames moving
   from the Warehouse Pool into Items Stock, because the phone never said
   which kind it was. A field that is sent blank is still cleared.

2. A form filled from an old copy is refused: refuse_if_changed.

   A form is filled from a list that was loaded earlier, and sends the whole
   record back. With a quantity corrected from 10 to 15 in between, saving a
   remark on the old copy put the 10 back, and nobody was told.

Both hold for a phone still running a version from before them, and for an
edit it queued with no signal: the first needs nothing from the form, and a
form that sends no version is saved as it always was.
"""

from __future__ import annotations

import hashlib

from flask import current_app, has_app_context

from .current_user import get_current_user_id


def kept_text(form_data: dict, key: str, saved) -> str:
    """What a save leaves in a text field: the form's value, or `saved` when
    the form did not send the field at all."""
    value = form_data[key] if key in form_data else saved
    return str(value or "").strip()


def saved_lines_of(lines: list, saved: list, same_item, unchanged) -> list:
    """The saved line each of a save's lines was, or None for a new one.

    Lines carry no id of their own, so a line was one for the same item. Of
    several for one item it was the `unchanged` one, and otherwise the next in
    the order both lists are in.
    """
    left = list(saved)
    was = [None] * len(lines)
    for same in (lambda a, b: same_item(a, b) and unchanged(a, b), same_item):
        for i, line in enumerate(lines):
            if was[i] is not None:
                continue
            row = next((r for r in left if same(line, r)), None)
            if row is not None:
                left.remove(row)
                was[i] = row
    return was


# ─────────────────────────────────────────────────────────────────────────
# Has the record changed since the form was opened?
# ─────────────────────────────────────────────────────────────────────────


class RecordChanged(ValueError):
    """The record is not what the form was filled from.

    A ValueError, so the RPC layer answers it like any refused save. `data`
    goes out with that answer (rpc.py), so the screen can keep the form open
    and load the list behind it again.
    """

    data = {"recordChanged": True}


def version_of(values) -> str:
    """A short mark of what a record says now, for the form filled from it to
    send back (refuse_if_changed).

    Made from the values and not from row_version: that moves on writes no
    form would undo, and stays still when only the lines change -- an item
    renamed, or a vendor's rate changed by somebody's PO.

    Keyed with the app's secret, because the values include prices. A plain
    hash would let someone whose role hides prices work one out, by trying
    prices until the hash matched.
    """
    secret = current_app.config.get("SECRET_KEY") if has_app_context() else None
    key = hashlib.sha256(str(secret or "").encode()).digest()
    return hashlib.blake2b(repr(values).encode(), key=key, digest_size=8).hexdigest()


def versions(rows, key: str, without: tuple = ()) -> dict:
    """{record: version_of what its rows say}, for a list read with one row or
    more to a record. `key` is the column that says whose a row is; `without`
    names the columns no form sends back, so that a change to one of those
    refuses nothing."""
    said: dict = {}
    for row in rows:
        values = [v for k, v in row.items() if k not in without]
        said.setdefault(row[key], []).append(values)
    return {record: version_of(values) for record, values in said.items()}


def refuse_if_changed(
    cur, table: str, record_id: int, form_data: dict, load, what: str
) -> None:
    """Raise RecordChanged unless the record still is what the form was filled
    from: the version its list gave it, sent back as `expectedVersion`.

    `load` returns the record as its list would give it now.
    The caller has locked the record's row (FOR UPDATE), so of two saves
    arriving together the second waits, and then sees the first.

    `table` is always a literal from our own code, never request input.
    """
    expected = str(form_data.get("expectedVersion") or "").strip()
    if not expected or {row["version"] for row in load()} == {expected}:
        return
    cur.execute(
        f"SELECT updated_at, updated_by FROM {table} WHERE id = %s", (record_id,)
    )
    raise RecordChanged(
        f"{what} has changed since you opened it"
        f"{_last_edit(cur, cur.fetchone() or {})}. Nothing was saved. "
        "Open it again to see the change, then make yours."
    )


def _last_edit(cur, row) -> str:
    """ " (last edited 24/12/2026 2:32 PM by Ramesh)", from the record's own
    row, or as much of it as is known."""
    at, by = row.get("updated_at"), row.get("updated_by")
    if at is None:
        return ""
    who = ""
    if by is not None and by == get_current_user_id():
        who = " by you"
    elif by is not None:
        cur.execute(
            "SELECT COALESCE(NULLIF(btrim(name), ''), email) AS who "
            "FROM public.users WHERE user_id = %s",
            (by,),
        )
        user = cur.fetchone()
        who = f" by {user['who']}" if user else ""
    clock = at.strftime("%I:%M %p").lstrip("0")
    return f" (last edited {at:%d/%m/%Y} {clock}{who})"
