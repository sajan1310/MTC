"""When an entry made offline was made.

What the phone saves with no connection waits in its outbox and reaches the
server when the phone is back online -- minutes, hours or days later. Stamped
on arrival, it stood on the wrong side of anything entered in between: a count
swallowed the issue made after it, and a return, a lot or a dispatch logged
before a count came off the counted figure a second time. The phone sends when
the entry was made, and that is when it takes effect.

Within bounds: a moment ahead of the server's clock, or older than a week, is
a clock to distrust, and the entry takes effect on arrival.
"""

from __future__ import annotations

from datetime import datetime, timedelta

_MAX_AGE = timedelta(days=7)


def made_at(cur, sent):
    """The moment `sent` names (an ISO time with its zone), or None for "now"
    -- an entry saved online sends none, and see the bounds above."""
    text = str(sent or "").strip()
    if not text:
        return None
    try:
        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        return None
    cur.execute("SELECT NOW() AS now")
    now = cur.fetchone()["now"]
    if moment >= now or moment < now - _MAX_AGE:
        return None
    return moment
