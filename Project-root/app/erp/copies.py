"""Copies of the company's data on its own computer, collected by itself.

The super admin adds a computer and gets a link. Whoever sits at that computer
opens it and pastes one line into PowerShell (windows/setup.ps1). From then on a
scheduled task (windows/collect.ps1) fetches the newest nightly snapshot, which
restores everything, and the same data as an Excel file, which anybody can read.

The link holds a code that works once and for a day. The computer trades it for a
key of its own, which opens only the addresses below and ends when the computer
is taken off the list. The computer asks; the server never reaches into it.
"""

from __future__ import annotations

import base64
import functools
import hashlib
import json
import re
import secrets
from datetime import date
from pathlib import Path

import psycopg2.extras
from flask import (
    Response,
    abort,
    current_app,
    g,
    jsonify,
    render_template,
    request,
    send_file,
)
from flask_limiter.util import get_remote_address
from flask_login import current_user, login_required

import database

from .. import csrf, limiter
from . import erp_bp
from .services import (
    activity_service,
    backup_service,
    company_settings_service,
    data_export,
    db_backup,
)

LATE_AFTER_DAYS = 4  # it tries twice a day; a long weekend is no alarm

_WINDOWS = Path(__file__).with_name("windows")
_SNAPSHOT = re.compile(r"mtc_\d{8}_\d{6}\.dump")
_BY_ADDRESS = {"key_func": get_remote_address}


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def _address() -> str:
    return current_app.config["BASE_URL"].rstrip("/")


def _company() -> str:
    return company_settings_service.company().name or "Company"


def _log(action: str, detail: str, status=activity_service.STATUS_SUCCESS) -> None:
    activity_service.record(
        category=activity_service.CATEGORY_AUTH,
        action=action,
        status=status,
        detail=detail,
    )


def _no_store(answer: Response) -> Response:
    answer.headers["Cache-Control"] = "no-store"
    return answer


# ── The list, for the super admin ─────────────────────────────────────────


def _page(link: str = "", for_computer: str = "", error: str = "", status: int = 200):
    with database.get_conn(cursor_factory=psycopg2.extras.DictCursor) as (_conn, cur):
        cur.execute(
            """
            SELECT computer_id, name, set_up_at, last_copy_at,
                   code_until > NOW() AS waiting,
                   COALESCE(last_copy_at, set_up_at)
                       < NOW() - make_interval(days => %s) AS late
            FROM erp.copy_computers ORDER BY lower(name), computer_id
            """,
            (LATE_AFTER_DAYS,),
        )
        computers = cur.fetchall()
    page = render_template(
        "copies.html",
        computers=computers,
        link=link,
        for_computer=for_computer,
        error=error,
    )
    return _no_store(current_app.make_response((page, status)))


@erp_bp.route("/copies", methods=["GET"])
@login_required
def copies():
    if not current_user.is_super_admin:
        abort(403)
    return _page()


@erp_bp.route("/copies", methods=["POST"])
@login_required
def add_computer():
    if not current_user.is_super_admin:
        abort(403)
    name = request.form.get("name", "").strip()[:100]
    if not name:
        return _page(error="Please enter a name for the computer.", status=400)
    code = secrets.token_urlsafe(24)
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO erp.copy_computers (name, code_secret, code_until)"
            " VALUES (%s, %s, NOW() + INTERVAL '1 day')",
            (name, _hash(code)),
        )
    _log("copies_computer_added", name)
    return _page(link=f"{_address()}/copies/set-up/{code}", for_computer=name)


@erp_bp.route("/copies/<int:computer_id>/remove", methods=["POST"])
@login_required
def remove_computer(computer_id):
    if not current_user.is_super_admin:
        abort(403)
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "DELETE FROM erp.copy_computers WHERE computer_id = %s RETURNING name",
            (computer_id,),
        )
        gone = cur.fetchone()
    if gone:
        _log("copies_computer_removed", gone[0])
    return _page()


# ── Setting a computer up, with the code ──────────────────────────────────


def _computer_for(code: str) -> tuple[int, str]:
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT computer_id, name FROM erp.copy_computers"
            " WHERE code_secret = %s AND code_until > NOW()",
            (_hash(code),),
        )
        found = cur.fetchone()
    return (found[0], found[1]) if found else (0, "")


@erp_bp.route("/copies/set-up/<code>", methods=["GET"])
@limiter.limit("60 per hour", **_BY_ADDRESS)
def set_up_page(code):
    computer_id, name = _computer_for(code)
    page = render_template(
        "copies_set_up.html",
        computer=name,
        command=f"irm {_address()}/copies/set-up/{code}/script | iex",
    )
    answer = current_app.make_response((page, 200 if computer_id else 404))
    answer.headers["Referrer-Policy"] = "no-referrer"
    return _no_store(answer)


@erp_bp.route("/copies/set-up/<code>/script", methods=["GET"])
@limiter.limit("60 per hour", **_BY_ADDRESS)
def set_up_script(code):
    computer_id, _name = _computer_for(code)
    if not computer_id:
        text = "Write-Host 'This link has been used or is too old. Ask for a new one.'"
    else:
        given = {
            "address": _address(),
            "code": code,
            "company": _company(),
            "computer": computer_id,
        }
        # Base64, so that no name can end the string it stands in.
        packed = base64.b64encode(json.dumps(given).encode()).decode()
        text = (_WINDOWS / "setup.ps1").read_text("ascii").replace("@@GIVEN@@", packed)
    return _no_store(Response(text, mimetype="text/plain"))


@erp_bp.route("/copies/collect.ps1", methods=["GET"])
@limiter.limit("60 per hour", **_BY_ADDRESS)
def collect_script():
    text = (_WINDOWS / "collect.ps1").read_text("ascii")
    return _no_store(Response(text, mimetype="text/plain"))


@erp_bp.route("/copies/pair", methods=["POST"])
@csrf.exempt  # NOSONAR(S4502) no session: the code is what counts
@limiter.limit("20 per hour", **_BY_ADDRESS)
def pair():
    body = request.get_json(silent=True)
    code = body.get("code") if isinstance(body, dict) else None
    key = secrets.token_urlsafe(32)
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.copy_computers SET key_secret = %s, set_up_at = NOW(),"
            " code_secret = NULL, code_until = NULL"
            " WHERE code_secret = %s AND code_until > NOW() RETURNING name",
            (_hash(key), _hash(str(code))),
        )
        found = cur.fetchone()
    if not found:
        return jsonify(error="This link has been used or is too old."), 403
    _log("copies_computer_set_up", found[0])
    return _no_store(jsonify(key=key))


# ── Collecting, with the computer's key ───────────────────────────────────


def _with_key(view):
    """Only for a computer on the list, which it leaves in g.computer."""

    @functools.wraps(view)
    def checked(*args, **kwargs):
        kind, _, key = request.headers.get("Authorization", "").partition(" ")
        found = None
        if kind == "Bearer" and key:
            with database.get_conn() as (_conn, cur):
                cur.execute(
                    "SELECT computer_id, name FROM erp.copy_computers"
                    " WHERE key_secret = %s",
                    (_hash(key),),
                )
                found = cur.fetchone()
        if not found:
            return jsonify(error="This computer is not on the list."), 403
        g.computer = found
        return _no_store(current_app.make_response(view(*args, **kwargs)))

    return checked


@erp_bp.route("/copies/newest", methods=["GET"])
@limiter.limit("60 per hour", **_BY_ADDRESS)
@_with_key
def newest_copy():
    found = db_backup.latest_snapshot(backup_service.get_backup_dir())
    if not found or not found.verified:
        return jsonify(error="There is no checked backup yet."), 404
    return jsonify(
        name=Path(found.path).name, size=found.size_bytes, sha256=found.sha256
    )


@erp_bp.route("/copies/file/<name>", methods=["GET"])
@limiter.limit("60 per hour", **_BY_ADDRESS)
@_with_key
def copy_file(name):
    path = Path(backup_service.get_backup_dir()) / name
    if not _SNAPSHOT.fullmatch(name) or not path.is_file():
        return jsonify(error="No such backup."), 404
    _log("copies_collected", f"{g.computer[1]}: {name}")
    return send_file(path, mimetype="application/octet-stream")


@erp_bp.route("/copies/workbook", methods=["GET"])
@limiter.limit("20 per hour", **_BY_ADDRESS)
@_with_key
def copy_workbook():
    book, rows = data_export.workbook()
    checksum = hashlib.sha256()
    while part := book.read(1 << 20):
        checksum.update(part)
    book.seek(0)
    _log("copies_collected", f"{g.computer[1]}: Excel file, {rows:,} rows")
    answer = send_file(
        book,
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        download_name=f"Data {date.today().isoformat()}.xlsx",
    )
    answer.headers["X-Checksum"] = checksum.hexdigest()
    return answer


@erp_bp.route("/copies/done", methods=["POST"])
@csrf.exempt  # NOSONAR(S4502) no session: the key is what counts
@limiter.limit("60 per hour", **_BY_ADDRESS)
@_with_key
def copy_done():
    """The computer has the newest one, and has checked it."""
    body = request.get_json(silent=True)
    name = str(body.get("name")) if isinstance(body, dict) else ""
    if not _SNAPSHOT.fullmatch(name):
        return jsonify(error="No such backup."), 400
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.copy_computers SET last_copy_at = NOW(), last_copy = %s"
            " WHERE computer_id = %s",
            (name, g.computer[0]),
        )
    return jsonify(ok=True)


def health() -> dict:
    """For /health (app/health.py), and so for the monitor's mail."""
    with database.get_conn() as (_conn, cur):
        cur.execute(
            """
            SELECT count(*), count(*) FILTER (
                WHERE COALESCE(last_copy_at, set_up_at)
                      < NOW() - make_interval(days => %s))
            FROM erp.copy_computers WHERE set_up_at IS NOT NULL
            """,
            (LATE_AFTER_DAYS,),
        )
        computers, late = cur.fetchone()
    return {"computers": computers, "late": late, "ok": late == 0}
