"""ERP page routes: the desktop and mobile HTML shells, plus PDF export."""

from __future__ import annotations

import os
import re
import unicodedata
from datetime import date
from urllib.parse import quote

from flask import (
    Response,
    abort,
    current_app,
    g,
    jsonify,
    redirect,
    render_template,
    request,
    send_file,
    send_from_directory,
    url_for,
)
from flask_login import current_user, login_required
from flask_wtf.csrf import generate_csrf

from .. import limiter, user_or_address_key
from . import config_maps, erp_bp, minified
from .services import company_settings_service
from .services.financials import FINANCE_ROLES, may_save_prices, sees_financials
from .services.roles_service import get_role_permissions

# Cache-busting version for the shell's own JS/CSS, read from the service
# worker's CACHE_NAME so there is exactly one number to bump.
#
# Without it a deploy leaves every installed phone running NEW HTML against
# OLD JavaScript, for as long as the operator ignores the reload prompt. The
# two halves of the shell are cached differently and always have been:
# navigations are network-first (the HTML arrives immediately), while
# /static/erp/* is cache-first with no revalidation (the JavaScript does
# not). That mismatch is what made a good deploy look like four separate
# bugs -- an add-bill form that did nothing, missing charts, a missing
# threshold editor -- because the markup referenced a build the cached
# script had never heard of.
#
# Appending ?v=<n> makes the new HTML ask for a URL the old cache cannot
# satisfy, so it misses and goes to the network. mobile-sw.js precaches the
# same versioned URLs, so offline still works. The reload prompt stays: it
# is about swapping assets under a half-filled form, which is a different
# problem from serving the wrong ones.
_SW_CACHE_RE = re.compile(r"CACHE_NAME\s*=\s*['\"][a-z-]+-v(\d+)['\"]")


def _asset_version(filename: str, fallback: str) -> str:
    """The vN from a service worker's CACHE_NAME, or `fallback` if it cannot
    be read. Never raises: a missing or unreadable worker must not take the
    page down with it -- an un-busted URL is a stale asset, an exception here
    is a 500.
    """
    try:
        path = os.path.join(current_app.static_folder, "erp", filename)
        with open(path, encoding="utf-8") as fh:
            # The whole file, not a first-N-bytes window. CACHE_NAME sits
            # under a bump log that grows by a paragraph per release: it
            # passed 4 KB in mobile-sw.js and has been past it in sw.js for
            # a long time, and every byte beyond the window silently
            # returned the fallback -- so the page shipped `?v=0` and a
            # deploy paired new HTML with the old cached bundle. That is
            # the exact failure this version exists to prevent.
            match = _SW_CACHE_RE.search(fh.read())
        if match:
            return match.group(1)
    except OSError:
        pass
    return fallback


# The roles shown the Dashboard's figures, which is the same rule as every
# other rate, cost and amount (see services/financials.py). Every other role
# gets the page without them: nothing on the shell asks for getDashboardData or
# getMobileDashboard on their behalf, and both shells show a dash for money.
DASHBOARD_FIGURE_ROLES = FINANCE_ROLES


def _tab_levels_for(user):
    """None means unrestricted (every built-in role: user/admin/super_admin
    -- their pages are untouched). A custom role gets its {tab: level} map
    (any level at all, viewer included, counts as being able to open the
    page) -- empty if the role can't be resolved (e.g. deleted out from under
    an active session). This only controls what the two shells render; the
    real enforcement is app/erp/rpc.py's per-request gate (see
    roles_service.get_effective_tab_level), not this.
    """
    role = getattr(user, "role", None)
    if role in ("user", "admin", "super_admin"):
        return None
    permissions = get_role_permissions(role) if role else None
    return dict(permissions) if permissions else {}


def _sees_figures(user) -> bool:
    return getattr(user, "role", None) in DASHBOARD_FIGURE_ROLES


def _price_flags(user) -> dict:
    """What the shells do with money for this user: show amounts or a dash
    (sees_money), and offer the entries that carry prices (enters_prices).
    The Dashboard's figures stay Admin-only whatever a custom role holds."""
    role = getattr(user, "role", None)
    return {"sees_money": sees_financials(role), "enters_prices": may_save_prices(role)}


def _pending_approval_redirect():
    """None if the current user may proceed; a redirect response if they're
    a brand-new OAuth signup awaiting an admin's approval (see rpc.py's
    matching RPC-level block -- this is the page-level half, so a pending
    user sees the waiting page instead of the full app shell silently
    failing every API call it makes).
    """
    if getattr(current_user, "role", None) == "pending_approval":
        return redirect(url_for("erp.pending_approval"))
    return None


@erp_bp.route("/erp")
@login_required
def index():
    """Desktop ERP shell, or redirect to the mobile shell via ?ui=mobile."""
    pending = _pending_approval_redirect()
    if pending:
        return pending
    if request.args.get("ui") == "mobile":
        return redirect(url_for("erp.mobile"))
    return render_template(
        "erp/index.html",
        permitted_tabs=_tab_levels_for(current_user),
        sees_figures=_sees_figures(current_user),
        **_price_flags(current_user),
    )


@erp_bp.route("/erp/mobile")
@login_required
def mobile():
    """Mobile ERP shell."""
    pending = _pending_approval_redirect()
    if pending:
        return pending
    return render_template(
        "erp/mobile.html",
        asset_v=_asset_version("mobile-sw.js", "0"),
        tab_levels=_tab_levels_for(current_user),
        sees_figures=_sees_figures(current_user),
        app_version=config_maps.APP_VERSION,
        **_price_flags(current_user),
    )


@erp_bp.route("/erp/pending-approval")
@login_required
def pending_approval():
    """Waiting page for a new OAuth signup that hasn't been approved by an
    admin yet (app/utils.py's get_or_create_user default role). An already-
    approved user landing here by URL is bounced straight to the app --
    this route is a holding pen, not a real destination.
    """
    if getattr(current_user, "role", None) != "pending_approval":
        return redirect(url_for("erp.index"))
    return render_template("erp/pending_approval.html")


# A script or stylesheet of ours as the workers name it.
_SHELL_ASSET_RE = re.compile(r"/static/erp/([\w-]+\.(?:js|css))\b")


def _worker_script(filename: str):
    """A service worker, naming the copies the pages name (minified.py). The
    two have to agree: a worker keeps a file for a page that asks for it under
    the same address."""
    copies = current_app.config.get("MINIFIED_ASSETS")
    static_dir = os.path.join(current_app.static_folder, "erp")
    if not copies:
        return send_from_directory(
            static_dir, filename, mimetype="application/javascript"
        )
    with open(os.path.join(static_dir, filename), encoding="utf-8") as fh:
        script = _SHELL_ASSET_RE.sub(
            lambda m: (
                f"/static/erp/{minified.FOLDER}/{m[1]}" if m[1] in copies else m[0]
            ),
            fh.read(),
        )
    resp = Response(script, mimetype="application/javascript")
    resp.add_etag()
    return resp.make_conditional(request)


@erp_bp.route("/erp/sw.js")
def service_worker():
    """Service worker script, served at /erp/sw.js (not /static/erp/sw.js)
    so its default scope covers /erp/* -- a service worker's max scope is
    the directory of its own script URL unless the server sends a
    Service-Worker-Allowed header, and this route sidesteps needing that.

    Deliberately not @login_required: service workers and their install-
    time fetches carry no sensitive data, and gating this route would risk
    the browser's periodic background revalidation of the script hitting a
    login redirect instead of the JS file.
    """
    resp = _worker_script("sw.js")
    # Service workers should never be aggressively HTTP-cached -- the SW's
    # own versioned-cache-name update mechanism is what should govern when
    # clients pick up a new script, not a stale browser HTTP cache entry.
    resp.headers["Cache-Control"] = "no-cache"
    # Without this header, a SW served from /erp/sw.js can only register
    # scopes starting with "/erp/" (its own script directory) -- which
    # would exclude the bare "/erp" URL (no trailing slash) that /erp's
    # own route actually uses, defeating the offline-navigation fallback
    # on the one page it matters most for. This header explicitly raises
    # the max allowed scope so registration can use scope "/erp" exactly.
    resp.headers["Service-Worker-Allowed"] = "/erp"
    return resp


# ── The company's name and pictures ───────────────────────────────────────
# Open to anybody, like the sign-in page that shows them. Browsers fetch a
# manifest without cookies, and the home screen fetches the icons.


def _public(response: Response, kept_for: int) -> Response:
    g.same_for_everyone = True
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Cache-Control"] = f"public, max-age={kept_for}"
    return response


@erp_bp.route("/erp/company/logo")
def company_logo():
    found = company_settings_service.logo_image()
    if found is None:
        return Response(status=404)
    image, kind = found
    return _public(Response(image, mimetype=kind), 86400)


@erp_bp.route("/erp/company/icon-<int:size>.png")
def company_icon(size: int):
    if size not in (48, 180, 192, 512):
        return Response(status=404)
    found = company_settings_service.logo_image()
    company = company_settings_service.company()
    icon = company_settings_service.draw_icon(
        size, company.initials, found[0] if found else None
    )
    return _public(Response(icon, mimetype="image/png"), 86400)


def _manifest(suffix: str, start: str, **more) -> Response:
    company = company_settings_service.company()
    manifest = {
        "id": start,
        "name": f"{company.name} {suffix}".strip(),
        # Under the icon, where there is room for a word or two.
        "short_name": f"{company.initials} {suffix}".strip(),
        "start_url": start,
        "scope": start,
        "display": "standalone",
        **more,
        "icons": [
            {
                "src": company.icon_url(size),
                "sizes": f"{size}x{size}",
                "type": "image/png",
                "purpose": "any maskable",
            }
            for size in (192, 512)
        ],
    }
    response = jsonify(manifest)
    response.mimetype = "application/manifest+json"
    return _public(response, 3600)


@erp_bp.route("/erp/manifest.json")
def manifest():
    return _manifest(
        "ERP",
        "/erp",
        description="Procurement, inventory, production, dispatch, and client management.",
        orientation="any",
        background_color="#f4f7f6",
        theme_color="#0f172a",
    )


@erp_bp.route("/erp/mobile/manifest.json")
def mobile_manifest():
    return _manifest(
        "Mobile",
        "/erp/mobile",
        description="Log production lots, dispatches, returns, and stock checks from the shop floor.",
        orientation="portrait",
        background_color="#f3f5f6",
        theme_color="#14181c",
    )


@erp_bp.route("/erp/offline.html")
def offline():
    """Minimal offline fallback page the service worker serves from cache
    when a navigation request fails with no network. Not @login_required
    for the same reason as /erp/sw.js -- and because this page must still
    render for a session that expired while the device was offline.
    """
    return render_template("erp/offline.html")


@erp_bp.route("/erp/mobile/sw.js")
def mobile_service_worker():
    """Service worker for the mobile shell -- a separate, smaller script
    from /erp/sw.js (its own precache list: only mobile.js/mobile_styles.css/
    icons, never desktop's module bundle) since the mobile PWA is installed
    independently via its own manifest's start_url (/erp/mobile).
    Same routing rationale as /erp/sw.js: served at /erp/mobile/sw.js (not
    /static/erp/mobile-sw.js) so its default scope covers /erp/mobile/*.
    """
    resp = _worker_script("mobile-sw.js")
    resp.headers["Cache-Control"] = "no-cache"
    # Same reasoning as /erp/sw.js's Service-Worker-Allowed -- without it,
    # a SW at /erp/mobile/sw.js could only register scopes starting with
    # "/erp/mobile/" (its own script directory), excluding the bare
    # "/erp/mobile" URL (no trailing slash) that /erp/mobile's own route
    # actually uses.
    resp.headers["Service-Worker-Allowed"] = "/erp/mobile"
    return resp


@erp_bp.route("/erp/mobile/offline.html")
def mobile_offline():
    """Offline fallback page for the mobile shell, styled with the mobile
    design system (mobile_styles.css's workshop-floor palette) rather than
    reusing /erp/offline.html's desktop styling -- the installed mobile PWA
    should look like itself even when showing an error state.
    """
    return render_template("erp/mobile_offline.html")


def _attachment(response: Response, filename: str) -> Response:
    """Mark `response` as a download named `filename`, in any script.

    A header value must be Latin-1 on the wire: gunicorn refuses anything past
    U+00FF and answers 400 in place of the file. Production Sheets are named
    in the operator's own words, so one Gurmukhi, Devanagari or curly-quote
    character in an Output Item name made every Download and Share of that
    sheet fail -- reported to the user as "session expired". The name goes as
    RFC 6266 does it, the way Flask's own send_file does: an ASCII
    `filename` for old clients and the real one, UTF-8 percent-encoded, as
    `filename*`.
    """
    try:
        filename.encode("ascii")
    except UnicodeEncodeError:
        simple = unicodedata.normalize("NFKD", filename)
        simple = simple.encode("ascii", "ignore").decode("ascii").strip()
        # A name written wholly in another script leaves only its extension.
        stem, dot, ext = simple.rpartition(".")
        if not stem.strip(" ._-"):
            simple = f"Document.{ext}" if dot else "Document.pdf"
        names = {
            "filename": simple,
            "filename*": "UTF-8''" + quote(filename, safe="!#$&+-.^_`|~"),
        }
    else:
        names = {"filename": filename}
    response.headers.set("Content-Disposition", "attachment", **names)
    return response


def _awaiting_approval():
    """A 403 for an account not yet approved, else None.

    The page routes send such a user to the waiting page and the RPC layer
    refuses them; these two endpoints did neither, so a signup nobody had
    approved could still keep a worker busy rendering.
    """
    if getattr(current_user, "role", None) != "pending_approval":
        return None
    return jsonify(
        {
            "success": False,
            "message": "Your account is waiting for an administrator's "
            "approval, so it cannot make PDFs yet.",
        }
    ), 403


# ── Photos: limited per person, not per address ──────────────────────────
#
# These two routes had no limit of their own, so the limiter's default
# applied, then 50 an hour and 200 a day per route per client ADDRESS.
# Behind Tailscale every user arrives as 127.0.0.1, so the whole factory
# shared 50 photo fetches an hour -- on 2026-11-03 (10:33-10:42) inspection
# checklists got 429s instead of their photos. Lists now fetch every photo
# by its address (items_service._photo_link), which would reach that ceiling
# sooner still.
#
# A photo is one row read, which the browser then keeps for good, so it gets
# the RPC calls' per-user ceiling instead: it bounds a runaway loop, not
# normal work. An explicit limit replaces the defaults for the route.
def _photo_rate_limit() -> str:
    return current_app.config.get("RATELIMIT_PHOTO", "600 per minute")


@erp_bp.route("/erp/item-photo/<int:item_id>")
@limiter.limit(_photo_rate_limit, key_func=user_or_address_key)
@login_required
def item_photo(item_id):
    """One Items Master photo, as an image (see items_service.get_item_photo).

    Not an RPC method for the reason render_pdf is not: this returns bytes,
    and an <img> asks for it by address. Every signed-in, approved user may
    see a photo -- an inspector checks materials against them without
    needing the Items Master tab.

    The address carries ?v=<photo_version>; while that matches, the photo
    cannot change, so the browser keeps it for good. A stale or missing v
    is answered with revalidation instead, by ETag.
    """
    from .services import items_service

    if getattr(current_user, "role", None) == "pending_approval":
        return Response(status=403)
    return _photo_response(
        ("item", item_id),
        items_service.get_item_photo_version,
        items_service.get_item_photo,
    )


@erp_bp.route("/erp/pool-photo/<int:photo_id>")
@limiter.limit(_photo_rate_limit, key_func=user_or_address_key)
@login_required
def pool_photo(photo_id):
    """One Warehouse Pool item's photo (warehouse_service.get_pool_photo),
    on item_photo's terms: any signed-in, approved user, kept for good while
    ?v= matches."""
    from .services import warehouse_service

    if getattr(current_user, "role", None) == "pending_approval":
        return Response(status=403)
    return _photo_response(
        ("pool", photo_id),
        warehouse_service.get_pool_photo_version,
        warehouse_service.get_pool_photo,
    )


def _photo_response(key, version_of, load):
    """One photo, or with ?size=thumb the small copy lists show
    (items_service.photo_thumbnail).

    The version is read first, without the photo: a browser that already
    holds it is answered "304 Not Modified" from that small read, and only a
    browser that needs the bytes costs the photo's read. A response is the
    same for every signed-in user, so it leaves the session alone
    (app._SessionInterface): saving it added "Vary: Cookie", and the cookie
    changing with every click kept browsers from reusing what they held."""
    from .services import items_service

    g.same_for_everyone = True
    kind, photo_id = key
    version = version_of(photo_id)
    if version is None:
        return Response(status=404)
    thumb = request.args.get("size") == "thumb"

    def headers(response, version):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = (
            "private, max-age=31536000, immutable"
            if request.args.get("v") == version
            else "private, no-cache"
        )
        response.set_etag(f"{version}-thumb" if thumb else version)
        return response

    if request.if_none_match.contains(f"{version}-thumb" if thumb else version):
        return headers(Response(status=304), version)
    photo = load(photo_id)
    if photo is None:
        return Response(status=404)
    mimetype, payload, version = photo
    if thumb:
        mimetype, payload = items_service.photo_thumbnail(
            (kind, photo_id, version), mimetype, payload
        )
    return headers(Response(payload, mimetype=mimetype), version).make_conditional(
        request
    )


# ── A new token for a page whose session lapsed under it ─────────────────
#
# A phone keeps the app open for days, and a session lasts 24 hours
# (PERMANENT_SESSION_LIFETIME), so most mornings the token in the page
# belongs to a session that is gone. Every RPC was then turned away with 401
# "Your session has expired" -- ten in a row at 09:23 on 2026-11-06 -- although
# the remember-me cookie would have signed the user straight back in. Nothing
# gave it the chance: RPCs are POSTs, and CSRFProtect refuses them before
# Flask-Login reads the cookie. The only way out was reloading the app.
#
# This GET is that chance. A remembered user gets a new session and its
# token, which api.js puts into the page before repeating the call once. A
# user who really is signed out gets the same 401 as before. The route is
# under /api/ so that refusal is JSON (_client_wants_json), and it has a
# limit of its own: a page asks for one token, so ten times fewer than the
# default allows is still plenty.
def _session_token_rate_limit() -> str:
    return current_app.config.get("RATELIMIT_SESSION_TOKEN", "30 per minute")


@erp_bp.route("/api/erp/csrf-token")
@limiter.limit(_session_token_rate_limit, key_func=user_or_address_key)
@login_required
def fresh_csrf_token():
    response = jsonify(
        {
            "success": True,
            "data": {
                "csrfToken": generate_csrf(),
                # Whose session it is: a phone is shared, and neither a page
                # nor an entry made offline may go on in another person's name.
                "userId": str(current_user.id),
            },
        }
    )
    response.headers["Cache-Control"] = "no-store"
    return response


def _pdf_rate_limit() -> str:
    return current_app.config.get("RATELIMIT_PDF", "30 per minute")


@erp_bp.route("/erp/company/data", methods=["POST"])
@limiter.limit("10 per hour", key_func=user_or_address_key)
@login_required
def company_data():
    """Everything as one Excel file, for a super admin only. An ordinary form
    posts here, so the browser saves the file by itself."""
    from .services import activity_service, data_export

    def log(status, detail):
        activity_service.record(
            category=activity_service.CATEGORY_AUTH,
            action="download_all_data",
            status=status,
            detail=detail,
        )

    if not getattr(current_user, "is_super_admin", False):
        log(activity_service.STATUS_DENIED, "Only a super admin may")
        abort(403)
    book, rows = data_export.workbook()
    log(activity_service.STATUS_SUCCESS, f"{rows:,} rows")
    company = company_settings_service.company().name or "Company"
    name = re.sub(r'[\\/:*?"<>|]+', " ", company).strip()
    response = send_file(
        book,
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )
    response.headers["Cache-Control"] = "no-store"
    return _attachment(response, f"{name} data {date.today().isoformat()}.xlsx")


@erp_bp.route("/erp/render-pdf", methods=["POST"])
@limiter.limit(_pdf_rate_limit)
@login_required
def render_pdf():
    """Render one print-page fragment to a vector PDF.

    Backs the single "Download PDF" buttons. window.print() cannot hand back a
    file, so this is what makes Download actually download.

    Deliberately not an RPC method: /api/erp/rpc/<method> is a JSON envelope
    bridge and this returns binary. CSRF still applies -- CSRFProtect is global
    and this route is not exempt.

    Contract:
      request  {"html": "<div>...</div>", "landscape": false, "filename": "...",
                "density": "", "onePage": false}
      200      application/pdf
      400      bad input
      503      cannot render here; the client falls back to the print dialog
               and stops asking for the rest of the session.
    """
    from .services import pdf_render_service

    refused = _awaiting_approval()
    if refused:
        return refused

    payload = request.get_json(silent=True) or {}
    try:
        pdf = pdf_render_service.render_pdf(
            payload.get("html"),
            landscape=bool(payload.get("landscape")),
            density=str(payload.get("density") or ""),
            one_page=bool(payload.get("onePage")),
        )
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    except pdf_render_service.PdfRenderUnavailable as exc:
        current_app.logger.warning("[PDF] server rendering unavailable: %s", exc)
        return jsonify(
            {
                "success": False,
                "message": "Server-side PDF rendering is not available.",
            }
        ), 503
    except Exception:
        current_app.logger.exception("[PDF] render failed")
        return jsonify({"success": False, "message": "Failed to render PDF."}), 500

    name = pdf_render_service.safe_filename(payload.get("filename"), "Document")
    return _attachment(
        Response(
            pdf, mimetype="application/pdf", headers={"Cache-Control": "no-store"}
        ),
        name,
    )


@erp_bp.route("/erp/render-pdf-batch", methods=["POST"])
@limiter.limit(_pdf_rate_limit)
@login_required
def render_pdf_batch():
    """Render many documents into one ZIP of separately-named PDFs.

    This is the capability window.print() has no expression for: one dialog
    produces one document, so "these 40 challans as 40 named files" needs a
    renderer that returns bytes.

    One request for the whole batch rather than one per record -- the earlier
    version of this feature made N round trips and N renders for N records.

    Contract:
      request  {"documents": [{"filename": ..., "html": ..., "landscape": ...}],
                "zipName": "Purchase_Orders_190826.zip",
                "combineAs": "PO_261102_All_25.pdf",   (optional)
                "inParts": true}                       (optional)
      200      application/zip; with combineAs, one more entry last: every
               document in one PDF (Share's way past the browser's ten files)
      202      only with inParts: {"done": 38, "total": 200}. Not finished in
               the time one request may take; send the same request again and
               it goes on from there.
      400 / 503 as above.
    """
    from .services import pdf_render_service

    refused = _awaiting_approval()
    if refused:
        return refused

    payload = request.get_json(silent=True) or {}
    combine_as = payload.get("combineAs")
    try:
        blob, _names = pdf_render_service.render_batch(
            payload.get("documents"),
            combined_name=combine_as if isinstance(combine_as, str) else None,
            in_parts=payload.get("inParts") is True,
        )
    except pdf_render_service.BatchUnfinished as exc:
        return jsonify({"success": True, "done": exc.done, "total": exc.total}), 202
    except ValueError as exc:
        return jsonify({"success": False, "message": str(exc)}), 400
    except pdf_render_service.PdfRenderUnavailable as exc:
        current_app.logger.warning("[PDF] server rendering unavailable: %s", exc)
        return jsonify(
            {
                "success": False,
                "message": "Server-side PDF rendering is not available.",
            }
        ), 503
    except Exception:
        current_app.logger.exception("[PDF] batch render failed")
        return jsonify({"success": False, "message": "Failed to render PDFs."}), 500

    zip_name = pdf_render_service.safe_filename(
        payload.get("zipName", "Documents.zip"), "Documents"
    ).removesuffix(".pdf")
    if not zip_name.lower().endswith(".zip"):
        zip_name += ".zip"

    return _attachment(
        Response(
            blob, mimetype="application/zip", headers={"Cache-Control": "no-store"}
        ),
        zip_name,
    )
