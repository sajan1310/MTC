"""My Companies: one super admin, signed in once, in every company.

Each company has an installation and a database of its own (first_setup.py). The
provider's own installation lists the others and opens any of them signed in, by
sending the browser there with a signed pass. A pass names the person and the
one address it is for, lasts a minute and works once.

The signing key comes from the SECRET_KEY of the provider's installation. The
others hold only its public half, stored on their server by scripts/super_admin.py
--key, so nothing found there or in their backups opens another company.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import shlex
import time
from urllib.parse import urlsplit

import psycopg2.extras
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from flask import (
    abort,
    current_app,
    redirect,
    render_template,
    request,
    session,
    url_for,
)
from flask_login import current_user, login_required, login_user

import database

from .. import limiter
from ..erp.services import activity_service
from ..models.user import User
from .routes import HOME_PAGE, SIGN_IN_PAGE, _record_auth, auth_bp

PASS_SECONDS = 60

# In erp.app_settings of a company's installation.
_KEY = "companies_key"
_HOME = "companies_home"
_LAST_PASS = "companies_last_pass"


class Refused(ValueError):
    pass


def _text(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _bytes(text: str) -> bytes:
    try:
        return base64.b64decode(text + "=" * (-len(text) % 4), b"-_", validate=True)
    except ValueError as exc:
        raise Refused("Not a pass") from exc


def _signing_key() -> Ed25519PrivateKey:
    secret = current_app.config["SECRET_KEY"].encode()
    return Ed25519PrivateKey.from_private_bytes(
        hmac.new(secret, b"my companies", hashlib.sha256).digest()
    )


def public_key() -> str:
    # In hex: it goes on a command line, where a leading "-" is an option.
    return _signing_key().public_key().public_bytes_raw().hex()


def _checking_key(text: str) -> Ed25519PublicKey:
    return Ed25519PublicKey.from_public_bytes(bytes.fromhex(text))


def clean_address(typed: str) -> str:
    """`https://erp.example.com`, however it was typed. Raises ValueError."""
    typed = typed.strip()
    try:
        parts = urlsplit(typed if "://" in typed else f"https://{typed}")
        host, _port = parts.hostname, parts.port
    except ValueError:
        host = None
    if not host or parts.scheme not in ("http", "https") or "@" in parts.netloc:
        raise ValueError("Please enter the address you open the company's ERP at.")
    return f"{parts.scheme}://{parts.netloc.lower()}"


def make_pass(email: str, address: str) -> str:
    body = json.dumps(
        {
            "email": email.lower(),
            "to": address,
            "home": clean_address(current_app.config["BASE_URL"]),
            "at": time.time_ns() // 1000,
        }
    ).encode()
    return f"{_text(body)}.{_text(_signing_key().sign(body))}"


def _setting(cur, key: str) -> str | None:
    cur.execute("SELECT value FROM erp.app_settings WHERE key = %s", (key,))
    row = cur.fetchone()
    return row[0] if row else None


def _store(cur, key: str, value: str) -> None:
    cur.execute(
        "INSERT INTO erp.app_settings (key, value) VALUES (%s, %s)"
        " ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
        (key, value),
    )


def trust(key: str) -> None:
    """Passes signed with this key open this installation from now on. From the
    server's command line only. Raises ValueError for what is not a key."""
    try:
        _checking_key(key)
    except ValueError as exc:
        raise ValueError("This is not the key My Companies shows.") from exc
    with database.get_conn() as (_conn, cur):
        _store(cur, _KEY, key)


def accept_pass(text: str):
    """The super admin's row. Raises Refused."""
    here = clean_address(current_app.config["BASE_URL"])
    with database.get_conn(cursor_factory=psycopg2.extras.DictCursor) as (_conn, cur):
        key = _setting(cur, _KEY)
        if not key:
            raise Refused("No key was stored here")
        body, _dot, signature = text.partition(".")
        body = _bytes(body)
        try:
            _checking_key(key).verify(_bytes(signature), body)
        except InvalidSignature as exc:
            raise Refused("Signed with another key") from exc
        said = json.loads(body)
        if said["to"] != here:
            raise Refused(f"For {said['to']}, and BASE_URL here is {here}")
        # Either way: the two servers' clocks differ a little.
        if abs(time.time() - said["at"] / 1_000_000) > PASS_SECONDS:
            raise Refused("Expired, or one of the two servers' clocks is wrong")
        cur.execute(
            "SELECT * FROM users WHERE lower(email) = %s AND role = 'super_admin'"
            " AND deleted_at IS NULL",
            (said["email"],),
        )
        user = cur.fetchone()
        if not user:
            raise Refused(f"{said['email']} is not the super admin here")
        # Each pass is younger than the last one used, so none works twice.
        cur.execute(
            """
            INSERT INTO erp.app_settings AS used (key, value) VALUES (%s, %s)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
            WHERE used.value::bigint < EXCLUDED.value::bigint
            RETURNING 1
            """,
            (_LAST_PASS, str(said["at"])),
        )
        if not cur.fetchone():
            raise Refused("Used before")
        _store(cur, _HOME, said["home"])
    return user


# ── In a company's installation ──────────────────────────────────────────


@auth_bp.route("/super-admin", methods=["GET"])
@limiter.limit("20 per minute")
def super_admin():
    try:
        user = User(accept_pass(request.args.get("pass", "")))
    except Refused as exc:
        current_app.logger.warning("[My Companies] Refused: %s", exc)
        _record_auth("login", activity_service.STATUS_DENIED, detail=f"Pass: {exc}")
        return redirect(url_for(SIGN_IN_PAGE, oauth_error="pass"))
    login_user(user)
    session.permanent = False
    # Needs no password of its own here, so the page does not ask for one.
    session["from_my_companies"] = True
    _record_auth(
        "login",
        activity_service.STATUS_SUCCESS,
        user=user,
        detail="From the provider's My Companies",
    )
    return redirect(url_for(HOME_PAGE))


# ── In the provider's own ────────────────────────────────────────────────


def _home() -> None:
    """Goes on only for the super admin."""
    if not current_user.is_super_admin:
        abort(403)


def _page(error: str = "", status: int = 200):
    with database.get_conn(cursor_factory=psycopg2.extras.DictCursor) as (_conn, cur):
        if _setting(cur, _KEY):
            # A company's installation: back to the list it is on.
            home = _setting(cur, _HOME)
            return redirect(f"{home}/auth/companies" if home else url_for("erp.index"))
        cur.execute("SELECT * FROM erp.companies ORDER BY lower(name), company_id")
        companies = cur.fetchall()
    page = render_template(
        "companies.html",
        companies=companies,
        error=error,
        email=shlex.quote(current_user.email),
        key=public_key(),
    )
    return page, status


@auth_bp.route("/companies", methods=["GET"])
@login_required
def companies():
    _home()
    return _page()


@auth_bp.route("/companies", methods=["POST"])
@login_required
def add_company():
    _home()
    name = request.form.get("name", "").strip()[:100]
    try:
        address = clean_address(request.form.get("address", "")[:200])
        if not name:
            raise ValueError("Please enter the company's name.")
        if address == clean_address(current_app.config["BASE_URL"]):
            raise ValueError("This is the address you are at now.")
    except ValueError as exc:
        return _page(str(exc), 400)
    with database.get_conn() as (_conn, cur):
        # The same address again: a new name for it.
        cur.execute(
            "INSERT INTO erp.companies (name, address) VALUES (%s, %s)"
            " ON CONFLICT (address) DO UPDATE SET name = EXCLUDED.name",
            (name, address),
        )
    return redirect(url_for("auth.companies"))


@auth_bp.route("/companies/<int:company_id>/remove", methods=["POST"])
@login_required
def remove_company(company_id):
    _home()
    with database.get_conn() as (_conn, cur):
        cur.execute("DELETE FROM erp.companies WHERE company_id = %s", (company_id,))
    return redirect(url_for("auth.companies"))


@auth_bp.route("/companies/<int:company_id>/open", methods=["GET"])
@login_required
def open_company(company_id):
    _home()
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT name, address FROM erp.companies WHERE company_id = %s",
            (company_id,),
        )
        row = cur.fetchone()
    if not row:
        abort(404)
    name, address = row
    _record_auth(
        "company_opened",
        activity_service.STATUS_SUCCESS,
        user=current_user,
        detail=f"{name}, {address}",
    )
    answer = redirect(
        f"{address}/auth/super-admin?pass={make_pass(current_user.email, address)}"
    )
    answer.headers["Cache-Control"] = "no-store"
    return answer
