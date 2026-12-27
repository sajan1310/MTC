"""A whole list is sent again only once something has been written.

Bills was ten megabytes of JSON on a year-ahead copy of the database and most
of a second of the server's time, and every visit to the page sent all of it,
though most visits found nothing new. See app/erp/unchanged.py.
"""

from __future__ import annotations

import os
import inspect
import uuid
from datetime import datetime
from zoneinfo import ZoneInfo

import psycopg2.extras
import pytest

import database
from app.erp import unchanged
from app.erp.registry import RPC_METHODS


def _ask(client, method, known=None):
    reply = client.post(f"/api/erp/rpc/{method}", json={"args": [], "known": known})
    assert reply.status_code == 200, reply.get_json()
    return reply.get_json(), reply.headers.get("X-Data-Version")


def _ask_twice(client, method="getItemsData"):
    """The list, its version, and the answer to asking again with it. Tried a
    few times: the version covers the whole database server, and autovacuum or
    another test run on it may write in between."""
    for _ in range(25):
        first, version = _ask(client, method)
        second, _ = _ask(client, method, known=version)
        if second.get("unchanged"):
            break
    return first, version, second


@pytest.fixture
def as_role(erp_app, erp_client, erp_test_user):
    """erp_client's own user, given another role for the test."""

    def _become(role):
        with erp_app.app_context(), database.get_conn() as (_conn, cur):
            cur.execute(
                "UPDATE users SET role = %s WHERE user_id = %s", (role, erp_test_user)
            )

    yield _become
    _become("user")


def test_a_list_nobody_has_changed_is_one_line(erp_client):
    first, version, second = _ask_twice(erp_client)
    assert first["success"]
    assert "data" in first
    assert version
    assert second.pop("at")
    assert second == {"success": True, "unchanged": True}


def test_a_write_anywhere_sends_it_again(erp_app, erp_client):
    _, version, second = _ask_twice(erp_client)
    assert second["unchanged"]
    # Not the table the list is about: nothing has to say what depends on what.
    with erp_app.app_context(), database.get_conn() as (_conn, cur):
        cur.execute(
            "INSERT INTO erp.app_settings (key, value) VALUES (%s, '')",
            (f"test-unchanged-{uuid.uuid4().hex[:8]}",),
        )
    again, new_version = _ask(erp_client, "getItemsData", known=version)
    assert "data" in again
    assert "unchanged" not in again
    assert new_version != version


def test_a_save_that_lands_while_the_list_is_read_is_not_missed(
    erp_app, erp_client, monkeypatch
):
    """The version is read first, so the list may hold more than its version
    says and never less."""
    spec = RPC_METHODS["getItemsData"]
    real = spec.func

    def read_then_save():
        result = real()
        with database.get_conn() as (_conn, cur):
            cur.execute(
                "INSERT INTO erp.app_settings (key, value) VALUES (%s, '')",
                (f"test-unchanged-{uuid.uuid4().hex[:8]}",),
            )
        return result

    monkeypatch.setitem(
        RPC_METHODS,
        "getItemsData",
        type(spec)(**{**vars(spec), "func": read_then_save}),
    )
    _, version = _ask(erp_client, "getItemsData")
    again, _ = _ask(erp_client, "getItemsData", known=version)
    assert "data" in again


class _StillDatabase:
    """One where nothing is written, so what else counts can be seen."""

    def __init__(self, **_):
        pass

    def __enter__(self):
        return None, self

    def __exit__(self, *_):
        return False

    def execute(self, *_):
        pass

    def fetchone(self):
        return "100:100:", "2026-12-27 04:00:00+05:30"


class _Someone:
    def __init__(self, user_id="7", role="admin"):
        self.id, self.role = user_id, role

    def get_id(self):
        return self.id


def test_one_persons_copy_is_not_anothers(monkeypatch):
    """What a role may see of prices is blanked on the way out."""
    monkeypatch.setattr(unchanged.database, "get_conn", _StillDatabase)
    monkeypatch.setattr(unchanged.time, "time", lambda: 0)
    versions = [
        unchanged.version(_Someone("7", "user"), None),
        unchanged.version(_Someone("7", "admin"), None),
        unchanged.version(_Someone("7", "admin"), "edit"),
        unchanged.version(_Someone("8", "admin"), "edit"),
    ]
    assert len(set(versions)) == 4
    assert unchanged.version(_Someone("8", "admin"), "edit") == versions[-1]


def test_servers_running_the_same_code_give_the_same_version(monkeypatch, tmp_path):
    """Whatever the dates of their files; and other code gives another."""
    versions = []
    for name, code, date in [("a", "x = 1", 1), ("b", "x = 1", 2), ("c", "x = 2", 2)]:
        module = tmp_path / name / "app" / "erp" / "unchanged.py"
        module.parent.mkdir(parents=True)
        module.write_text(code)
        os.utime(module, (date, date))
        monkeypatch.setattr(unchanged, "__file__", str(module))
        versions.append(unchanged._code_version())
    assert versions[0] == versions[1] != versions[2]


def test_nothing_is_kept_past_midnight(monkeypatch):
    """Several figures are "as of today"."""
    midnight = datetime(2026, 12, 28, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp()
    monkeypatch.setattr(unchanged.database, "get_conn", _StillDatabase)

    def version_at(moment):
        monkeypatch.setattr(unchanged.time, "time", lambda: moment)
        return unchanged.version(_Someone(), "edit")

    assert version_at(midnight - 1) == version_at(midnight - 599)
    assert version_at(midnight - 1) != version_at(midnight)
    assert version_at(midnight) == version_at(midnight + 599)


def test_the_list_is_sent_when_its_version_cannot_be_told(erp_client, monkeypatch):
    monkeypatch.setattr(unchanged, "version", lambda *_: None)
    body, version = _ask(erp_client, "getItemsData", known=None)
    assert "data" in body
    assert version is None


def test_other_reads_carry_no_version(erp_client):
    _, version = _ask(erp_client, "getColors")
    assert version is None


@pytest.mark.parametrize("method", sorted(unchanged.WHOLE_LISTS))
def test_a_listed_read_answers_from_the_database_alone(erp_client, as_role, method):
    """What earns a place in WHOLE_LISTS: nothing to ask it, no writing (which
    would change the version every time it was asked), and the same answer
    twice over the same data."""
    spec = RPC_METHODS[method]
    assert not spec.mutation
    arguments = inspect.signature(spec.func).parameters.values()
    assert all(a.default is not a.empty for a in arguments)

    as_role("admin")
    first, version, second = _ask_twice(erp_client, method)
    assert first["success"], first
    assert version
    assert second.get("unchanged"), second

    built_again, _ = _ask(erp_client, method)
    for body in (first, built_again):
        if isinstance(body["data"], dict):
            body["data"].pop("generatedAt", None)
    assert built_again == first


# ── The rows those lists are built from (database._DictCursor) ───────────

_ROWS = (
    "SELECT n, n * 1.5 AS half, 'x' AS name, NULL AS none, n AS name "
    "FROM generate_series(1, 5) AS n ORDER BY n"
)


@pytest.mark.parametrize(
    "read",
    [
        lambda cur: cur.fetchall(),
        lambda cur: [cur.fetchone(), cur.fetchone()],
        lambda cur: cur.fetchmany(3) + cur.fetchmany(3) + cur.fetchmany(3),
        lambda cur: cur.fetchmany(),
        lambda cur: list(cur),
        lambda cur: [next(cur), *cur.fetchall(), cur.fetchone()],
    ],
)
def test_rows_are_what_real_dict_cursor_gives(erp_app, read):
    with erp_app.app_context():
        with database.get_conn(cursor_factory=psycopg2.extras.RealDictCursor) as (
            conn,
            cur,
        ):
            cur.execute(_ROWS)
            rows = read(cur)
            assert type(rows[0]) is dict
            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as real:
                real.execute(_ROWS)
                expected = read(real)
    assert rows == expected
    assert list(rows[0]) == list(expected[0])
