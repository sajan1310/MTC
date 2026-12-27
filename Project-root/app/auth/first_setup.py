"""The first visit to a new installation: whose it is, and who runs it.

One installation serves one company, with a database of its own, so what its
people can see ends there. Two accounts come first:

- the company's **administrator**, made on /auth/setup together with the
  company's details and logo. They approve or add everybody else;
- the provider's **super admin**, made on the server (scripts/super_admin.py),
  the only one, and the same person in every installation (companies.py).
  Nobody inside the company can make one, or change it, but its administrator
  sees it under Users, its sign-ins in the Activity Log, and is told of it on
  the setup page.

Whoever answers the setup page runs the company, and a new server is on the
network before its owner has opened it. So the form asks for a code only the
server's operator can see: deploy/install.sh prints a link that carries it, as
does scripts/setup_link.py, and the log names it when the page is opened. The
code comes from SECRET_KEY, so every worker knows it and nothing is stored.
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

from ..erp.services import activity_service, company_settings_service

logger = logging.getLogger(__name__)

# What state() answers.
NEW = "new"  # nobody can sign in
AWAITED = "awaited"  # the super admin can; the company has not been set up
DONE = "done"

_done = False  # stays True once it was
_logged = False


class AccountRefused(ValueError):
    """The mistake is in the account, not in the company's details."""


def _state(cur) -> str:
    # Deactivated ones too: an installation that had an administrator is not
    # new. Nor is one whose super admin has entered the company's name.
    cur.execute(
        """
        SELECT EXISTS (SELECT 1 FROM users WHERE role = 'admin'),
               EXISTS (SELECT 1 FROM users WHERE role = 'super_admin'),
               EXISTS (SELECT 1 FROM erp.company_settings WHERE name <> '')
        """
    )
    administrator, super_admin, named = cur.fetchone()
    if administrator or (super_admin and named):
        return DONE
    return AWAITED if super_admin else NEW


def state() -> str:
    """DONE while the database cannot be asked: the sign-in page says more."""
    global _done
    if _done:
        return DONE
    try:
        with database.get_conn() as (_conn, cur):
            found = _state(cur)
    except (psycopg2.Error, ConnectionError):
        return DONE
    _done = found == DONE
    return found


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


def _make_account(cur, name, email, role, password_hash):
    """They may have signed up already and be waiting for an approval. None for
    a super admin's address, which nobody takes over from here."""
    cur.execute(
        """
        INSERT INTO users (name, email, role, password_hash)
        VALUES (%(name)s, %(email)s, %(role)s, %(password)s)
        ON CONFLICT (lower(email)) DO UPDATE SET
            role = EXCLUDED.role,
            name = CASE WHEN %(password)s IS NULL THEN users.name
                        ELSE EXCLUDED.name END,
            password_hash = CASE WHEN users.role = 'super_admin'
                                 THEN users.password_hash
                                 ELSE EXCLUDED.password_hash END,
            deleted_at = NULL, updated_at = NOW()
        WHERE users.role IS DISTINCT FROM 'super_admin'
           OR EXCLUDED.role = 'super_admin'
        RETURNING *
        """,
        {"name": name, "email": email, "role": role, "password": password_hash},
    )
    return cur.fetchone()


def set_up(details: dict, logo: str, name: str, email: str, password: str):
    """The company and its administrator, or neither. Returns the user's row, or
    None if somebody else finished first. Raises ValueError for what cannot be
    saved."""
    with database.get_conn(cursor_factory=psycopg2.extras.DictCursor) as (_conn, cur):
        # Two people with the link: the second waits here, and is told.
        cur.execute("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE")
        if _state(cur) == DONE:
            return None
        user = _make_account(
            cur, name, email, "admin", generate_password_hash(password)
        )
        if not user:
            raise AccountRefused(
                "This address belongs to the provider's account. Please use another."
            )
        company_settings_service.store_details(cur, details, user["user_id"])
        if logo:
            company_settings_service.store_picture(cur, logo, user["user_id"])
    return user


def add_super_admin(email: str, name: str, replace: bool = False):
    """From the server's command line only: no page or RPC method calls it.
    Returns the user's row.

    An account with that address may be there already, made by anybody: a
    sign-up does not prove whose the address is. So its password, and whoever
    is signed in with it, stop working, unless it was the super admin before.

    There is one super admin (migration 065). With `replace`, whoever was it
    becomes an ordinary user; without, AccountRefused says who it is."""
    with database.get_conn(cursor_factory=psycopg2.extras.DictCursor) as (_conn, cur):
        cur.execute("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE")
        cur.execute(
            "SELECT email FROM users WHERE role = 'super_admin'"
            " AND deleted_at IS NULL AND lower(email) <> %s ORDER BY user_id",
            (email,),
        )
        others = ", ".join(row["email"] for row in cur.fetchall())
        if others and not replace:
            raise AccountRefused(f"There is a super admin already: {others}.")
        cur.execute(
            "UPDATE users SET role = 'user', updated_at = NOW()"
            " WHERE role = 'super_admin' AND lower(email) <> %s",
            (email,),
        )
        user = _make_account(cur, name, email, "super_admin", None)
        # Migration 065 leaves it out where there were several.
        cur.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS users_one_super_admin ON users (role)"
            " WHERE role = 'super_admin' AND deleted_at IS NULL"
        )
        activity_service.record(
            category=activity_service.CATEGORY_AUTH,
            action="super_admin_added",
            status=activity_service.STATUS_SUCCESS,
            detail=f"Made on the server, in place of {others}"
            if others
            else "Made on the server",
            user_id=user["user_id"],
            user_email=email,
            user_role="super_admin",
            cur=cur,
        )
    return user
