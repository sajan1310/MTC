"""User model, and what a sign-in to an account holds."""

from __future__ import annotations

import hashlib

from flask_login import UserMixin


def credential_fingerprint(password_hash: str | None) -> str:
    """A short, non-reversible tag for the account's CURRENT credential.

    Changing the password changes the stored hash, which changes the tag.
    Werkzeug hashes are salted, so this holds even when someone "resets" to
    the same password. Whatever was issued with the old tag stops counting:

    - password-reset links (SEC-006): the tag is in the token, so a link is
      single-use without a token table -- see verify_reset_token() in
      app/auth/routes.py;
    - sign-ins: the tag is in User.get_id() below.
    """
    return hashlib.sha256((password_hash or "").encode("utf-8")).hexdigest()[:16]


def account_id_of(sign_in: str) -> str:
    """The account a sign-in (User.get_id()) belongs to."""
    return str(sign_in).partition(".")[0]


def sign_in_is_current(sign_in: str, account, session_tag: str | None = None) -> bool:
    """Whether the account's password is still the one this sign-in was made
    with. `account` is the row in `users`.

    A sign-in without a tag was made before sign-ins carried one, or while
    the account had no password. Refusing those would sign everybody out on
    the day of the update, and a Google account on the day it is given its
    first password -- on the factory network, where Google cannot be reached,
    for good. They stay valid until the password is next changed, which
    users.password_changed_at says.

    `session_tag` is where a session from before kept its tag: `cred_fp`.
    """
    tag = str(sign_in).partition(".")[2] or session_tag
    password_hash = account.get("password_hash")
    if tag:
        return tag == credential_fingerprint(password_hash)
    return not password_hash or account.get("password_changed_at") is None


class User(UserMixin):
    """Custom User class to hold user data from the database."""

    def __init__(self, user_data):
        self.id = user_data["user_id"]
        self.name = user_data["name"]
        self.email = user_data["email"]
        self.role = user_data["role"]
        self.profile_picture = user_data.get("profile_picture")
        self.company = user_data.get("company")
        self.mobile = user_data.get("mobile")
        # Whether this account can authenticate WITHOUT Google. A boolean, and
        # deliberately never the hash itself -- nothing outside auth needs the
        # hash, and it has no business travelling with the object that
        # templates render from.
        #
        # get_or_create_user() (app/utils.py) inserts name/email/role/
        # profile_picture only, so every account ever created through Google
        # sign-in has password_hash NULL. That is fine while the internet is
        # up and invisible until it is not: on the factory LAN, Google OAuth
        # cannot run at all (Google rejects private-IP redirect URIs), so an
        # account with no password has no way in whatsoever.
        password_hash = user_data.get("password_hash")
        self.has_password = bool(password_hash)
        self._password_tag = (
            credential_fingerprint(password_hash) if password_hash else ""
        )

    def get_id(self):
        """What a sign-in holds: required for Flask-Login, which keeps it in
        the session and in the "Remember me" cookie and hands it to
        load_user() (app/__init__.py) on every request.

        "7.<tag of the password>", or "7" for an account without a password.
        The tag is what lets a changed password end the account's sign-ins on
        every other device (sign_in_is_current() above). For the account's
        number itself, use `.id`.
        """
        return f"{self.id}.{self._password_tag}" if self._password_tag else str(self.id)

    def has_role(self, role: str) -> bool:
        """Check if user has specified role."""
        return self.role == role or self.role in ("admin", "super_admin")

    @property
    def is_admin(self) -> bool:
        """True for admin and super_admin -- the two roles every admin-only
        UI section/route treats as equivalent. super_admin is a strict
        superset of admin (see role_required in app/utils.py), so anything
        gated to admins must also work for super_admin."""
        return self.role in ("admin", "super_admin")

    @property
    def is_super_admin(self) -> bool:
        """Whoever provides the system. has_role() cannot say it: an admin
        passes that for every role."""
        return self.role == "super_admin"
