"""Circuit breakers: stop waiting for something that is not answering.

A call to another system has a timeout, and the timeout is what an outage
costs: 10 s per request for a database host that has gone silent, 13 s per
sign-in for Google. A worker has a handful of threads. A few requests in, all
of them are waiting for the thing that is down, and the pages that do not need
it are down as well.

A breaker counts failures in a row. After `failures` of them it opens, and
calls fail at once instead of waiting. After `wait` seconds one call is let
through to see; if it succeeds everything is back to normal, if not the wait
starts again.

One per worker process, not shared: each finds out for itself within a few
calls, and sharing would make every call depend on one more system.

What has one: the database (database.py), Google sign-in and password-reset
mail (auth/routes.py), and the store for half-made PDF batches
(pdf_render_service.py). What does not, on purpose: rate limiting, because
Flask-Limiter already falls back to memory and retries Redis by itself; and the
nightly backup's upload and mail, one call a night with nobody waiting.
"""

from __future__ import annotations

import threading
import time
from contextlib import contextmanager


class Open(ConnectionError):
    """Not tried: the last few calls failed, and it is too soon to try again."""


class Breaker:
    def __init__(self, name: str, *, failures: int, wait: float, on, ignore=()):
        """`on`: the exceptions that mean it is not answering. `ignore`: those
        among them that are an answer after all."""
        self.name = name
        self.failures = failures
        self.wait = wait
        self.on = on
        self.ignore = ignore
        self._lock = threading.Lock()
        self.reset()
        ALL[name] = self

    def reset(self) -> None:
        with self._lock:
            self._failed = 0
            self._opened_at: float | None = None
            self._trying = False

    @property
    def state(self) -> str:
        """closed (normal), open, or half-open (one call is finding out)."""
        if self._opened_at is None:
            return "closed"
        return "half-open" if self._trying else "open"

    def _enter(self) -> bool:
        """Whether this call is the one that finds out. Raises Open."""
        with self._lock:
            if self._opened_at is None:
                return False
            left = self._opened_at + self.wait - time.monotonic()
            if self._trying or left > 0:
                raise Open(f"{self.name} is not answering; not tried again yet")
            self._trying = True
            return True

    def _leave(self, trial: bool, failed: bool) -> None:
        with self._lock:
            if trial:
                self._trying = False
            if not failed:
                self._failed = 0
                self._opened_at = None
                return
            self._failed += 1
            # A slow failure of a call made before it opened changes nothing.
            if trial or (self._opened_at is None and self._failed >= self.failures):
                self._opened_at = time.monotonic()

    @contextmanager
    def guard(self):
        trial = self._enter()
        failed = True  # also when the thread itself is stopped
        try:
            yield
            failed = False
        except self.ignore:
            failed = False
            raise
        except self.on:
            raise
        except Exception:
            # Something else went wrong with the call: the other side answered.
            failed = False
            raise
        finally:
            self._leave(trial, failed)


ALL: dict[str, Breaker] = {}


def states() -> dict[str, str]:
    return {name: breaker.state for name, breaker in sorted(ALL.items())}
