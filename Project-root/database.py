import os
import select
import threading
from contextlib import contextmanager
from urllib.parse import urlparse

import psycopg2
import psycopg2.extras
from psycopg2 import pool

import telemetry
from breaker import Breaker

db_pool = None

# Around drawing a connection, not around queries: an idle one is handed out
# without asking the server anything, so what is counted here is failing to
# connect. One second, because a restart of Postgres is over in two.
_CONNECTING = Breaker(
    "database", failures=3, wait=1, on=(psycopg2.OperationalError, OSError)
)


def _warn_if_clock_frames_disagree(app, session_timezone: str) -> None:
    """Pinning the SESSION timezone only fixes half of it.

    The other half is this process: business dates come from date.today() and
    datetime.now(), which read the OS clock's zone. Pinning Postgres to
    Asia/Kolkata while the app runs in UTC -- a container default, and the
    easy way to get there by accident -- swaps a silent disagreement for a
    different silent disagreement.

    So compare the two offsets once, at startup, and say so loudly if they
    differ. This deliberately does not raise: a wrong calendar is a serious
    problem but not a reason to refuse to serve, and an operator who can read
    the log can decide. Any failure to perform the check is itself ignored --
    a diagnostic must never be the thing that takes the application down.
    """
    try:
        from datetime import datetime

        with get_conn() as (_conn, cur):
            cur.execute("SELECT now()")
            db_offset = cur.fetchone()[0].utcoffset()
        app_offset = datetime.now().astimezone().utcoffset()
        if db_offset != app_offset:
            app.logger.error(
                "Clock frames disagree: database session TimeZone=%s is %s from UTC, "
                "but this process's local time is %s. Dates derived in Python "
                "(date.today()) and in SQL (::date) will disagree for entries made "
                "near midnight, which silently changes which day a Warehouse Pool "
                "entry belongs to. Set DB_TIMEZONE to this host's zone, or fix the "
                "host's zone.",
                session_timezone,
                db_offset,
                app_offset,
            )
        else:
            app.logger.info(
                "Clock frames agree: database and application both %s from UTC "
                "(DB_TIMEZONE=%s)",
                app_offset,
                session_timezone,
            )
    except Exception:  # noqa: BLE001 - a diagnostic must not break startup
        app.logger.warning("Could not verify database/application timezone agreement")


def init_app(app):
    """
    Initialize database connection pool with production-grade settings.

    Uses ThreadedConnectionPool for better concurrency handling.
    Pool sizing follows best practices: min = cores, max = 2-3x workers.
    """
    global db_pool

    # What was here before this call? Normally None -- init_app runs once per
    # worker. But db_pool is a MODULE-LEVEL global, shared by everything in
    # the process, so a second create_app() in the same interpreter aims at
    # the same variable the live workers are reading. The nightly backup did
    # exactly that: its GAS sheet mirror booted create_app("testing") from a
    # thread with no app context, and the TESTING branch below then set this
    # global to None -- silently, without raising -- leaving a live worker
    # serving requests with no pool at all. Keeping the previous value lets
    # that branch put back what it found instead of destroying it.
    previous_pool = db_pool

    # Production-optimized pool sizing
    # min_conn: Keep warm connections ready (default: 2 for dev, 4 for prod)
    # max_conn: Handle burst traffic (default: 20)
    # Defaults live in config.py, where they can actually take effect:
    # Config sets 2, ProductionConfig sets 4. The "4 if production" fallback
    # that used to sit here was unreachable -- config.py always defines the
    # key -- so it read as production sizing while delivering development
    # sizing.
    min_conn = int(app.config.get("DB_POOL_MIN", 2))
    max_conn = int(app.config.get("DB_POOL_MAX", 20))

    # Connection timeout in seconds (fail fast on unreachable DB)
    connect_timeout = int(app.config.get("DB_CONNECT_TIMEOUT", 10))

    # Query timeout in milliseconds (prevent runaway queries)
    statement_timeout = int(app.config.get("DB_STATEMENT_TIMEOUT", 60000))  # 60 seconds

    # The calendar this application runs on, declared in ONE place.
    #
    # Business dates here are naive local time -- date.today() for an opening
    # balance, datetime.now() for the moment a recount was taken -- while
    # Postgres renders timestamptz and evaluates `::date` in ITS session
    # timezone, inherited from postgresql.conf. Those were two independent
    # sources of "what day is it" that had to agree and nothing made them.
    # They happened to agree (both Asia/Calcutta); nothing said they would.
    #
    # Where they drift, the damage is quiet and dated. A row written at
    # 02:00 IST has a UTC date of the previous day, so anything comparing a
    # Python-derived date against a SQL `::date` cast disagrees about which
    # day it belongs to -- and in the Warehouse Pool "which day" decides
    # whether a recount absorbs an entry (see warehouse_service._effective_at
    # and migration 047).
    session_timezone = str(app.config.get("DB_TIMEZONE", "Asia/Kolkata"))

    try:
        # Prefer DATABASE_URL if provided; fallback to discrete DB_* settings
        db_kwargs = {
            "host": app.config.get("DB_HOST"),
            "database": app.config.get("DB_NAME"),
            "user": app.config.get("DB_USER"),
            "password": app.config.get("DB_PASS"),
        }
        if app.config.get("DATABASE_URL"):
            parsed = urlparse(
                app.config["DATABASE_URL"]
            )  # e.g., postgres://user:pass@host:port/db
            if parsed.scheme.startswith("postgres"):
                db_kwargs["host"] = parsed.hostname or db_kwargs.get("host")
                db_kwargs["user"] = parsed.username or db_kwargs.get("user")
                db_kwargs["password"] = parsed.password or db_kwargs.get("password")
                # Remove leading '/' from path to get database name
                dbname = (parsed.path or "").lstrip("/")
                if dbname:
                    db_kwargs["database"] = dbname
                if parsed.port:
                    db_kwargs["port"] = parsed.port

        db_pool = pool.ThreadedConnectionPool(
            min_conn,
            max_conn,
            connect_timeout=connect_timeout,
            keepalives=1,  # Enable TCP keepalives
            keepalives_idle=30,  # Start keepalives after 30s idle
            keepalives_interval=10,  # Send keepalive every 10s
            keepalives_count=5,  # Drop connection after 5 failed keepalives
            # jit=off: Postgres compiles a query to machine code when its
            # planner expects it to be expensive, and for the grouped queries
            # behind Purchase Orders and the dashboard the compiling takes
            # several times longer than the query. It pays off on reports that
            # run for many seconds, and nothing here does. Set for this
            # application's sessions only; the server's own setting stays.
            options=(
                f"-c statement_timeout={statement_timeout} "
                f"-c TimeZone={session_timezone} "
                f"-c jit=off"
            ),
            **db_kwargs,
        )
        app.logger.info(
            f"Database pool initialized: {min_conn}-{max_conn} connections "
            f"(timeout: {connect_timeout}s, query timeout: {statement_timeout}ms)"
        )

        # Test initial connection (skip in testing to avoid local DB requirement)
        if not app.config.get("TESTING"):
            with get_conn() as (conn, cur):
                cur.execute("SELECT 1")
                app.logger.info("Database connectivity verified")
            _warn_if_clock_frames_disagree(app, session_timezone)

    except psycopg2.OperationalError as e:
        if app.config.get("TESTING"):
            # In tests, allow app to start without an available DB; tests may mock DB.
            #
            # Restore rather than clear. This is the one failure path that does
            # not re-raise, so it is the only way a process can carry on with a
            # dead global -- and when `previous_pool` is not None the pool being
            # thrown away belongs to a REAL app that is still serving traffic.
            # Say so loudly: a throwaway TESTING app reaching this line inside a
            # production process is a bug in the caller, not a test detail.
            if previous_pool is not None:
                app.logger.error(
                    "A TESTING app failed to connect and would have discarded a "
                    "live connection pool; keeping the existing pool. Something "
                    "called create_app('testing') inside a running process."
                )
            app.logger.warning(
                f"[TESTING] Database not reachable; proceeding without DB pool: {e}"
            )
            db_pool = previous_pool
            return
        app.logger.critical(f"FATAL: Could not connect to database: {e}")
        app.logger.critical("   Please verify DATABASE_URL and database availability")
        db_pool = None
        raise  # Re-raise to prevent app startup with broken DB
    except Exception as e:
        app.logger.critical(f"FATAL: Database initialization error: {e}")
        db_pool = None
        raise


# Per-thread depth of nested get_conn() blocks (PERF-003).
#
# A function that already holds a pooled connection and opens a second one
# halves effective concurrency and, because
# ThreadedConnectionPool.getconn() RAISES rather than waiting when the pool
# is full, turns load into a wall of 500s rather than a queue. It also costs
# real latency: profiling getStockData measured 65ms in psycopg2._connect for
# a 0.6ms query.
#
# Tracked always (it is two integer operations); only *enforced* when
# STRICT_NESTED_CONNECTIONS is on, which conftest.py enables for the test
# suite. Production keeps working -- a nested acquisition there is a
# performance bug, not a reason to fail a user's request.
_nesting = threading.local()

STRICT_NESTED_CONNECTIONS = os.getenv(
    "STRICT_NESTED_CONNECTIONS", ""
).strip().lower() in (
    "1",
    "true",
    "yes",
    "on",
)


class NestedConnectionError(RuntimeError):
    """A second pooled connection was requested while one was already held."""


def connection_depth() -> int:
    """How many get_conn() blocks this thread is currently inside."""
    return getattr(_nesting, "depth", 0)


def commit_count() -> int:
    """How many transactions this thread has committed. Unchanged around a
    piece of work that failed, it says that nothing of it was stored."""
    return getattr(_nesting, "commits", 0)


@contextmanager
def before_commit(func, hook):
    """While this block runs, call `hook(cur, result)` inside the transaction
    of `func` -- a @transactional function -- once it has returned `result`
    and before anything is committed.

    What the hook writes and what `func` wrote are then stored together or not
    at all: a hook that raises undoes `func`'s work as well. It fires for
    `func` alone, not for another transactional function `func` may call. A
    function that is not @transactional has no one transaction to join, so for
    it the hook never fires.
    """
    previous = getattr(_nesting, "before_commit", None)
    _nesting.before_commit = (func, hook)
    try:
        yield
    finally:
        _nesting.before_commit = previous


@contextmanager
def allow_nested_connections():
    """Suspend the nesting guard for a block that genuinely needs two
    connections.

    There is exactly one legitimate reason: proving that something behaves
    correctly when a lock is ALREADY held by someone else, which cannot be
    demonstrated from a single connection (see
    tests/erp/test_ledger_audit.py's advisory-lock skip test, and the
    concurrency suite). Application code should never need this -- if you are
    reaching for it in a service, the answer is to pass the cursor down.
    """
    previous = getattr(_nesting, "depth", 0)
    _nesting.depth = 0
    try:
        yield
    finally:
        _nesting.depth = previous


def _server_hung_up(conn) -> bool:
    """Has the server already dropped this idle pooled connection?

    `conn.closed` only knows what THIS side has done. When Postgres restarts,
    every idle backend is terminated and psycopg2 does not find out until its
    next round trip -- so the connection still looks open, and the request
    that draws it from the pool is the one that fails. On 2026-09-30
    needrestart restarted Postgres under a running app after a library
    update: eight pooled connections, and eight failures before the pool had
    worked through them.

    An idle connection has nothing to read. If its socket is readable the
    server has spoken unprompted, and the one thing it says unprompted is
    goodbye -- the FATAL, and the end-of-stream behind it, are sitting in the
    buffer. So ask the socket. That is one system call, about 2us against
    90us for a SELECT 1, which matters because every get_conn() pays it; it
    is the same test urllib3 applies to its keep-alive pool. Nothing in this
    application LISTENs -- notifications are what would make a live
    connection readable -- and even a false alarm costs a reconnect, not a
    request.
    """
    if conn.closed:
        return True
    try:
        readable, _, _ = select.select([conn], [], [], 0)
    except (OSError, ValueError):
        # Could not ask (a descriptor past select()'s range, say). Hand the
        # connection out as before rather than discard one that may be fine.
        return False
    return bool(readable)


class _DictCursor(psycopg2.extensions.cursor):
    """RealDictCursor's rows, {column: value}, as plain dicts.

    RealDictRow is filled in one column at a time by a __setitem__ written in
    Python: 660,000 calls for a year of bills, and half the time of building
    that list. psycopg2's own tuples, zipped with the column names here, are
    the same rows without them. get_conn() uses this wherever a caller asks
    for a RealDictCursor.
    """

    def _names(self):
        return [column.name for column in self.description]

    def fetchone(self):
        row = super().fetchone()
        return None if row is None else dict(zip(self._names(), row))

    def fetchmany(self, size=None):
        rows = super().fetchmany(self.arraysize if size is None else size)
        names = self._names()
        return [dict(zip(names, row)) for row in rows]

    def fetchall(self):
        rows = super().fetchall()
        names = self._names()
        return [dict(zip(names, row)) for row in rows]

    def __iter__(self):
        return self

    def __next__(self):
        return dict(zip(self._names(), super().__next__()))


def _draw_connection():
    """A live connection from the pool."""
    conn = db_pool.getconn()
    # Verify connection is still alive (handles stale connections). A restart
    # drops every idle connection at once, so the replacement can be just as
    # dead: keep drawing. The pool holds at most minconn idle, and past those
    # it opens a fresh one.
    for _ in range(db_pool.minconn + 1):
        if not _server_hung_up(conn):
            break
        # Try to log warning if Flask app context is available
        try:
            from flask import current_app

            current_app.logger.warning("Stale connection detected, reconnecting...")
        except (ImportError, RuntimeError):
            print("WARNING: Stale connection detected, reconnecting...")
        db_pool.putconn(conn, close=True)
        conn = db_pool.getconn()
    return conn


@contextmanager
def get_conn(cursor_factory=None, autocommit=False):
    """
    Production-grade context manager for database connections.

    Features:
    - Automatic connection pool management
    - Transaction rollback on errors
    - Connection health monitoring
    - Proper resource cleanup

    Usage:
        with get_conn() as (conn, cur):
            cur.execute("SELECT * FROM table")
            results = cur.fetchall()

    Args:
        cursor_factory: psycopg2 cursor factory (e.g., RealDictCursor)
        autocommit: If True, each statement commits immediately
    """
    if not db_pool:
        raise ConnectionError(
            "Database pool is not available. "
            "Ensure init_app() was called and DATABASE_URL is configured."
        )

    depth = getattr(_nesting, "depth", 0)
    if depth and STRICT_NESTED_CONNECTIONS:
        raise NestedConnectionError(
            "get_conn() was called while this thread already holds a pooled "
            "connection (depth=%d). Pass the cursor you already have down to "
            "the helper instead -- see units_service.get_units_map(cur). "
            "Nested acquisition halves effective concurrency, adds a "
            "connection establishment to the request, and raises PoolError "
            "rather than queueing once the pool is full." % depth
        )
    _nesting.depth = depth + 1

    conn = None
    cur = None
    try:
        with _CONNECTING.guard():
            conn = _draw_connection()

        conn.autocommit = autocommit
        if cursor_factory is psycopg2.extras.RealDictCursor:
            cursor_factory = _DictCursor
        cur = conn.cursor(cursor_factory=telemetry.cursor(cursor_factory))

        yield conn, cur

        # Commit transaction if not in autocommit mode
        if not autocommit:
            conn.commit()
        _nesting.commits = commit_count() + 1

    except psycopg2.OperationalError as e:
        # Connection-level error (network, server crash, etc.)
        try:
            from flask import current_app

            current_app.logger.error(f"Database connection error: {e}")
        except (ImportError, RuntimeError):
            print(f"ERROR: Database connection error: {e}")
        # A connection the server dropped is already closed on this side, and
        # rolling it back raises InterfaceError -- replacing the error that
        # says what happened with "connection already closed".
        if conn and not conn.closed and not autocommit:
            conn.rollback()
        # Close bad connection instead of returning to pool
        if conn:
            db_pool.putconn(conn, close=True)
            conn = None
        raise

    except psycopg2.IntegrityError as e:
        # Constraint violation (unique, foreign key, etc.)
        try:
            from flask import current_app

            current_app.logger.warning(f"Database integrity error: {e}")
        except (ImportError, RuntimeError):
            print(f"WARNING: Database integrity error: {e}")
        if conn and not autocommit:
            conn.rollback()
        raise

    except Exception as e:
        # General error (syntax, logic, etc.)
        try:
            from flask import current_app

            current_app.logger.error(f"Database error: {e}")
        except (ImportError, RuntimeError):
            print(f"ERROR: Database error: {e}")
        if conn and not autocommit:
            conn.rollback()
        raise

    finally:
        _nesting.depth = getattr(_nesting, "depth", 1) - 1
        # Always clean up resources
        if cur:
            cur.close()
        if conn:
            # Return connection to pool (or was closed above)
            db_pool.putconn(conn)


def close_db_pool():
    """Close all database connections. Call on application shutdown."""
    if db_pool:
        db_pool.closeall()


def transactional(func):
    """
    Decorator for automatic transaction management.

    Wraps a function to automatically:
    - Start a database transaction
    - Commit on success
    - Rollback on any exception
    - Properly clean up resources

    The decorated function must accept 'conn' and 'cur' as first two arguments
    (or as keyword arguments).

    Usage:
        @transactional
        def update_process(conn, cur, process_id, **kwargs):
            cur.execute("UPDATE processes SET ...")
            # Transaction auto-commits on success
            return result

    Example:
        @transactional
        def create_process_with_subprocesses(conn, cur, name, subprocess_ids):
            cur.execute("INSERT INTO processes ...")
            process_id = cur.fetchone()['id']
            for sp_id in subprocess_ids:
                cur.execute("INSERT INTO process_subprocesses ...")
            # All-or-nothing: commits if all succeed, rolls back on any error
            return process_id
    """
    from functools import wraps

    @wraps(func)
    def wrapper(*args, **kwargs):
        with get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (conn, cur):
            try:
                # Call the wrapped function with conn and cur
                result = func(conn, cur, *args, **kwargs)
                bound = getattr(_nesting, "before_commit", None)
                if bound is not None and bound[0] is wrapper:
                    bound[1](cur, result)
                # Transaction is committed by get_conn context manager
                return result
            except Exception as e:
                # get_conn context manager handles rollback
                try:
                    from flask import current_app

                    current_app.logger.error(
                        f"Transaction failed in {func.__name__}: {e}", exc_info=True
                    )
                except (ImportError, RuntimeError):
                    print(f"ERROR: Transaction failed in {func.__name__}: {e}")
                raise

    return wrapper
