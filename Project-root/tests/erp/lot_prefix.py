"""A Lot Prefix no other process of the run has.

A prefix is at most six letters and digits, and every process on file needs
its own. Each test used to draw six hex digits: 16.7 million of them, some
1,500 processes in one database, so about one run in fifteen drew a pair and
failed in a test that had nothing to do with it.
"""

from __future__ import annotations

import itertools
import random
import string

_DIGITS = string.digits + string.ascii_uppercase
_ALL = len(_DIGITS) ** 6

# In turn, so none repeats, from anywhere, so that a database kept from an
# earlier run is not in the way.
_numbers = itertools.count(random.randrange(_ALL))


def lot_prefix() -> str:
    number = next(_numbers) % _ALL
    prefix = ""
    for _ in range(6):
        number, digit = divmod(number, len(_DIGITS))
        prefix = _DIGITS[digit] + prefix
    return prefix
