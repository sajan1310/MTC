"""The per-tab permission gate in the RPC dispatcher (TEST-001).

app/erp/rpc.py's custom-role gate is the real security boundary for every
role outside the four built-in ones: per request, it decides whether the
caller's role may reach the service module behind the method invoked, and
whether it may MUTATE through it. Those lines had no coverage at all --
which was the audit's testing finding in its sharpest form: the code
deciding who may do what was among the least verified code in the app.

Four behaviours are pinned here, because getting any of them backwards is a
silent privilege change rather than a visible bug:

  1. built-in roles skip the gate entirely
  2. a custom role with no grant for the tab is refused
  3. viewer/commenter may read but not mutate; editor may mutate
  4. a module absent from TAB_BY_SERVICE_MODULE belongs to no one page: every
     role reads from it, and only an Editor of a page that offers it saves

These log in for real (erp_app deliberately does NOT set LOGIN_DISABLED), so
each case exercises the whole path -- session -> load_user -> User.role ->
gate -- rather than a patched-in stand-in that could keep agreeing with a
gate that had stopped working.
"""

from __future__ import annotations

import dataclasses
import uuid

import psycopg2.extras
import pytest

import database
from app.erp.registry import RPC_METHODS, RpcSpec
from app.erp.services import roles_service


@pytest.fixture
def client_as(erp_app, request):
    """A logged-in client whose user holds `role`.

    Pass `permissions` to have a matching custom_roles row created first;
    omit it to hold a role name with no row behind it (a built-in role, or a
    role deleted out from under a live session). There is one super admin, so
    that role is the account every other test uses.
    """
    roles_created: list[str] = []
    users_created: list[int] = []

    def _make(role, permissions=None):
        if role == "super_admin":
            return request.getfixturevalue("erp_super_admin_client")
        suffix = uuid.uuid4().hex[:8]
        with erp_app.app_context():
            with database.get_conn() as (_conn, cur):
                if permissions is not None:
                    role = roles_service._slugify(f"Gate Role {suffix}")
                    cur.execute(
                        "INSERT INTO custom_roles (role_key, role_name, permissions) "
                        "VALUES (%s, %s, %s)",
                        (
                            role,
                            f"Gate Role {suffix}",
                            psycopg2.extras.Json(permissions),
                        ),
                    )
                    roles_created.append(role)
                cur.execute(
                    "INSERT INTO users (name, email, password_hash, role) "
                    "VALUES (%s, %s, %s, %s) RETURNING user_id",
                    (
                        f"Gate User {suffix}",
                        f"gate-{suffix}@example.invalid",
                        "not-a-real-hash",
                        role,
                    ),
                )
                users_created.append(cur.fetchone()[0])

        client = erp_app.test_client()
        with client.session_transaction() as sess:
            sess["_user_id"] = str(users_created[-1])
            sess["_fresh"] = True
        return client

    yield _make

    with erp_app.app_context():
        with database.get_conn() as (_conn, cur):
            if users_created:
                cur.execute(
                    "DELETE FROM users WHERE user_id = ANY(%s)", (users_created,)
                )
            if roles_created:
                cur.execute(
                    "DELETE FROM custom_roles WHERE role_key = ANY(%s)",
                    (roles_created,),
                )


def _read(client):
    """A read on the Stock tab (stock_service -> stockTab)."""
    return client.post("/api/erp/rpc/getStockData", json={"args": []})


def _mutate(client, mutation_id=None):
    """A mutation on the Stock tab."""
    return client.post(
        "/api/erp/rpc/updateThreshold",
        json={"args": ["NoSuchItem", "", 5]},
        headers={"X-Mutation-Id": mutation_id or str(uuid.uuid4())},
    )


def _forbidden(response):
    return (
        response.status_code == 403
        and "Not authorized" in response.get_json()["message"]
    )


# -- The map the gate depends on -----------------------------------------


def test_the_methods_under_test_map_to_the_tab_under_test():
    """If any of this drifts, every assertion below silently tests nothing."""
    assert RPC_METHODS["getStockData"].module == "stock_service"
    assert RPC_METHODS["getStockData"].mutation is False
    assert RPC_METHODS["updateThreshold"].module == "stock_service"
    assert RPC_METHODS["updateThreshold"].mutation is True
    assert RPC_METHODS["updateThreshold"].roles is None
    assert roles_service.TAB_BY_SERVICE_MODULE["stock_service"] == "stockTab"


# -- 1. Built-in roles bypass the gate -----------------------------------


@pytest.mark.parametrize("role", ["user", "admin", "super_admin"])
def test_builtin_roles_are_never_gated(client_as, role):
    """The custom-role system is additive. If the gate ever fired for these,
    every existing user's access would change silently."""
    assert _read(client_as(role)).status_code == 200


# -- 2. No grant for the tab ---------------------------------------------


def test_a_custom_role_without_the_tab_is_refused_a_read(client_as):
    # A DIFFERENT tab, and one whose page doesn't read stock: most pages do,
    # and may (roles_service.LOOKUPS_BY_TAB, pinned in test_financials.py).
    client = client_as(None, {"inspectionTab": "editor"})
    assert _forbidden(_read(client))


def test_a_custom_role_with_no_grants_at_all_is_refused(client_as):
    assert _forbidden(_read(client_as(None, {})))


def test_a_role_deleted_out_from_under_a_session_fails_closed(client_as):
    """get_effective_tab_level returns None for an unknown role. Failing OPEN
    here would turn a deleted role into unrestricted access."""
    assert _forbidden(_read(client_as("role-that-no-longer-exists")))


# -- 3. Read vs mutate ---------------------------------------------------


def test_viewer_may_read(client_as):
    assert _read(client_as(None, {"stockTab": "viewer"})).status_code == 200


def test_viewer_may_not_mutate(client_as):
    """THE line that had no coverage: `if spec.mutation and level != "editor"`."""
    assert _forbidden(_mutate(client_as(None, {"stockTab": "viewer"})))


def test_commenter_may_read_but_not_mutate(client_as):
    client = client_as(None, {"stockTab": "commenter"})
    assert _read(client).status_code == 200
    assert _forbidden(_mutate(client))


def test_editor_may_mutate(client_as):
    """Reaches the service, which then rejects the made-up item on its own
    terms -- a 200 domain failure, NOT a 403. That distinction is the point:
    the gate let it through."""
    response = _mutate(client_as(None, {"stockTab": "editor"}))
    assert response.status_code == 200
    body = response.get_json()
    assert body["success"] is False
    assert "not found in Stock" in body["message"]


def test_a_refused_mutation_never_claims_its_mutation_id(client_as):
    """403 lands before the claim, so the id is still usable afterwards.
    Otherwise a permission error would burn the id, and the client's retry --
    once actually granted access -- would replay a stored envelope for a call
    that never ran."""
    client = client_as(None, {"stockTab": "viewer"})
    mutation_id = str(uuid.uuid4())
    assert _mutate(client, mutation_id).status_code == 403
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT 1 FROM erp.rpc_mutations WHERE mutation_id = %s", (mutation_id,)
        )
        assert cur.fetchone() is None, "a refused call claimed a mutation id"


# -- 4. Cross-cutting modules --------------------------------------------


def test_a_module_outside_the_tab_map_stays_reachable(client_as):
    """units_service is deliberately absent from TAB_BY_SERVICE_MODULE -- it
    backs the Base Unit field on other tabs' forms, so gating it would break
    those forms for no security benefit."""
    assert "units_service" not in roles_service.TAB_BY_SERVICE_MODULE
    client = client_as(None, {"stockTab": "viewer"})
    assert (
        client.post("/api/erp/rpc/getUnitsData", json={"args": []}).status_code == 200
    )


# A save that belongs to no one page, with arguments that get through the gate
# and no further, and the pages whose Editors may make it.
LIST_PAGES = {"itemMaster", "productsTab"}
NOBODY = [f"No Such Entry {uuid.uuid4().hex[:8]}"]
SHARED = [
    ("saveUnit", [{"originalUnitName": NOBODY[0], "unitName": "x"}], LIST_PAGES),
    ("deleteUnit", NOBODY, LIST_PAGES),
    ("deleteUnitsBulk", [NOBODY], LIST_PAGES),
    ("saveModel", [{"originalName": NOBODY[0], "name": "x"}], LIST_PAGES),
    ("deleteModel", NOBODY, LIST_PAGES),
    ("deleteModelsBulk", [NOBODY], LIST_PAGES),
    ("saveProcessType", [{"originalName": NOBODY[0], "name": "x"}], LIST_PAGES),
    ("deleteProcessType", NOBODY, LIST_PAGES),
    ("deleteProcessTypesBulk", [NOBODY], LIST_PAGES),
    ("importProcessTypesFromProcessNames", [], LIST_PAGES),
    (
        "saveColor",
        [{"originalName": NOBODY[0], "name": "x"}],
        LIST_PAGES | {"productionTab"},
    ),
    ("deleteColor", NOBODY, LIST_PAGES | {"productionTab"}),
    ("deleteColorsBulk", [NOBODY], LIST_PAGES | {"productionTab"}),
]
SHARED_IDS = [method for method, _args, _pages in SHARED]
PAGES = [
    tab
    for tab, _label in roles_service.ASSIGNABLE_TABS
    if tab != roles_service.PRICES_GRANT
]


def _save(client, method, args):
    return client.post(
        f"/api/erp/rpc/{method}",
        json={"args": args},
        headers={"X-Mutation-Id": str(uuid.uuid4())},
    )


@pytest.fixture
def ran(monkeypatch):
    """The shared saves that got past the gate, none of which is really made:
    clearing the logo or importing process types would touch other tests'
    data."""
    calls = []
    for method in SHARED_IDS:
        spec = RPC_METHODS[method]
        monkeypatch.setitem(
            RPC_METHODS,
            method,
            dataclasses.replace(
                spec,
                func=lambda *args, _name=method: (
                    calls.append(_name) or {"success": True, "data": None}
                ),
            ),
        )
    return calls


def test_every_save_belongs_somewhere():
    """The gate can only ask about a level when it knows which pages a save is
    for. One it doesn't know is refused to every custom role, so a new one has
    to be given a place in roles_service.py: its module in
    TAB_BY_SERVICE_MODULE, or its name in SHARED_SAVES or OPEN_SAVES."""
    unplaced = sorted(
        spec.name
        for spec in RPC_METHODS.values()
        if spec.mutation
        and spec.roles is None
        and spec.module not in roles_service.TAB_BY_SERVICE_MODULE
        and spec.name not in roles_service.SHARED_SAVES
        and spec.name not in roles_service.OPEN_SAVES
    )
    assert unplaced == []


def test_every_shared_save_is_one_that_exists_and_is_tried_here():
    assert set(roles_service.SHARED_SAVES) == set(SHARED_IDS)
    for name in (*roles_service.SHARED_SAVES, *roles_service.OPEN_SAVES):
        assert RPC_METHODS[name].mutation, f"{name} saves nothing"
        assert RPC_METHODS[name].module not in roles_service.TAB_BY_SERVICE_MODULE, (
            f"{name} is already checked by its page"
        )
    for tabs in roles_service.SHARED_SAVES.values():
        assert tabs <= set(PAGES)


@pytest.mark.parametrize("level", ["viewer", "commenter"])
@pytest.mark.parametrize(("method", "args", "_pages"), SHARED, ids=SHARED_IDS)
def test_a_role_that_only_looks_cannot_change_a_shared_list(
    client_as, ran, method, args, _pages, level
):
    """Viewer or Commenter on every page there is, and still not one of them."""
    client = client_as(None, dict.fromkeys(PAGES, level))
    assert _forbidden(_save(client, method, args))
    assert ran == []


@pytest.mark.parametrize(("method", "args", "pages"), SHARED, ids=SHARED_IDS)
def test_an_editor_of_a_page_that_offers_the_list_can(
    client_as, ran, method, args, pages
):
    """Each page on its own, with every other page only looked at."""
    for page in PAGES:
        client = client_as(None, {**dict.fromkeys(PAGES, "viewer"), page: "editor"})
        response = _save(client, method, args)
        if page in pages:
            assert response.status_code == 200, page
        else:
            assert _forbidden(response), page
    assert ran == [method] * len(pages)


@pytest.mark.parametrize(("method", "args", "_pages"), SHARED, ids=SHARED_IDS)
@pytest.mark.parametrize("role", ["user", "admin", "super_admin"])
def test_the_built_in_roles_change_them_as_before(
    client_as, ran, method, args, _pages, role
):
    assert _save(client_as(role), method, args).status_code == 200
    assert ran == [method]


def test_a_shared_list_really_stays_as_it_was(client_as, erp_app):
    """Through the real services: a colour, and a role that may only look."""
    name = f"Gate Colour {uuid.uuid4().hex[:8]}"
    looker = client_as(None, dict.fromkeys(PAGES, "viewer"))
    editor = client_as(None, {"productsTab": "editor"})

    def colours(client):
        rows = client.post("/api/erp/rpc/getColors", json={"args": []}).get_json()
        return [row["name"] for row in rows["data"]]

    assert _save(editor, "saveColor", [{"name": name}]).get_json()["success"] is True
    try:
        for method, args in [
            ("saveColor", [{"originalName": name, "name": f"{name} renamed"}]),
            ("deleteColor", [name]),
            ("deleteColorsBulk", [[name]]),
        ]:
            assert _forbidden(_save(looker, method, args)), method
        assert name in colours(looker), "a role that only looks can still read it"
        assert _save(editor, "deleteColor", [name]).get_json()["success"] is True
        assert name not in colours(looker)
    finally:
        # Deleting keeps the row, which names the test's user.
        with erp_app.app_context(), database.get_conn() as (_conn, cur):
            cur.execute(
                "DELETE FROM erp.color_master WHERE name LIKE %s", (f"{name}%",)
            )


@pytest.mark.parametrize(
    "method", ["changeMyPassword", "updateEntityRemarks", "updateMyProfile"]
)
def test_a_role_with_no_pages_still_reaches_its_own_account(client_as, method):
    """A person's own profile and password, and the remarks save, which asks
    for the level itself. Bad arguments, so none of them saves anything."""
    response = _save(client_as(None, {}), method, ["", "", ""])
    assert response.status_code == 200
    assert response.get_json()["success"] is False


def test_a_save_nobody_has_placed_is_refused(client_as, monkeypatch):
    """Forgotten means closed, not open."""

    def new_save():
        raise AssertionError("a save with no place was run")

    monkeypatch.setitem(
        RPC_METHODS,
        "saveSomethingNew",
        RpcSpec(
            name="saveSomethingNew",
            func=new_save,
            mutation=True,
            module="something_service",
        ),
    )
    client = client_as(None, dict.fromkeys(PAGES, "editor"))
    assert _forbidden(_save(client, "saveSomethingNew", []))


# -- Ordering against the other two gates --------------------------------


def test_pending_approval_is_blocked_before_the_tab_gate(client_as):
    """pending_approval is refused unconditionally and earlier, with its own
    message -- it must never depend on a tab grant."""
    response = _read(client_as("pending_approval"))
    assert response.status_code == 403
    assert "awaiting admin approval" in response.get_json()["message"]


def test_a_custom_role_cannot_reach_an_admin_only_method(client_as):
    """RpcSpec.roles is checked BEFORE the tab gate. usersTab is not grantable
    to a custom role, but this pins the other half of that promise: even a
    role holding every tab it could possibly hold is still refused an
    admin-only method."""
    assert RPC_METHODS["getCustomRoles"].roles == frozenset({"admin"})
    client = client_as(None, {"stockTab": "editor", "usersTab": "editor"})
    assert _forbidden(client.post("/api/erp/rpc/getCustomRoles", json={"args": []}))
