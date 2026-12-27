"""
Production logging.

- logs/app.log: one JSON object per line, a new file each day
- logs/error.log: the errors among them, a new file each week
- the console (the journal, under systemd): the same events as plain text

Every request is one event, "request_end", with its id, status and duration
(app/middleware/error_handling.py). scripts/request_times.py adds them up into
median and p95 times per address.
"""

import json
import logging
import logging.handlers
import os
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from flask.logging import default_handler

import telemetry

try:
    import fcntl
except ImportError:  # Windows: one process, nobody to take turns with
    fcntl = None

# What every LogRecord has. Anything else on a record was passed as `extra`.
_RECORD_ATTRIBUTES = frozenset(logging.makeLogRecord({}).__dict__) | {
    "message",
    "asctime",
    "taskName",
}


class JsonFormatter(logging.Formatter):
    """One JSON object per event, with whatever the caller passed as `extra`.

    It used to write only three named extras and drop the rest -- among them
    the status and duration of every request, the two things a slow afternoon
    is looked up by.
    """

    def format(self, record):
        log_data = {
            "timestamp": datetime.fromtimestamp(record.created, timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
            "module": record.module,
            "function": record.funcName,
            "line": record.lineno,
        }
        for name, value in record.__dict__.items():
            if name not in _RECORD_ATTRIBUTES and value is not None:
                log_data.setdefault(name, value)
        if record.exc_info:
            log_data["exception"] = self.formatException(record.exc_info)

        # default=str: a value JSON has no form for must not cost the event.
        return json.dumps(log_data, default=str)


class RequestIdFilter(logging.Filter):
    """Puts the current request's id on everything logged while it runs, so
    the lines of one request can be found from any of them -- or from the
    reference a user was shown with an error."""

    def filter(self, record):
        if not hasattr(record, "request_id"):
            from flask import g, has_request_context

            if has_request_context():
                record.request_id = getattr(g, "request_id", None)
        if not hasattr(record, "trace_id"):
            record.trace_id = telemetry.trace_id()  # None, and left out, when off
        return True


@contextmanager
def _one_worker_at_a_time(path):
    if fcntl is None:
        yield
        return
    with open(path, "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


class SharedTimedRotatingFileHandler(logging.handlers.TimedRotatingFileHandler):
    """TimedRotatingFileHandler for a file that several workers write.

    The standard one is made for one process. The first worker to log after
    midnight renames app.log and starts a new one; the others find the renamed
    file in place, take the job as done, and go on writing to the file they
    have open -- the previous day's -- until they are recycled. Two of them in
    the same instant could each rename, the second over the first's.

    Here one worker renames while the others wait, and each of those then
    opens the new file.
    """

    def _file_was_replaced(self):
        if self.stream is None:
            return False
        try:
            return not os.path.samestat(
                os.fstat(self.stream.fileno()), os.stat(self.baseFilename)
            )
        except FileNotFoundError:
            return True

    def doRollover(self):
        with _one_worker_at_a_time(self.baseFilename + ".lock"):
            if not self._file_was_replaced():
                super().doRollover()
                return
            self.stream.close()
            self.stream = self._open()
            self.rolloverAt = self.computeRollover(int(time.time()))


def setup_logging(app):
    """Send everything the application logs to logs/app.log (JSON, a file a
    day, LOG_RETENTION_DAYS of them), its errors also to logs/error.log (a
    file a week, ERROR_LOG_RETENTION_WEEKS), and all of it to the console."""

    # Create logs directory.
    #
    # CWD-relative, NOT app.root_path-relative, because app/__init__.py
    # already does os.makedirs("logs") relative to the working directory and
    # the two have to agree. app.root_path is the PACKAGE directory, so this
    # used to resolve to Project-root/app/logs while everything else -- that
    # makedirs, deploy/mtc.service's ReadWritePaths, DEPLOYMENT.md -- meant
    # Project-root/logs.
    #
    # Under the systemd unit that is not a cosmetic split: ProtectSystem=strict
    # mounts the tree read-only apart from the paths named in ReadWritePaths,
    # so the app/logs mkdir raised OSError(30) inside create_app() and the
    # service never started. The unit's WorkingDirectory is what makes this
    # correct, and its comment already calls that out as load-bearing.
    log_dir = Path("logs")
    log_dir.mkdir(exist_ok=True)

    # Get log level from environment
    log_level = getattr(logging, app.config.get("LOG_LEVEL", "INFO").upper())

    # Configure root logger
    root_logger = logging.getLogger()
    root_logger.setLevel(log_level)

    # Remove existing handlers to avoid duplicates -- Flask's own too, which
    # sits on the app's logger and put every event on the console twice.
    root_logger.handlers = []
    app.logger.removeHandler(default_handler)

    # === FILE HANDLER: General Application Logs ===
    # Rotates daily. Retention (number of rotated files) is configurable via
    # LOG_RETENTION_DAYS (default 30).
    retention_days = int(app.config.get("LOG_RETENTION_DAYS", 30))
    file_handler = SharedTimedRotatingFileHandler(
        filename=log_dir / "app.log",
        when="midnight",
        interval=1,
        backupCount=retention_days,
        encoding="utf-8",
    )
    file_handler.setLevel(logging.INFO)

    # Use JSON format when not in debug (production-like), plain text for debug
    if not app.debug:
        file_handler.setFormatter(JsonFormatter())
    else:
        file_formatter = logging.Formatter(
            "[%(asctime)s] %(levelname)s in %(module)s: %(message)s"
        )
        file_handler.setFormatter(file_formatter)

    root_logger.addHandler(file_handler)

    # === FILE HANDLER: Error Logs Only ===
    # Rotates weekly, keeps 90 days of logs
    error_retention_weeks = int(app.config.get("ERROR_LOG_RETENTION_WEEKS", 12))
    error_handler = SharedTimedRotatingFileHandler(
        filename=log_dir / "error.log",
        when="W0",  # Monday
        interval=1,
        backupCount=error_retention_weeks,  # number of weekly files to keep
        encoding="utf-8",
    )
    error_handler.setLevel(logging.ERROR)
    error_handler.setFormatter(JsonFormatter())
    root_logger.addHandler(error_handler)

    # === CONSOLE HANDLER: Development Output ===
    console_handler = logging.StreamHandler()
    console_handler.setLevel(logging.DEBUG if app.debug else logging.INFO)

    # Plain text output for console (always human-readable)
    console_formatter = logging.Formatter(
        "%(asctime)s | %(levelname)-8s | %(name)s | %(message)s", datefmt="%H:%M:%S"
    )
    console_handler.setFormatter(console_formatter)
    root_logger.addHandler(console_handler)

    for handler in root_logger.handlers:
        handler.addFilter(RequestIdFilter())

    # === CONFIGURE THIRD-PARTY LOGGERS ===
    # Reduce noise from verbose libraries. Keep `werkzeug` at INFO when the
    # app is in debug or not running in production so local developers still
    # see request/activity logs on the terminal. In production silence
    # `werkzeug` to WARNING to reduce console noise.
    if getattr(app, "debug", False) or app.config.get("ENV") != "production":
        logging.getLogger("werkzeug").setLevel(logging.INFO)
    else:
        logging.getLogger("werkzeug").setLevel(logging.WARNING)

    # Keep other noisy libraries quiet by default
    logging.getLogger("urllib3").setLevel(logging.WARNING)
    logging.getLogger("psycopg2").setLevel(logging.WARNING)

    # Log configuration completion
    app.logger.info(
        f"Logging configured: level={logging.getLevelName(log_level)}, "
        f"logs_dir={log_dir}, env={app.config.get('ENV', 'development')}"
    )


def log_errors(app):
    """
    Global error handler to log all unhandled exceptions.
    """

    @app.errorhandler(Exception)
    def handle_exception(e):
        # Log the exception with full stack trace
        app.logger.error(
            f"Unhandled exception: {str(e)}",
            exc_info=True,
            extra={
                "exception_type": type(e).__name__,
            },
        )

        # Return generic error to user (don't leak details)
        return {"error": "Internal server error"}, 500
