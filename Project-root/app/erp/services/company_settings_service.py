"""Whose ERP this is: the company's name, address, contacts, GSTIN and logo.

They head every printed document and name the app itself, so company() is given
to every template (app/erp/__init__.py) and to both shells as window.COMPANY.

The logo came first, ported from Apps_Script/utils.js's
saveLogo/getLogo/clearLogo (wired from Script_Core.html's App.Logo).

Source stored the logo as a base64 data URL split across multiple
PropertiesService entries -- each property value is capped at ~9KB, too
small for a compressed logo data URL to fit in one, hence the client-side
chunking. Postgres has no such limit, so this is stored as a single TEXT
value in a singleton row (erp.company_settings, id always 1) -- the chunks
are simply joined back together here; chunking itself is not reproduced,
it was purely an Apps Script storage workaround, not a feature in its own
right.
"""

from __future__ import annotations

import base64
import binascii
import functools
import io
import logging
import re
from dataclasses import dataclass, fields

import psycopg2
import psycopg2.extras
from flask import g, url_for

import database
from .current_user import get_current_user_id
from ..envelope import build_response
from ..registry import rpc_method


logger = logging.getLogger(__name__)

# Never SVG: it is served to anybody, from the app's own address, and an SVG
# can carry a script.
_LOGO = re.compile(r"data:(image/(?:png|jpeg|webp|gif));base64,(.+)", re.S)
_GSTIN = re.compile(r"\d{2}[A-Z0-9]{13}")

# The icons under static/ made for the company that has a logo_file.
_ICON_FILES = {
    48: "erp/icons/favicon.ico",
    180: "erp/icons/apple-touch-icon.png",
    192: "erp/icons/icon-192.png",
    512: "erp/icons/icon-512.png",
}


@dataclass(frozen=True)
class Company:
    name: str = ""
    legal_name: str = ""
    address: str = ""
    phone: str = ""
    email: str = ""
    gstin: str = ""
    logo_file: str = ""
    has_logo: bool = False
    version: str = "0"  # changes with every save, for the logo's address

    @property
    def app_title(self) -> str:
        return f"{self.name} ERP" if self.name else "ERP"

    @property
    def initials(self) -> str:
        return "".join(word[0] for word in self.name.split()[:3]).upper()

    @property
    def details(self) -> dict[str, str]:
        """What the documents print, and the form edits."""
        return {name: getattr(self, name) for name in _DETAILS}

    @property
    def logo_url(self) -> str | None:
        """For the pages before signing in. None: they show the name."""
        if self.logo_file:
            return url_for("static", filename=self.logo_file)
        if self.has_logo:
            return url_for("erp.company_logo", v=self.version)
        return None

    def icon_url(self, size: int) -> str:
        if self.logo_file:
            return url_for("static", filename=_ICON_FILES[size])
        return url_for("erp.company_icon", size=size, v=self.version)


# The longest each may be, as in migration 064.
_DETAILS = {
    "name": 100,
    "legal_name": 100,
    "address": 300,
    "phone": 200,
    "email": 200,
    "gstin": 15,
}
_COLUMNS = ", ".join(
    f.name for f in fields(Company) if f.name not in ("has_logo", "version")
)

_last_seen = Company()


def company() -> Company:
    """Read once per request. While the database cannot be asked, as last seen:
    the sign-in page has to open then too."""
    global _last_seen
    if "company" not in g:
        try:
            with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
                _conn,
                cur,
            ):
                cur.execute(
                    f"""
                    SELECT {_COLUMNS}, logo_data_url IS NOT NULL AS has_logo,
                           (EXTRACT(EPOCH FROM updated_at) * 1000)::bigint::text
                               AS version
                    FROM erp.company_settings WHERE id = 1
                    """
                )
                row = cur.fetchone()
            _last_seen = Company(**row) if row else Company()
        except (psycopg2.Error, ConnectionError):
            logger.warning("[Company] details not read, using the last seen ones")
        g.company = _last_seen
    return g.company


def logo_image() -> tuple[bytes, str] | None:
    """The uploaded logo and its type."""
    with database.get_conn() as (_conn, cur):
        cur.execute("SELECT logo_data_url FROM erp.company_settings WHERE id = 1")
        row = cur.fetchone()
    found = _LOGO.fullmatch(row[0]) if row and row[0] else None
    if not found:
        return None
    try:
        return base64.b64decode(found[2], validate=True), found[1]
    except binascii.Error:
        return None


@functools.lru_cache(maxsize=8)
def draw_icon(size: int, initials: str, logo: bytes | None) -> bytes:
    """A square PNG for the home screen and the browser tab: the logo on white,
    or the company's initials. Phones cut it to a circle, so the middle 80 %
    holds everything."""
    from PIL import Image, ImageDraw, ImageFont, UnidentifiedImageError

    inner = round(size * 0.72)
    icon = Image.new("RGB", (size, size), "#0f172a")
    try:
        if not logo:
            raise UnidentifiedImageError
        with Image.open(io.BytesIO(logo)) as source:
            picture = source.convert("RGBA")
        scale = min(inner / picture.width, inner / picture.height)
        picture = picture.resize([max(1, round(side * scale)) for side in picture.size])
        icon.paste("#ffffff", (0, 0, size, size))
        corner = [(size - side) // 2 for side in picture.size]
        icon.paste(picture, corner, picture)
    except (OSError, ValueError, Image.DecompressionBombError):
        text = initials or "ERP"
        font = ImageFont.load_default(inner / (0.75 * max(2, len(text))))
        ImageDraw.Draw(icon).text(
            (size / 2, size / 2), text, fill="white", font=font, anchor="mm"
        )
    out = io.BytesIO()
    icon.save(out, "PNG")
    return out.getvalue()


@rpc_method("getCompany")
def get_company():
    return build_response(True, company().details)


def store_details(cur, details, user_id) -> dict[str, str]:
    """Raises ValueError, in words for the person who filled in the form."""
    values = {}
    for name, longest in _DETAILS.items():
        value = " ".join(str((details or {}).get(name) or "").split())
        if len(value) > longest:
            label = "GSTIN" if name == "gstin" else name.replace("_", " ").capitalize()
            raise ValueError(f"{label} can be {longest} characters at most.")
        values[name] = value
    values["gstin"] = values["gstin"].upper()
    if not values["name"]:
        raise ValueError("The company needs a name.")
    if values["gstin"] and not _GSTIN.fullmatch(values["gstin"]):
        raise ValueError(
            "A GSTIN is 15 letters and digits, and starts with the state's two digits."
        )

    columns = ", ".join(values)
    cur.execute(
        f"""
        INSERT INTO erp.company_settings (id, {columns}, updated_by)
        VALUES (1, {", ".join(["%s"] * len(values))}, %s)
        ON CONFLICT (id) DO UPDATE SET
            {", ".join(f"{name} = EXCLUDED.{name}" for name in values)},
            updated_at = NOW(),
            updated_by = EXCLUDED.updated_by
        """,
        (*values.values(), user_id),
    )
    return values


def store_logo(cur, data_url: str | None, user_id) -> None:
    """None: no logo."""
    cur.execute(
        """
        INSERT INTO erp.company_settings (id, logo_data_url, updated_by)
        VALUES (1, %s, %s)
        ON CONFLICT (id) DO UPDATE SET
            logo_data_url = EXCLUDED.logo_data_url,
            logo_file = '',
            updated_at = NOW(),
            updated_by = EXCLUDED.updated_by
        """,
        (data_url, user_id),
    )


def store_picture(cur, data_url: str, user_id) -> None:
    if not _LOGO.fullmatch(data_url):
        raise ValueError("The logo has to be a PNG, JPEG, WebP or GIF picture.")
    store_logo(cur, data_url, user_id)


@rpc_method("saveCompany", mutation=True, roles=frozenset({"admin"}))
@database.transactional
def save_company(conn, cur, details):
    return build_response(True, store_details(cur, details, get_current_user_id()))


@rpc_method("getLogo")
def get_logo():
    with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
        _conn,
        cur,
    ):
        cur.execute("SELECT logo_data_url FROM erp.company_settings WHERE id = 1")
        row = cur.fetchone()
    return build_response(True, row["logo_data_url"] if row else None)


@rpc_method("saveLogo", mutation=True, roles=frozenset({"admin"}))
@database.transactional
def save_logo(conn, cur, chunks):
    data_url = "".join(chunks or [])
    if not data_url:
        raise ValueError("No logo data received.")

    store_logo(cur, data_url, get_current_user_id())
    return build_response(True)


@rpc_method("clearLogo", mutation=True, roles=frozenset({"admin"}))
@database.transactional
def clear_logo(conn, cur):
    store_logo(cur, None, get_current_user_id())
    return build_response(True)
