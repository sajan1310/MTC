"""
Flask Application Factory and shared extensions.

This module provides the :func:`create_app` application factory and
initializes shared extension objects without reassigning module-level
instances. Changes below fix a number of security and lifecycle issues:

- Use a single module-level `limiter` instance and configure it via
  `app.config` before calling `limiter.init_app(app)` (prevents accidental
  multiple instances).
- Apply `csrf.exempt()` to blueprints before registration where appropriate
  to avoid nested blueprint timing issues.
- Add database teardown to close DB connections on app context teardown.
- Make ProxyFix configuration driven by environment and conservative by
  default to avoid trusting proxy headers unless explicitly configured.
- Move all Flask imports to module level to avoid repeated imports in
  hot paths and potential performance issues.
- Improve logging configuration error handling in production (propagate
  fatal errors except ImportError).
- Record alias registration failures via `app.logger.debug()` instead of
  silently swallowing them.
- Add module-level deprecation warning cache to avoid unbounded growth.
"""

from __future__ import annotations

import logging
import os
import shutil
from datetime import timedelta
from logging.handlers import RotatingFileHandler

from flask import (
    Flask,
    abort,
    current_app,
    jsonify,
    redirect,
    render_template,
    request,
    session,
    url_for,
    g,
)
from flask.sessions import SecureCookieSessionInterface
from flask_cors import CORS
from flask_limiter import Limiter
from flask_limiter.util import get_remote_address
from flask_login import LoginManager
from flask_mail import Mail
from flask_talisman import Talisman
from flask_wtf import CSRFProtect
from flask_wtf.csrf import CSRFError
from werkzeug.exceptions import HTTPException
from werkzeug.middleware.proxy_fix import ProxyFix

import telemetry

# Shared extension instances (do not reassign these later)
csrf = CSRFProtect()
login_manager = LoginManager()
mail = Mail()


def user_or_address_key() -> str:
    """Whose allowance a request uses: the signed-in user's, else the address's.

    Not the address alone. Behind Tailscale every user arrives as 127.0.0.1,
    and a factory LAN can present one address too, so a per-address limit
    makes everybody share one allowance: one busy screen stops the shop floor.

    Routes that are about a caller who has not signed in yet (login, signup,
    password reset) name get_remote_address themselves.
    """
    from flask_login import current_user

    try:
        if current_user and current_user.is_authenticated:
            return f"user:{current_user.id}"
    except HTTPException:
        # load_user() answers 503 when the database is gone. That answer is
        # for the route to give, not for a question about allowances: forget
        # that it was given here, or load_user() takes the route's own look at
        # current_user for the error page's and says "signed out" instead.
        g.pop("_pool_unavailable", None)
    except Exception:  # noqa: BLE001 -- outside a login context
        pass
    return f"ip:{get_remote_address()}"


# Module-level limiter instance; configure storage and defaults via app.config
# and call limiter.init_app(app) exactly once in create_app.
limiter = Limiter(key_func=user_or_address_key)


class _SessionInterface(SecureCookieSessionInterface):
    """Flask's own cookie session, except on a response marked as the same
    for every signed-in user (`g.same_for_everyone`: the photo routes).

    Saving the session there adds "Vary: Cookie" and, for a remembered login
    (a permanent session, refreshed on every request), re-signs the cookie.
    The cookie changes with every click, so a browser could not reuse a
    photo it had been told to keep for a year: 657 of the 890 photo fetches
    between 17 and 23/11/2026 were the browser checking back ("304 Not
    Modified"), each a round trip of up to 2.7 s. A photo request changes
    nothing in the session, and its answer is kept only in that user's own
    browser (Cache-Control: private), so it is left out of both."""

    def save_session(self, app, session, response):
        if g.get("same_for_everyone"):
            return
        super().save_session(app, session, response)


# Module-level cache for deprecation warnings to avoid unbounded growth
# (warn once per unique path).
_DEPRECATION_WARNED: set[str] = set()

# SECRET_KEY values that must never reach a non-testing deployment, compared
# case-insensitively after stripping. "dev-insecure-key" is the exact string
# config.py's base class used to fall back to; it stays listed so that
# selecting DevelopmentConfig in a production environment is still rejected
# rather than silently accepted.
WEAK_SECRET_KEYS = frozenset(
    {
        "dev-insecure-key",
        "dev",
        "development",
        "changeme",
        "change-me",
        "secret",
        "secret-key",
        "supersecret",
        "password",
        "test",
        "testing",
        "test-secret-key-for-ci",
        "your-secret-key",
        "please-change-this",
    }
)

# 32 characters is the floor for a value that signs session cookies and
# password-reset tokens. `secrets.token_urlsafe(48)` produces 64.
MIN_SECRET_KEY_LENGTH = 32


class _SafeRotatingFileHandler(RotatingFileHandler):
    """RotatingFileHandler that tolerates Windows rename-lock failures.

    On Windows, os.rename() (used by doRollover) raises PermissionError if
    another process -- OneDrive/Dropbox syncing the log, a lingering dev
    server from a previous run, another gunicorn/waitress worker -- has the
    file open. Left uncaught, that turns into an unlogged, unrecoverable
    error on every subsequent emit() once the file is past maxBytes,
    flooding stderr with a traceback per log line.

    Simply skipping the failed rotation avoids that flood but silently
    surrenders the size cap: nothing else ever shrinks this file, so
    maxBytes/backupCount stop meaning anything and the log grows without
    bound. That is not hypothetical -- this project lives inside a OneDrive
    folder, which holds the log open to sync it, so the rename fails on
    essentially every attempt. Observed in practice at 1.06 GB against a
    configured 10 MB cap.

    So a failed rename now falls back to copy-then-truncate: stream the
    current contents into the .1 backup, then truncate the original IN
    PLACE. Truncating never renames, never re-creates and never moves the
    inode, so it succeeds against exactly the shared-read lock that defeats
    os.rename, and any other process holding the file open (including our
    own reopened stream) keeps writing to it afterwards. The cap is
    enforced and the content is preserved.

    Both paths are still wrapped: if even the fallback fails, skipping this
    rollover and retrying on the next record remains better than raising
    per log line.
    """

    def doRollover(self) -> None:
        try:
            super().doRollover()
            return
        except OSError:
            pass

        try:
            # super() closes the stream before its first rename, but it can
            # also fail before reaching that point -- close defensively so
            # the copy below reads a fully flushed file either way.
            if self.stream:
                self.stream.close()
                self.stream = None

            if self.backupCount > 0:
                dfn = self.rotation_filename(self.baseFilename + ".1")
                with open(self.baseFilename, "rb") as src, open(dfn, "wb") as dst:
                    shutil.copyfileobj(src, dst)

            with open(self.baseFilename, "r+b") as f:
                f.truncate(0)
        except OSError:
            pass
        finally:
            # FileHandler.emit reopens a None stream on its own, but doing it
            # here keeps the handler in the same state a successful rollover
            # would have left it in.
            if not self.delay and self.stream is None:
                try:
                    self.stream = self._open()
                except OSError:
                    pass


def validate_password(password: str) -> tuple[bool, str]:
    """Validate password strength.

    Maintains the previous behavior but keeps imports at module scope.
    """
    import re

    if len(password or "") < 8:
        return False, "Password must be at least 8 characters long"
    if not re.search(r"[A-Z]", password or ""):
        return False, "Password must contain at least one uppercase letter"
    if not re.search(r"[a-z]", password or ""):
        return False, "Password must contain at least one lowercase letter"
    if not re.search(r"[0-9]", password or ""):
        return False, "Password must contain at least one number"
    if not re.search(r"[!@#$%^&*()_\-+=\[\]{};:'\",.<>?/\\|`~]", password or ""):
        return False, "Password must contain at least one special character"
    return True, "Password is strong"


def _load_config(app: Flask, config_name: str) -> None:
    """Load configuration from config.py and environment.

    Raises RuntimeError on missing required settings in non-testing modes.
    In testing mode, PHASE 1C also validates that test DB != production DB.
    """
    from config import config as CONFIG_MAP  # type: ignore

    cfg_cls = CONFIG_MAP.get(config_name) or CONFIG_MAP.get("production")
    if cfg_cls is None:
        raise RuntimeError(f"Unknown config name: {config_name}")

    # PHASE 1C: For TestingConfig, instantiate to trigger __init__ validation
    # that prevents test DB from being set to production DB name
    if config_name == "testing":
        cfg_instance = cfg_cls()  # Instantiate to trigger __init__ checks
        app.config.from_object(cfg_instance)
    else:
        app.config.from_object(cfg_cls)

    # Allow overriding a small set of critical keys from environment.
    # DATABASE_URL is deliberately excluded under "testing": TestingConfig
    # above sets DATABASE_URL=None specifically so its own DB_HOST/DB_NAME/
    # DB_USER/DB_PASS (test DB) win in database.py's connection logic --
    # reapplying os.environ["DATABASE_URL"] here would silently clobber
    # that back to whatever DATABASE_URL resolves to in the environment
    # (typically the real database via .env), which is exactly how a full
    # test run ended up writing ~180 test-fixture rows into production.
    override_keys = {
        "SECRET_KEY",
        "DATABASE_URL",
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        "RATELIMIT_STORAGE_URL",
        "BASE_URL",
        "SERVER_NAME",
    }
    if config_name == "testing":
        override_keys.discard("DATABASE_URL")
        # Counters in a developer's Redis outlive the run that made them, so
        # a second run inside the hour would meet the first one's 429s.
        override_keys.discard("RATELIMIT_STORAGE_URL")
    app.config.update({k: v for k, v in os.environ.items() if k in override_keys})

    app.config.setdefault("RATELIMIT_STORAGE_URL", "redis://localhost:6379/0")
    app.config.setdefault("RATELIMIT_STRATEGY", "fixed-window")
    app.config.setdefault("PERMANENT_SESSION_LIFETIME", 86400)
    app.session_interface = _SessionInterface()

    # Fail-fast validation in production
    missing: list[str] = []
    required = ["SECRET_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]
    if not (
        app.config.get("DATABASE_URL")
        or (
            app.config.get("DB_HOST")
            and app.config.get("DB_NAME")
            and app.config.get("DB_USER")
            # DB_PASS joined this list when its "abcd" fallback was removed from
            # config.py. Without it here, a deployment missing the password
            # passes validation and then hands psycopg2 password=None, which
            # either fails deep inside the first request or -- against a
            # trust-auth server -- succeeds and hides the misconfiguration.
            and app.config.get("DB_PASS")
        )
    ):
        missing.append("DATABASE_URL or DB_HOST/DB_NAME/DB_USER/DB_PASS")
    for key in required:
        if not app.config.get(key):
            missing.append(key)

    # Presence is not sufficient for SECRET_KEY.
    #
    # The original guard tested truthiness only, and config.py supplied a
    # non-empty default -- so the check was structurally unreachable for the
    # one key whose compromise forges sessions and password-reset tokens. The
    # default is gone, but a guard that only asks "is it set?" would be
    # defeated again by the next well-meaning default, and does nothing about
    # an operator who sets SECRET_KEY=changeme. Reject known-weak values and
    # anything too short to resist offline attack.
    if not app.config.get("TESTING"):
        secret = str(app.config.get("SECRET_KEY") or "")
        if secret and secret.strip().lower() in WEAK_SECRET_KEYS:
            missing.append("SECRET_KEY (set to a known-weak default value)")
        elif secret and len(secret) < MIN_SECRET_KEY_LENGTH:
            missing.append(
                f"SECRET_KEY (only {len(secret)} chars; needs at least "
                f"{MIN_SECRET_KEY_LENGTH})"
            )

    if app.config.get("TESTING"):
        missing = []

    if missing:
        # Never interpolate the offending value itself -- this message reaches
        # stderr, the journal and any log shipper.
        raise RuntimeError(
            "Refusing to start: invalid or missing configuration -- "
            + ", ".join(missing)
            + ". Set these in the environment (see deploy/mtc.env.example). "
            'Generate a secret with: python -c "import secrets; '
            'print(secrets.token_urlsafe(48))"'
        )


def _init_logging(app: Flask) -> None:
    """Initialize logging handlers; allow ImportError to be handled but do not
    silently swallow configuration errors in production.

    Previously this function swallowed any exception which could hide
    misconfigurations. We now only catch ImportError for optional logging
    modules and re-raise other exceptions in production so outages are
    visible.
    """
    level = logging.DEBUG if app.debug else logging.INFO
    app.logger.setLevel(level)

    formatter = logging.Formatter(
        "%(asctime)s %(levelname)s: %(message)s [in %(pathname)s:%(lineno)d]"
    )

    import sys

    sh = logging.StreamHandler(stream=sys.stdout)
    sh.setFormatter(formatter)
    sh.setLevel(level)

    root_logger = logging.getLogger()
    # On the root logger alone: the app's and werkzeug's own events reach it
    # from theirs, so a handler on each put every line on the console twice.
    if not any(isinstance(h, logging.StreamHandler) for h in root_logger.handlers):
        root_logger.addHandler(sh)

    os.makedirs("logs", exist_ok=True)

    # Compared as a resolved path, not with .endswith("logs/app.log"):
    # logging absolutises baseFilename, so on Windows it reads
    # ...\\Project-root\\logs\\app.log -- backslashes, which that suffix can
    # never match. The guard was therefore always False and every
    # create_app() added ANOTHER handler to the (process-global) root
    # logger. One app per process hides it; a pytest session building ~150
    # apps in one process writes every log line ~150 times, which is what
    # turned this file into a multi-gigabyte one. normcase covers Windows
    # being case-insensitive about paths.
    log_path = os.path.normcase(os.path.abspath(os.path.join("logs", "app.log")))

    def _writes_to_log_file(handler) -> bool:
        base = getattr(handler, "baseFilename", None)
        # Any file handler, not only a RotatingFileHandler: production's
        # (logging_config) rotates by date and is not one, so this added a
        # second handler and app.log had every event twice, as JSON and as text.
        return (
            isinstance(handler, logging.FileHandler)
            and base is not None
            and os.path.normcase(os.path.abspath(base)) == log_path
        )

    file_on_app = any(_writes_to_log_file(h) for h in app.logger.handlers)
    file_on_root = any(_writes_to_log_file(h) for h in root_logger.handlers)

    if not (file_on_app or file_on_root):
        fh = _SafeRotatingFileHandler(log_path, maxBytes=10_000_000, backupCount=10)
        fh.setFormatter(formatter)
        fh.setLevel(logging.INFO)
        root_logger.addHandler(fh)


def _client_wants_json() -> bool:
    """True when the caller is a script rather than a browser navigation.

    Used by the unauthorized, CSRF and 503 handlers, which have to agree: an
    /api/ caller gets the {success, data, message} envelope every other RPC
    failure uses, and a page navigation gets HTML.

    A JSON request body counts too. The PDF endpoints (/erp/render-pdf and
    /erp/render-pdf-batch) live outside /api/ and fetch() asks for */*, so an
    expired session answered them with the login redirect. fetch follows it,
    and the login page -- or the ERP shell, for a remembered user -- arrived
    as a 200 that Download saved as "PO_1204_Mahadev.pdf" and Share sent on.
    No browser navigation carries a JSON body, so this cannot catch one.
    """
    return (
        request.path.startswith("/api/")
        or request.accept_mimetypes.best == "application/json"
        or request.is_json
    )


def _http_error(e: HTTPException):
    """Every refusal without a handler of its own: 400, 405, 413, 415 and the
    rest. It keeps its code.

    In production they all fell through to logging_config.log_errors, whose
    handler for Exception answers 500 -- so a photo over the size limit read
    "Internal server error", and each one was logged as a crash with a
    traceback, among which a real crash was hard to find.

    The exception's own response is kept, for what it carries besides the
    body: a 405 says which methods are allowed.
    """
    response = e.get_response()
    if e.code is not None and _client_wants_json():
        response.data = current_app.json.dumps(
            {
                "success": False,
                "data": None,
                "message": e.description,
                "error": e.description,
            }
        )
        response.content_type = "application/json"
    return response


def _register_error_handlers(app: Flask) -> None:
    app.register_error_handler(HTTPException, _http_error)

    @app.errorhandler(404)
    def not_found(_e):
        return render_template("404.html"), 404

    @app.errorhandler(500)
    def server_error(_e):
        return render_template("500.html"), 500

    @app.errorhandler(429)
    def ratelimit_handler(e):
        # A script cannot show the page: the login form said "Request failed
        # (code 429)", and an RPC dropped the sentence its limit came with.
        if _client_wants_json():
            message = getattr(getattr(e, "limit", None), "error_message", None) or (
                "Too many tries in a short time. Wait a few minutes and try again."
            )
            return jsonify(
                {"success": False, "data": None, "message": message, "error": message}
            ), 429
        return render_template("429.html"), 429

    @app.errorhandler(503)
    def service_unavailable(_e):
        # Raised by load_user() when the connection pool is gone. The wording
        # is deliberate: the behaviour this replaces sent users to the login
        # page, so the first thing they did was sign in again -- which cannot
        # help, and buries the real fault under a fake session problem.
        # Status code outside the parentheses, matching handle_csrf_error
        # below. It was explicit either way, but SonarCloud's S6863 ("specify
        # an explicit HTTP status code for this error handler") does not see
        # through a parenthesised tuple, and an error handler that returns a
        # bare body really does answer 200 -- so the rule is worth keeping
        # green rather than suppressing.
        if _client_wants_json():
            return jsonify(
                {
                    "success": False,
                    "data": None,
                    "message": (
                        "The database is unavailable. You have not been "
                        "signed out -- please try again in a moment."
                    ),
                }
            ), 503
        return render_template("500.html"), 503

    # flask-wtf raises this for several unrelated conditions and gives them
    # all 400. One of them is not a CSRF failure at all.
    #
    # "The CSRF session token is missing" means the request carried NO SESSION
    # -- it lapsed, or the cookie was cleared. There is nothing to forge
    # against and nothing the user did wrong: they are signed out. Everything
    # else (tokens that do not match, an expired token, a missing submitted
    # token) is a genuine CSRF rejection and keeps its 400.
    _CSRF_NO_SESSION = "session token is missing"

    @app.errorhandler(CSRFError)
    def handle_csrf_error(e):
        # Reported from the factory floor: a phone left on /erp/mobile past
        # the 24h PERMANENT_SESSION_LIFETIME showed "CSRF Token missing" and
        # loaded nothing at all. The service worker kept serving the cached
        # shell, so the app never navigated anywhere that would have revealed
        # the session was gone, and api.js only recognises 401 as "signed
        # out" -- a 400 fell through to the generic HTTP branch, which says
        # the call failed but not that signing in would fix it. The screen
        # was a dead end with no action on it.
        signed_out = _CSRF_NO_SESSION in (e.description or "").lower()

        if signed_out:
            # Deliberately identical to _unauthorized() above, message and
            # all. The two describe the same state, api.js already knows how
            # to recover from it, and the mobile outbox already treats it as
            # failed-but-retryable once the user signs back in.
            if _client_wants_json():
                return jsonify(
                    {
                        "success": False,
                        "data": None,
                        "message": "Your session has expired. Please sign in again.",
                    }
                ), 401
            return redirect(url_for("auth.login", next=request.full_path))

        if _client_wants_json():
            return jsonify(
                {
                    "success": False,
                    "data": None,
                    "message": f"CSRF error: {e.description}",
                    "error": e.description,
                }
            ), 400
        return render_template("500.html"), 400


# RPC methods that get a much lower rate-limit ceiling than ordinary calls
# (SEC-005), because their cost scales with how much data EXISTS rather than
# with what the user asked for.
#
# This is a rate-limit tier, NOT a list of unoptimised methods -- do not read
# it as one. It used to say each entry "pulls entire tables into Python",
# which was true when written and is now wrong in at least three places:
# getStockData aggregates in SQL (one UNION ALL + GROUP BY across the four
# movement tables -- stock_service._MOVEMENT_SQL) and takes an optional page
# that restricts even that to one page's keys, and both dashboard methods
# aggregate in SQL as well. The stale wording sent a reader off to "fix"
# work that had already been done, twice. Read the function before believing
# any comment about its cost, this one included.
#
# The tier still earns its place: these remain the calls whose cost grows
# with the table, so a loop over one is still the cheapest way to saturate
# every worker.
EXPENSIVE_RPC_METHODS = frozenset(
    {
        "getStockData",
        "getDashboardData",
        "getMobileDashboard",
        "getStockAdjustmentHistory",
        "getItemLedgerData",
        "getProductionData",
        "getProductionList",
        "getReadyToDispatchData",
        "getContractorLedgerData",
        "getBOMProductionData",
        "getItemIdentityDriftReport",
        "getBomProcessComponentsDrift",
    }
)


def _rpc_rate_limit() -> str:
    """The limit for THIS call, chosen from the method being invoked.

    flask-limiter accepts a callable, which is what lets one route carry two
    tiers: /api/erp/rpc/<method> is a single endpoint serving all ~166
    methods, so a static decorator could only ever express one ceiling --
    either too tight for a page load that fires dozens of cheap calls, or too
    loose to bound a loop over the expensive ones.
    """
    method = ""
    if request.view_args:
        method = str(request.view_args.get("method") or "")
    if method in EXPENSIVE_RPC_METHODS:
        return current_app.config.get("RATELIMIT_RPC_EXPENSIVE", "120 per minute")
    return current_app.config.get("RATELIMIT_RPC_DEFAULT", "600 per minute")


def _verify_schema_is_current(app: Flask) -> None:
    """Refuse to start when the database schema is older than this code.

    Added after a real incident: three migrations were written and applied to
    the test database, but not to the developer's own. The application started
    perfectly happily, served every read, and then failed with HTTP 500 and
    `column "status" of relation "rpc_mutations" does not exist` on the first
    MUTATION anybody attempted -- which presented as "cannot save production",
    because that is what the user happened to try first. Nothing at boot said
    the schema was behind.

    The deployment paths already run the migrator before starting gunicorn
    (deploy/mtc.service's ExecStartPre, docker-entrypoint.sh). Nothing does so
    for `flask run` / `python run.py` / `python app.py`, which is exactly where
    the gap bit. This closes it for every entry point.

    Fails fast rather than warning, for the same reason SECRET_KEY does: code
    running against a schema it does not match is a broken deployment, and the
    alternative is discovering it one 500 at a time. Set
    SKIP_MIGRATION_CHECK=1 to override deliberately.
    """
    if app.config.get("TESTING"):
        # tests/conftest.py builds its own schema and applies migrations
        # itself, and constructs ~150 apps per session.
        return
    if os.getenv("SKIP_MIGRATION_CHECK", "").strip().lower() in (
        "1",
        "true",
        "yes",
        "on",
    ):
        app.logger.warning("[SCHEMA] Migration check skipped by SKIP_MIGRATION_CHECK.")
        return

    import pathlib

    migrations_dir = (
        pathlib.Path(__file__).resolve().parent.parent / "migrations" / "erp"
    )
    if not migrations_dir.is_dir():
        return

    on_disk = {p.stem for p in migrations_dir.glob("*.sql")}
    if not on_disk:
        return

    import database as _db

    # Read the state first; decide afterwards. The verdict is deliberately
    # raised OUTSIDE the try, because distinguishing "the schema is behind"
    # from "the check itself could not run" by exception TYPE does not work --
    # an earlier version re-raised RuntimeError to let its own signal through
    # and thereby also re-raised a connection failure, so an infrastructure
    # blip stopped a perfectly well-migrated app from booting. Its own test
    # caught that.
    applied = None
    try:
        with _db.get_conn() as (_conn, cur):
            cur.execute(
                "SELECT to_regclass('erp.migrations_applied') IS NOT NULL AS present"
            )
            if cur.fetchone()[0]:
                cur.execute("SELECT migration_name FROM erp.migrations_applied")
                applied = {row[0] for row in cur.fetchall()}
            else:
                applied = False  # table absent: never migrated at all
    except Exception as exc:  # noqa: BLE001
        # A check must not be the thing that stops a healthy app booting.
        app.logger.error("[SCHEMA] Could not verify migration state: %s", exc)
        return

    if applied is False:
        raise RuntimeError(
            "Refusing to start: erp.migrations_applied does not exist, so this "
            "database has never been migrated. Run: "
            "python migrations/erp/runner.py"
        )

    pending = sorted(on_disk - applied)
    if pending:
        raise RuntimeError(
            "Refusing to start: %d database migration(s) have not been applied, so "
            "this code is newer than the schema it is running against -- mutations "
            "will fail at runtime with column-not-found errors. Pending: %s. "
            "Run: python migrations/erp/runner.py" % (len(pending), ", ".join(pending))
        )


def _register_process_cleanup(app: Flask) -> None:
    """Release process-scoped pools when the process exits (PERF-001).

    Connection pools live for the life of the worker process, so this is
    registered with atexit exactly once, not per request. gunicorn's sync
    worker exits normally on SIGTERM, so atexit runs; `--max-requests`
    recycling goes through the same path.

    Idempotent: create_app() is called ~150 times in one pytest session, and
    registering 150 atexit handlers that each close the same pool would turn
    interpreter shutdown into a pile of errors on already-closed objects.
    """
    if app.config.get("TESTING"):
        # A test session builds many apps in one process and tears none of
        # them down; closing the shared pool when the first one is collected
        # would break every later test.
        return

    if getattr(_register_process_cleanup, "_registered", False):
        return
    _register_process_cleanup._registered = True  # type: ignore[attr-defined]

    import atexit

    logger = app.logger

    def _shutdown() -> None:
        try:
            import database

            database.close_db_pool()
            logger.info("Database connection pool closed at process exit.")
        except Exception:  # noqa: BLE001 -- shutdown must never raise
            pass

        try:
            pool = app.extensions.get("ratelimit_redis_pool")
            if pool is not None and hasattr(pool, "disconnect"):
                pool.disconnect()
                logger.info(
                    "[RATE LIMIT] Redis connection pool closed at process exit."
                )
        except Exception:  # noqa: BLE001
            pass

    atexit.register(_shutdown)


def _parse_proxy_fix() -> dict[str, int]:
    """Parse PROXY_FIX env var into kwargs for ProxyFix.

    Expected format: "x_for=1,x_proto=1". Values default to 0 for safety.
    """
    raw = os.getenv("PROXY_FIX", "")
    result: dict[str, int] = {"x_for": 0, "x_proto": 0, "x_host": 0, "x_port": 0}
    if not raw:
        # Conservative default: do not trust proxy headers unless explicitly configured
        return result
    for part in raw.split(","):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        k = k.strip()
        try:
            iv = int(v)
        except Exception:
            continue
        if k in result:
            result[k] = max(0, min(255, iv))
    return result


def create_app(config_name: str | None = None) -> Flask:
    """Application Factory.

    Builds and configures the Flask app. The function ensures shared
    extensions are initialized exactly once and critical lifecycle hooks are
    registered.
    """
    config_name = config_name or os.getenv("FLASK_ENV", "production")
    app = Flask(__name__, static_folder="../static", template_folder="../templates")

    # Configure ProxyFix conservatively based on environment variable
    proxy_kwargs = _parse_proxy_fix()
    if any(v for v in proxy_kwargs.values()):
        app.wsgi_app = ProxyFix(app.wsgi_app, **proxy_kwargs)

    # Load configuration and validate
    _load_config(app, config_name)

    # Ahead of every other before_request: the CSRF check below and the rate
    # limiter answer some requests by themselves, and a request they turn away
    # needs its own id and start time as well. Registered after them, it was
    # logged with those of the thread's previous request: a phone whose
    # sign-in had lapsed was refused in 2 ms and logged as 120 s, which sent
    # "the app is slow" by e-mail (2026-12-28).
    if not app.config.get("DISABLE_REQUEST_ID_MIDDLEWARE"):
        try:
            from app.middleware import setup_request_id_middleware

            setup_request_id_middleware(app)
        except Exception:
            app.logger.exception("Failed to initialize request id middleware")

    from .middleware.error_handling import request_id_middleware

    app.before_request(request_id_middleware)

    # Initialize extensions (use module-level instances; don't reassign)
    csrf.init_app(app)
    login_manager.init_app(app)
    login_manager.login_view = "auth.login"

    @login_manager.unauthorized_handler
    def _unauthorized():
        """An expired session must fail as JSON on the API, HTML on a page.

        Flask-Login's default is a 302 to the login view. `fetch()` follows
        redirects transparently, so an RPC issued by a tab whose session has
        since expired came back as the login PAGE with status 200 -- and
        api.js, seeing an ok response, called res.json() on `<!DOCTYPE html>`
        and threw `SyntaxError: Unexpected token '<'`. Every caller then
        reported that parse error instead of "you are signed out" (the one
        seen in the wild was App.Logo.load, but it was every RPC in the tab).

        API callers get the same {success:false} envelope as any other
        failure, at 401 so api.js can tell this apart from a domain error.
        Browser navigations keep the redirect-to-login they had.
        """
        if _client_wants_json():
            return (
                jsonify(
                    {
                        "success": False,
                        "data": None,
                        "message": "Your session has expired. Please sign in again.",
                    }
                ),
                401,
            )
        # Relative, not request.url: auth.login ignores `next` today, so
        # this is only ever echoed back -- keep it same-origin so it stays
        # harmless if a future login view starts honouring it.
        return redirect(url_for("auth.login", next=request.full_path))

    mail.init_app(app)

    # Configure rate limiter via app.config before init_app
    # Keep defaults in a config key so we don't reassign limiter objects
    app.config.setdefault(
        "RATELIMIT_STRATEGY", app.config.get("RATELIMIT_STRATEGY", "fixed-window")
    )
    # Set default limits via config so limiter picks them up on init.
    # Use a comma-separated string by default because some config loaders
    # may coerce lists to strings; we also normalise any list/tuple values
    # into the internal structure expected by flask-limiter after init.
    app.config.setdefault("RATELIMIT_DEFAULT", "300 per minute")

    # Attempt to validate Redis connectivity if a non-memory store is configured
    # PHASE 1B: Harden rate limiter - in production, fail-fast if Redis is misconfigured
    storage = str(app.config.get("RATELIMIT_STORAGE_URL", "")).strip()
    is_production = config_name == "production" or app.config.get("ENV") == "production"

    if app.config.get("MULTIPLE_SERVERS") and not storage.startswith("redis"):
        raise RuntimeError(
            "MULTIPLE_SERVERS needs a Redis that all of them can reach: "
            "set RATELIMIT_STORAGE_URL=redis://... (docs/SCALING.md)"
        )

    if storage and not storage.startswith("memory://"):
        try:
            from redis import Redis, ConnectionPool  # type: ignore

            pool = ConnectionPool.from_url(
                storage,
                max_connections=50,
                decode_responses=True,
                socket_connect_timeout=1,
                socket_timeout=1,
            )
            client = Redis(connection_pool=pool)
            client.ping()
            # Store pool on app so we can close it in teardown
            app.extensions["ratelimit_redis_pool"] = pool
            app.logger.info(
                "[RATE LIMIT] Redis connectivity validated; rate limiter using Redis backend."
            )
        except ImportError:
            # Optional dependency missing
            if is_production:
                raise RuntimeError(
                    "FATAL: redis package required for production rate limiting but not installed. "
                    "Install redis package or set RATELIMIT_STORAGE_URL=memory:// to fallback (not recommended for production)."
                )
            app.logger.warning(
                "[RATE LIMIT] redis package not installed; falling back to in-memory rate limit (development only)"
            )
            app.config["RATELIMIT_STORAGE_URL"] = "memory://"
        except Exception as e:
            # Connection failed
            if is_production:
                raise RuntimeError(
                    f"FATAL: Redis rate limiter backend unreachable in production: {e}. "
                    f"Verify RATELIMIT_STORAGE_URL={storage} is correct and Redis is running."
                )
            app.logger.warning(
                "[RATE LIMIT] Redis unavailable in development, falling back to in-memory: %s",
                e,
            )
            app.config["RATELIMIT_STORAGE_URL"] = "memory://"

    # Hand the extension the backend that was just checked, under the one name
    # it reads. Flask-Limiter takes RATELIMIT_STORAGE_URI; the setting this
    # application documents, probes and reports is RATELIMIT_STORAGE_URL. For
    # as long as nothing joined the two, the probe above passed, /health called
    # Redis reachable, and every worker counted in its own memory: with four
    # workers, 34 wrong passwords got through a limit of 10, and the counters
    # started again each time a worker was recycled.
    storage = app.config.get("RATELIMIT_STORAGE_URL") or "memory://"
    app.config["RATELIMIT_STORAGE_URI"] = storage
    if not storage.startswith("memory://"):
        # Counting now needs Redis on every request, so losing Redis must not
        # lose the application: without this, each request became a 500. The
        # limits stay, counted per worker, until Redis answers again.
        app.config.setdefault("RATELIMIT_IN_MEMORY_FALLBACK_ENABLED", True)
        # A Redis that accepts the connection and never replies would
        # otherwise hold every request for as long as TCP cares to wait.
        app.config.setdefault(
            "RATELIMIT_STORAGE_OPTIONS",
            {"socket_connect_timeout": 1, "socket_timeout": 1},
        )

    # Initialize limiter with the configured app-level settings (single instance)
    limiter.init_app(app)

    # Normalise RATELIMIT_DEFAULT into the internal form expected by
    # flask-limiter to avoid parse errors. The manager expects an iterable
    # of iterables (e.g., (('200 per day', '50 per hour'),)). App config
    # values may arrive as lists, tuples, comma-separated strings, or even
    # stringified Python lists ("['a','b']"). We handle common forms here
    # and set limiter._default_limits explicitly to avoid runtime parsing
    # errors during requests.
    try:
        raw_default = app.config.get("RATELIMIT_DEFAULT")
        # If someone set a Python-list-like string ("['a','b']"), try to parse it safely
        if isinstance(raw_default, str):
            import ast

            parsed = None
            try:
                parsed = ast.literal_eval(raw_default)
            except Exception:
                parsed = None

            if isinstance(parsed, (list, tuple)):
                limiter._default_limits = tuple((str(item),) for item in parsed)
            else:
                # If it's a comma-separated string, let the extension parse it;
                # but ensure manager._default_limits is a safe iterable-of-iterables
                if "," in raw_default and not getattr(limiter, "_default_limits", None):
                    # leave string in app.config and let extension parse when needed
                    pass
        elif isinstance(raw_default, (list, tuple)):
            limiter._default_limits = tuple((str(item),) for item in raw_default)
    except Exception:
        app.logger.debug("Failed to normalise RATELIMIT_DEFAULT", exc_info=True)

    # Logging is configured HERE, before anything that logs at startup.
    #
    # It used to run ~120 lines below database.init_app(), so every message
    # that function emits was written before any handler existed -- and the
    # app logger, not yet levelled, inherited root's WARNING, so its two INFO
    # lines ("Database pool initialized: N-M connections" and "Database
    # connectivity verified") were discarded outright rather than merely
    # missing from logs/app.log.
    #
    # That is not cosmetic. On 2026-09-07 a worker served requests with no
    # connection pool, and the question "did this worker's pool ever get
    # built?" could not be answered, because the only line that would have
    # said so was never recorded anywhere. Startup diagnostics are worth
    # nothing if logging starts after startup.
    # Logging: prefer production logging config but don't silently swallow errors
    if config_name == "production" or app.config.get("ENV") == "production":
        try:
            import logging_config

            logging_config.setup_logging(app)
            # May raise if misconfigured; let it surface so ops can fix the
            # configuration rather than failing silently.
            logging_config.log_errors(app)
        except ImportError as e:
            # Optional structured logging package missing: fallback safe handler
            app.logger.warning("Optional production logging package missing: %s", e)
        except Exception:
            # In production, propagate logging configuration errors to surface
            # problems to the operator instead of hiding them.
            raise

    # Local logging handlers
    _init_logging(app)

    # Database initialization
    import database

    database.init_app(app)

    # The schema must not be older than the code. See the function's docstring
    # for the incident this exists to prevent.
    _verify_schema_is_current(app)

    # Does this deployment actually sit behind TLS? BASE_URL's scheme is the
    # signal used throughout (see the Talisman block below and
    # PREFERRED_URL_SCHEME); defined here because the session-cookie flags
    # need it too.
    serve_over_https = app.config.get("BASE_URL", "").startswith("https://")

    # Ensure session cookie security defaults.
    #
    # SESSION_COOKIE_SECURE tracks serve_over_https rather than being pinned
    # True. Pinned True, a plain-http deployment -- a LAN/factory-WiFi server
    # on http://192.168.x.x, which has no certificate to present -- set Secure
    # on the session cookie, so the browser accepted it and then refused to
    # send it back over http. Every user was silently logged out on the next
    # request, with no error anywhere to explain it.
    #
    # Talisman cannot correct this below: it only ever SETS the flag when its
    # session_cookie_secure argument is true and has no path that clears it,
    # so the value chosen here is final. Every neighbouring TLS-dependent
    # setting (force_https, HSTS) is already gated on serve_over_https; this
    # one was simply missed.
    #
    # Note the intended fix for a LAN deployment is still a certificate --
    # an internal CA or self-signed cert restores Secure cookies and HSTS.
    # This only stops plain http failing in a way nobody can diagnose.
    # SameSite comes from config, not a literal. ProductionConfig asks for
    # "Lax" (config.py) and this block used to overrule it with "Strict",
    # which silently breaks Google sign-in: the browser withholds the session
    # cookie on a cross-site top-level navigation, and Google's redirect back
    # to /auth/google/callback is exactly that. The callback then finds no
    # oauth_state and fails closed -- the "Invalid OAuth state" dead end
    # _oauth_retry describes, reported there as a network timeout because
    # that is what it looks like from the inside.
    #
    # Nothing rests on Strict here: CSRFProtect is registered app-wide above,
    # so state-changing requests carry a token regardless of SameSite.
    if not app.debug:
        app.config.update(
            SESSION_COOKIE_SECURE=serve_over_https,
            SESSION_COOKIE_HTTPONLY=True,
            SESSION_COOKIE_SAMESITE=app.config.get("SESSION_COOKIE_SAMESITE", "Lax"),
        )
    else:
        app.config.update(SESSION_COOKIE_HTTPONLY=True, SESSION_COOKIE_SAMESITE="Lax")

    # The remember cookie needs every one of the decisions above, and had
    # none of them -- it was left entirely on Flask-Login's defaults.
    #
    # REMEMBER_COOKIE_SECURE is the one that matters here, for exactly the
    # reason spelled out for the session cookie: this deployment serves plain
    # http over a LAN and a tailnet, and a Secure cookie on http is accepted
    # and then never sent back. That would break staying-signed-in in the
    # same undiagnosable way, and it is the half of the pair that keeps a
    # phone signed in after the session itself has lapsed.
    #
    # SameSite matches the session cookie rather than being pinned Strict,
    # so the cookie survives Google's cross-site redirect back to the
    # callback -- the same trap documented above.
    #
    # The duration is how long a phone stays signed in without being opened;
    # Flask-Login's own default is a year, which is stated here rather than
    # inherited silently so it is a decision someone can find and change.
    app.config.setdefault(
        "REMEMBER_COOKIE_DURATION",
        timedelta(days=int(os.getenv("REMEMBER_COOKIE_DAYS", "365"))),
    )
    app.config.update(
        REMEMBER_COOKIE_SECURE=serve_over_https,
        REMEMBER_COOKIE_HTTPONLY=True,
        REMEMBER_COOKIE_SAMESITE=app.config.get("SESSION_COOKIE_SAMESITE", "Lax"),
    )

    # CORS: restrict to development origins when in debug
    if app.debug:
        CORS(
            app,
            supports_credentials=True,
            origins=["http://127.0.0.1:5000"],
            allow_headers=["Content-Type", "X-CSRFToken"],
            methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        )
    else:
        CORS(
            app,
            supports_credentials=True,
            origins=[app.config.get("BASE_URL", "https://yourdomain.com")],
            allow_headers=["Content-Type", "X-CSRFToken"],
            methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        )

    # Security headers (CSP/HSTS/X-Frame-Options/etc). Skipped under TESTING:
    # force_https redirects every plain-http request (the test client's
    # default), which would 302 every single test instead of hitting the
    # view.
    #
    # force_https/HSTS/secure-cookies are gated on BASE_URL actually being
    # https://, not on app.debug: this app has several ways to start it
    # (flask run, run_production.py, wsgi.py, python app.py) that don't all
    # reliably land on DevelopmentConfig's DEBUG=True, and Talisman only
    # auto-skips force_https when app.debug is True -- gating on app.debug
    # alone force-redirected plain http://127.0.0.1:5000 to a https:// port
    # nothing is listening on, breaking local access entirely the first
    # time this shipped. BASE_URL's scheme is the one signal this app
    # already uses elsewhere (PREFERRED_URL_SCHEME below) to mean "this
    # deployment is actually fronted by TLS".
    # Kept so /health below can opt out of force_https per-view; None under
    # TESTING, where Talisman is never constructed.
    talisman = None
    if not app.config.get("TESTING"):
        csp = {
            "default-src": "'self'",
            "object-src": "'none'",
            "base-uri": "'self'",
            "frame-ancestors": "'self'",
            "manifest-src": "'self'",
            "worker-src": "'self'",
            # 'unsafe-inline' is required by the inline <script>/<style>
            # blocks in templates/erp/index.html and the auth pages.
            #
            # No CDN host appears anywhere below any more. Every third-party
            # library -- jQuery, Bootstrap, Bootstrap Icons, Select2, htm/
            # preact, SortableJS, Chart.js, SheetJS -- and the Inter/Outfit/
            # Oswald webfonts are served from static/erp/vendor/, so 'self'
            # covers them. That was done because this app is deployed on
            # factory LANs with no reliable internet, where a cross-origin
            # fetch just fails; it also makes them precacheable by sw.js,
            # which only ever cached same-origin /static/erp/ URLs.
            #
            # Do not re-add a CDN host. Vendor the file instead: it keeps the
            # offline guarantee and removes the need for an SRI hash at the
            # call site rather than adding one (see PDF-003).
            "script-src": ["'self'", "'unsafe-inline'"],
            "style-src": ["'self'", "'unsafe-inline'"],
            # data: stays for the small inline SVG/font data URIs inside the
            # vendored Bootstrap and Select2 stylesheets.
            "font-src": ["'self'", "data:"],
            "img-src": ["'self'", "data:", "https:"],
            "connect-src": ["'self'"],
        }
        talisman = Talisman(
            app,
            content_security_policy=csp,
            frame_options="SAMEORIGIN",
            force_https=serve_over_https,
            session_cookie_secure=serve_over_https,
            session_cookie_http_only=True,
            session_cookie_samesite=app.config.get("SESSION_COOKIE_SAMESITE", "Lax"),
            strict_transport_security=serve_over_https,
        )

    if app.config.get("BASE_URL", "").startswith("https://"):
        app.config["PREFERRED_URL_SCHEME"] = "https"

    # Error handlers
    _register_error_handlers(app)

    # User loader (keep import at module-level where possible for performance)
    import psycopg2.extras  # noqa: E402
    from .models.user import User, account_id_of, sign_in_is_current  # noqa: E402
    from .auth.routes import DEMO_USER_ID, build_demo_user  # noqa: E402

    @login_manager.user_loader
    def load_user(sign_in: str):
        # The demo account (api_login()'s dev/test fallback) has no row in
        # `users` -- it must be reconstructed here rather than queried, or
        # the session silently drops it on every request after login.
        if (app.debug or app.config.get("TESTING")) and sign_in == str(DEMO_USER_ID):
            return build_demo_user()
        user_id = account_id_of(sign_in)
        try:
            with database.get_conn(cursor_factory=psycopg2.extras.DictCursor) as (
                conn,
                cur,
            ):
                # deleted_at IS NULL: a deactivated user (users_service.py's
                # deactivateUser) must not keep an existing session alive --
                # otherwise "deactivate" only blocked future logins, not the
                # session already in the browser.
                cur.execute(
                    "SELECT * FROM users WHERE user_id = %s AND deleted_at IS NULL",
                    (user_id,),
                )
                row = cur.fetchone()
                if row:
                    # A changed password ends every sign-in made with the old
                    # one (SEC-006), wherever it is: the session in another
                    # browser, and the "Remember me" cookie of a phone that
                    # was lost. Which ones those are, and why some without a
                    # tag still count, is in sign_in_is_current().
                    if not sign_in_is_current(sign_in, row, session.get("cred_fp")):
                        app.logger.info(
                            "[Auth] Sign-in for user %s dropped: password changed",
                            user_id,
                        )
                        return None
                    return User(row)
        except (ConnectionError, psycopg2.OperationalError) as e:
            # The POOL is gone, or the server behind it is -- infrastructure,
            # not authentication.
            #
            # Falling into the generic handler below returns None, which
            # Flask-Login reads as "no such user": @login_required then
            # redirects to the login page, fetch() follows that redirect
            # silently, and the browser reports
            # `SyntaxError: Unexpected token '<'` on the login HTML. A dead
            # connection pool therefore presented as an expired session in
            # every module at once -- which is how the 2026-09-07 incident
            # stayed hidden for hours behind a JSON parse error while the
            # actual fault was a worker with no pool.
            #
            # 503 says what is true, keeps the user signed in, and reaches
            # the browser as an ordinary {success:false} envelope carrying a
            # message worth reading.
            if getattr(g, "_pool_unavailable", False):
                # Re-entry, and it must not abort again.
                #
                # The 503 handler renders a template, and Flask-Login installs
                # a template context processor that resolves current_user --
                # so rendering the error page calls this loader a second time.
                # A second abort() would raise INSIDE the error handler, which
                # Flask cannot handle, and the ServiceUnavailable escapes as a
                # bare unhandled exception instead of the 503 page.
                #
                # Anonymous is the right answer for that second call: the
                # error page needs to render, not to know who is looking at
                # it. The 503 is already on its way.
                return None
            g._pool_unavailable = True
            app.logger.error(
                "Database unavailable while loading user %s: %s", user_id, e
            )
            abort(503)
        except Exception as e:
            app.logger.error("Error loading user %s: %s", user_id, e)
        return None

    # Blueprints: import first so we can apply CSRF exemptions before register
    from .auth.routes import auth_bp
    from .erp import erp_bp, erp_rpc_bp

    # PHASE 1: Re-enable CSRF protection by removing blanket blueprint exemptions.
    # Instead, only exempt specific webhook endpoints that require it.
    # JSON API endpoints are protected via CORS + origin validation in production.
    # No blueprints are exempt; individual view functions are exempted as needed below.

    # ERP is the only UI this app serves; "/" and "/dashboard" redirect into it.
    app.register_blueprint(auth_bp, url_prefix="/auth")
    app.register_blueprint(erp_bp)

    # The copies of our scripts and stylesheets without comments, where a
    # deploy has made them (app/erp/minified.py). Not in debug, where a source
    # edited since would be ignored until the next restart.
    from .erp import minified

    copies = frozenset() if app.debug else minified.fresh(app.static_folder)
    app.config["MINIFIED_ASSETS"] = copies

    @app.url_defaults
    def _name_the_minified_copy(endpoint, values):
        folder, _, name = values.get("filename", "").partition("/")
        if endpoint == "static" and folder == "erp" and name in copies:
            values["filename"] = f"erp/{minified.FOLDER}/{name}"

    app.register_blueprint(erp_rpc_bp, url_prefix="/api/erp")

    # Operational metrics (OBS-002). Exempt from the rate limiter for the
    # same reason /health is: whoever polls them polls for ever, and a limit
    # reached would make the metrics go dark exactly when a deployment is
    # busy enough to be worth watching.
    from .metrics import metrics_bp

    app.register_blueprint(metrics_bp)
    limiter.exempt(metrics_bp)

    # Tiered, per-USER rate limiting on the RPC surface (SEC-005).
    #
    # This line used to read `limiter.exempt(erp_rpc_bp)`, which removed rate
    # limiting from all ~166 RPC methods -- the entire business API. Nothing
    # then stopped an authenticated client looping getStockData, which
    # full-scans bill_lines, return_lines, wastage_lines, issue_lines and
    # every completed production lot on each call; with 4 sync gunicorn
    # workers that is a trivial, self-inflicted denial of service against the
    # whole factory. No quota applied to mutations either.
    #
    # Keyed on user id, not IP: the factory shares one NAT address, so a
    # per-IP limit punishes everyone together and constrains a single
    # misbehaving client barely at all.
    #
    # Limits are deliberately generous. A page load fires many calls, and the
    # mobile outbox flushes a whole queue of mutations in a burst after
    # reconnecting -- neither may be mistaken for abuse. The point is to bound
    # a runaway loop, not to police normal work. Watch the rejection log for a
    # week before tightening.
    if not app.config.get("TESTING"):
        limiter.limit(
            _rpc_rate_limit,
            key_func=user_or_address_key,
            error_message=(
                "You're sending requests faster than the server will accept. "
                "Wait a moment and try again."
            ),
        )(erp_rpc_bp)

    # Say once, at boot, whether Download PDF can produce a file here. Without
    # it the only signal is a 503 on somebody's first export, and the client
    # falls back to the print dialog silently -- so bulk export as separate
    # files is simply absent and nobody finds out why.
    if not app.config.get("TESTING"):
        try:
            from .erp.services.pdf_render_service import log_availability

            log_availability(app.logger)
        except Exception as exc:  # never let a diagnostic stop the app booting
            app.logger.debug("[PDF] availability check skipped: %s", exc)

    def _erp_home_redirect():
        return redirect(url_for("erp.index"))

    # auth's post-login redirects and the error-page templates reference
    # these endpoint names directly, so they stay registered even though
    # main_bp itself no longer exists.
    app.add_url_rule("/", endpoint="main.home", view_func=_erp_home_redirect)
    app.add_url_rule(
        "/dashboard", endpoint="main.dashboard", view_func=_erp_home_redirect
    )
    app.add_url_rule("/", endpoint="home", view_func=_erp_home_redirect)
    app.add_url_rule("/dashboard", endpoint="dashboard", view_func=_erp_home_redirect)

    # /health -- the endpoint DEPLOYMENT.md's post-deployment step 1, its
    # Kubernetes livenessProbe example and PRODUCTION_READINESS.md's
    # load-balancer checklist all already instruct operators to point at.
    # It did not exist, so every one of those checks 404'd: a load balancer
    # reads that as "this instance is dead" and drains it, and an uptime
    # monitor pages on it. Documented contract, kept verbatim:
    #     {"status": ..., "database": ..., "timestamp": ...}
    #
    # It probes the DATABASE rather than only proving Flask can answer. An
    # instance whose connection pool has died still returns a static 200
    # while every real request 500s -- precisely the outage a health check
    # exists to catch.
    def _health_vitals() -> dict:
        """{"vitals": {...}} for callers allowed to see it, else {}.

        Keeping the public answer to its three documented keys is the whole
        point: a load balancer and an uptime monitor reach this without
        credentials, so what they get back must stay boring. See app/health.py
        for who qualifies and why each section is guarded separately.
        """
        try:
            from app import health as health_vitals

            if not health_vitals.should_expose():
                return {}
            return {"vitals": health_vitals.collect()}
        except Exception as exc:  # noqa: BLE001
            # The vitals are a convenience. They must never be the reason a
            # health check fails, because a failing health check drains the
            # instance out of rotation.
            app.logger.warning("Could not collect health vitals: %s", exc)
            return {}

    draining = os.path.join(os.path.dirname(app.root_path), "draining")

    def _health():
        from datetime import datetime, timezone

        timestamp = (
            datetime.now(timezone.utc)
            .replace(microsecond=0)
            .isoformat()
            .replace("+00:00", "Z")
        )
        # About to be stopped (deploy/rolling-update.sh): the load balancer is
        # told so first, and sends new requests to the others while this one
        # finishes those it has.
        if os.path.exists(draining):
            return jsonify({"status": "draining", "timestamp": timestamp}), 503
        try:
            with database.get_conn() as (_conn, cur):
                cur.execute("SELECT 1")
                cur.fetchone()
        except Exception as exc:
            # Logged, never returned. psycopg2 connection errors quote the
            # DSN, which carries the database host, user and password, and
            # this endpoint is public and unauthenticated by necessity.
            app.logger.error("Health check failed: %s", exc)
            body = {
                "status": "unhealthy",
                "database": "error",
                "timestamp": timestamp,
            }
            # Vitals matter MORE when the database is down, not less: this is
            # the response that has to say which of disk, Redis or backups is
            # the actual cause. Still gated, still never carrying the DSN.
            body.update(_health_vitals())
            return jsonify(body), 503

        body = {
            "status": "healthy",
            "database": "connected",
            "timestamp": timestamp,
        }
        body.update(_health_vitals())
        return jsonify(body), 200

    # Talisman's force_https 302-redirects plain http. Probes hit the pod or
    # container directly over http, and k8s counts any 3xx as a pass -- so
    # the probe would "succeed" on a redirect it never followed, without ever
    # reaching the database check above. Opting this one view out means the
    # 200 is real. Everything else still redirects.
    if talisman is not None:
        _health = talisman(force_https=False)(_health)

    # 503, not 200-with-a-sad-body: the status code is the only part a load
    # balancer or k8s probe reads, so anything 2xx keeps a broken instance in
    # rotation no matter what the JSON says.
    #
    # Exempt from the rate limiter: a probe that met a 429 would read it as a
    # dead instance, every instance would fail its health check at once, and
    # the rate limiter would take down the whole deployment -- a self-inflicted
    # outage with no bad traffic involved.
    limiter.exempt(_health)

    app.add_url_rule("/health", endpoint="health", view_func=_health, methods=["GET"])

    app.logger.info("Registered auth_bp + erp_bp + erp_rpc_bp only")

    # Internal ledger-reconciliation audit (Apps_Script/module_audit.js) --
    # unattended, hourly, not wired into the UI. No-ops under TESTING/the
    # outer reloader process -- see start_ledger_audit_scheduler()'s guards.
    from .erp.services import ledger_audit_service, backup_service

    ledger_audit_service.start_ledger_audit_scheduler(app)
    backup_service.start_backup_scheduler(app)

    # Keeps an idle worker's memory in use, so the morning's first loads do
    # not wait 20-117 s for the VM host to page it back (see its docstring).
    # No-ops under TESTING and in the outer reloader, like the two above.
    from .erp import keep_warm

    keep_warm.start(app)

    # Traces and metrics, only where somebody has set up a place to send them.
    telemetry.start(app)

    # If specific view function names need exemption but are only available
    # after registration, we try to exempt them but log missing keys.
    # Only exempt explicit endpoints that require CSRF exemption:
    # - JSON login/signup/forgot-password endpoints (for API clients without session)
    # - External webhook endpoints (if any exist)
    for view_name in ("auth.api_login", "auth.api_signup", "auth.api_forgot_password"):
        try:
            func = app.view_functions.get(view_name)
            if func:
                csrf.exempt(func)
                app.logger.debug(
                    "CSRF exemption applied to view: %s (authenticated API endpoint)",
                    view_name,
                )
        except Exception as e:
            app.logger.debug("Failed to exempt view %s from CSRF: %s", view_name, e)

    # Route registry debug (optional)
    if app.debug:
        app.logger.info("Registered routes:")
        for rule in app.url_map.iter_rules():
            methods = ",".join(sorted(rule.methods - {"OPTIONS", "HEAD"}))
            if methods:
                app.logger.info(f"{rule.endpoint:40} {methods:10} {rule.rule}")

    # Compatibility middleware: warn when clients call underscore-style API paths
    @app.before_request
    def _underscore_api_deprecation_check():
        path = request.path or ""
        if path.startswith("/api/") and "_" in path:
            if path in _DEPRECATION_WARNED:
                return
            suggested = path.replace("_", "-")
            app.logger.warning(
                "Deprecated API path used: %s — prefer %s (hyphenated).",
                path,
                suggested,
            )
            _DEPRECATION_WARNED.add(path)
            # Store suggestion to attach to the response later
            g._api_deprecation_suggestion = suggested

    @app.after_request
    def _attach_deprecation_header(response):
        from .middleware.error_handling import log_response_handler

        try:
            suggestion = getattr(g, "_api_deprecation_suggestion", None)
            if suggestion and response.status_code < 400:
                response.headers.setdefault("X-API-Deprecation", suggestion)
        except Exception:
            app.logger.debug("Error attaching deprecation header", exc_info=True)

        # PHASE 5: Log response with request tracking
        return log_response_handler()(response)

    # Process-lifetime cleanup, registered ONCE per process -- deliberately
    # NOT a teardown_appcontext handler (PERF-001).
    #
    # The previous version was @app.teardown_appcontext, which fires at the end
    # of EVERY REQUEST, and it called ConnectionPool.disconnect() on the rate
    # limiter's Redis pool. That closes every connection the pool holds -- so
    # the pool was torn down and rebuilt continuously, adding a TCP connect
    # (plus AUTH, where configured) to every limited request and writing one
    # INFO line per request into logs/app.log, which is capped at 10 MB x 10
    # and therefore lost real diagnostics to the noise. A connection pool is
    # process-scoped state; releasing it per request defeats its entire
    # purpose.
    #
    # The database half of that handler was dead code besides. It probed the
    # `database` module for close_connection/close_pool/close/shutdown/dispose/
    # teardown -- none of which exist there (it defines init_app, get_conn,
    # close_db_pool and transactional) -- and then fell back to
    # getattr(database, "pool"), which resolves to the imported psycopg2.pool
    # MODULE, not a pool object, and has neither .close nor .disconnect. So it
    # was ~10 getattr calls per request that could never do anything, while
    # reading as though connections were being cleaned up here. They are, and
    # always were, returned correctly by get_conn()'s own finally block.
    _register_process_cleanup(app)

    # Production debug mode sanity check: do not allow app.debug in production
    if (
        config_name == "production" or app.config.get("ENV") == "production"
    ) and app.debug:
        raise RuntimeError(
            "Application running with debug=True in production environment"
        )

    return app


# Backwards-compatible exports
# noqa must sit on the line the diagnostic is reported on -- the `from`, not
# the closing paren. It was a single line with both comments trailing until
# ruff format split it to fit the line limit, which moved the suppression two
# lines down and let E402 through.
from .utils import (  # noqa: E402  -- re-export kept for backward compatibility in tests
    get_or_create_user,
)

__all__ = [
    "create_app",
    "validate_password",
    "get_or_create_user",
    "csrf",
    "login_manager",
    "mail",
    "limiter",
]
