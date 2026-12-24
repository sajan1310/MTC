"""What every save of an existing record keeps, whichever screen it came from.

A field the form did not send keeps what is saved: kept_text for the record's
own, saved_lines_of to find which saved line a line's come from.

The phone's forms show fewer fields than the desktop's, and a missing one used
to be read as blank: changing a PO's remarks on the phone cleared its
description, and a Labor Job bill became a Goods bill, its frames moving from
the Warehouse Pool into Items Stock, because the phone never said which kind
it was. A field that is sent blank is still cleared.

The form has nothing to do for this, so it holds as well for a phone still
running a version from before it, and for an edit queued with no signal.
"""

from __future__ import annotations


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
