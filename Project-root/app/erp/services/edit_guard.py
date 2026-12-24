"""What every save of an existing record keeps, whichever screen it came from.

A field the form did not send keeps what is saved (kept_text).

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
