"""The first visit to a new installation: whose it is, and who runs it.

Until an administrator exists nobody can approve anybody, so a new installation
used to need an UPDATE on the server before it could be used. Now the sign-in
page leads to /auth/setup, which takes the company's details and logo and the
first administrator's account together.

Whoever answers owns the installation, and a new server is on the network before
its owner has opened it. So the form asks for a code only the server's operator
can see: deploy/install.sh prints a link that carries it, as does
scripts/setup_link.py, and the log names it when the page is opened. The code
comes from SECRET_KEY, so every worker knows it and nothing is stored.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import re

import database
import psycopg2
import psycopg2.extras
from werkzeug.security import generate_password_hash

from ..erp.services import company_settings_service

logger = logging.getLogger(__name__)

_done = False  # stays True once an administrator was seen
_logged = False


def _administrator_exists(cur) -> bool:
    # Deactivated ones too: an installation that had an owner is not new.
    cur.execute(
        "SELECT EXISTS (SELECT 1 FROM users WHERE role IN ('admin', 'super_admin'))"
    )
    return cur.fetchone()[0]


def needed() -> bool:
    """While the database cannot be asked, no: the sign-in page says more."""
    global _done
    if not _done:
        try:
            with database.get_conn() as (_conn, cur):
                _done = _administrator_exists(cur)
        except (psycopg2.Error, ConnectionError):
            return False
    return not _done


def setup_code(secret_key: str) -> str:
    """60 bits, as XXXX-XXXX-XXXX in letters and digits that read alike to
    nobody (base32 has no 0, 1, 8 or 9)."""
    digest = hmac.new(secret_key.encode(), b"first-setup", hashlib.sha256).digest()
    code = base64.b32encode(digest).decode()[:12]
    return "-".join(re.findall("....", code))


def is_setup_code(typed: str, secret_key: str) -> bool:
    plain = re.sub(r"[^A-Z0-9]", "", str(typed or "").upper())
    return hmac.compare_digest(plain, setup_code(secret_key).replace("-", ""))


def log_code(secret_key: str) -> None:
    """For a host whose operator has the log but no shell."""
    global _logged
    if not _logged:
        _logged = True
        logger.warning(
            "[Setup] No administrator yet. The setup code is %s", setup_code(secret_key)
        )


def set_up(details: dict, logo: str, name: str, email: str, password: str):
    """The company and its first administrator, or neither. Returns the user's
    row, or None if somebody else finished first. Raises ValueError for details
    that cannot be saved."""
    with database.get_conn(cursor_factory=psycopg2.extras.DictCursor) as (_conn, cur):
        # Two people with the link: the second waits here, and is told.
        cur.execute("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE")
        if _administrator_exists(cur):
            return None
        # They may have signed up already and be waiting for an approval.
        cur.execute(
            """
            INSERT INTO users (name, email, role, password_hash)
            VALUES (%s, %s, 'super_admin', %s)
            ON CONFLICT (lower(email)) DO UPDATE SET
                name = EXCLUDED.name, role = EXCLUDED.role,
                password_hash = EXCLUDED.password_hash,
                deleted_at = NULL, updated_at = NOW()
            RETURNING *
            """,
            (name, email, generate_password_hash(password)),
        )
        user = cur.fetchone()
        company_settings_service.store_details(cur, details, user["user_id"])
        if logo:
            company_settings_service.store_picture(cur, logo, user["user_id"])
    return user
