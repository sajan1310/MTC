"""Two people saving at the same moment.

Each check of the form "is this number taken?" is passed by both, because
neither sees what the other hasn't stored yet. Two lots then shared one
number without a word. Where the database holds a unique rule, the second
save ended in "Something went wrong on our end", which says neither what to
do nor that nothing was lost.
"""

from __future__ import annotations

import dataclasses
import re
import threading
import time
import uuid
from datetime import date

import psycopg2.errors
import pytest

import database
from app.erp.registry import RPC_METHODS

from .on_file import item_on_file
from .test_concurrency import _connect
from .test_production_receipts import _component, _save_process

pytestmark = pytest.mark.integration

TODAY = date.today().isoformat()
PEOPLE = 6


def _name(prefix: str) -> str:
    return f"{prefix} {uuid.uuid4().hex[:8]}"


def _rpc(client, method, args) -> dict:
    return client.post(
        f"/api/erp/rpc/{method}",
        json={"args": args},
        headers={"X-Mutation-Id": str(uuid.uuid4())},
    ).get_json()


def _together(client, calls) -> list:
    """Every call at once, each from a browser of its own."""
    with client.session_transaction() as signed_in:
        session = dict(signed_in)
    barrier = threading.Barrier(len(calls))
    answers: list = [None] * len(calls)

    def press_save(n, call):
        mine = client.application.test_client()
        with mine.session_transaction() as own:
            own.update(session)
        barrier.wait()
        answers[n] = _rpc(mine, *call)

    threads = [
        threading.Thread(target=press_save, args=(n, call))
        for n, call in enumerate(calls)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    return answers


def _just_behind(client, statement, values, method, args) -> dict:
    """The answer to a save that meets another one half-way: what the other
    stores is not committed until this save is waiting for it."""
    other = _connect()
    try:
        with other.cursor() as cur:
            cur.execute(statement, values)
            answer: list = []
            save = threading.Thread(
                target=lambda: answer.append(_rpc(client, method, args))
            )
            save.start()
            deadline = time.monotonic() + 20
            waiting = 0
            while not waiting and save.is_alive() and time.monotonic() < deadline:
                cur.execute(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))"
                )
                waiting = cur.fetchone()[0]
        other.commit()
        save.join(30)
    finally:
        other.close()
    assert waiting, "the save never met the other one"
    return answer[0]


def test_lots_saved_together_get_a_number_each(erp_client):
    _payload, process_id = _save_process(erp_client)
    raw = item_on_file(erp_client, "Tube")
    form = {
        "processId": process_id,
        "qty": 1,
        "status": "Pending",
        "date": TODAY,
        "assignedTo": "Ravi",
        "componentsConsumed": [_component(raw, 1)],
    }

    answers = _together(erp_client, [("saveProduction", [form])] * PEOPLE)

    assert all(a["success"] for a in answers), answers
    numbers = [a["data"]["row"]["lotNumber"] for a in answers]
    assert len(set(numbers)) == PEOPLE, numbers
    assert sorted(int(re.search(r"\d+$", n).group()) for n in numbers) == list(
        range(1, PEOPLE + 1)
    )


@pytest.mark.parametrize("kind", ["return", "wastage", "issue"])
def test_documents_saved_together_get_a_number_each(erp_client, kind):
    line = {"name": item_on_file(erp_client), "size": "", "qty": 1, "unit": "Pcs"}
    method, form, number = {
        "return": (
            "saveReturn",
            {
                "vendor": _name("Vendor"),
                "returnDate": TODAY,
                "items": [{**line, "price": 1, "reason": "Bent"}],
            },
            "returnNumber",
        ),
        "wastage": (
            "saveWastage",
            {"date": TODAY, "items": [{**line, "reason": "Bent"}]},
            "wastageId",
        ),
        "issue": (
            "saveIssueStock",
            {"date": TODAY, "issuedTo": "Fitting", "items": [line]},
            "issueId",
        ),
    }[kind]

    answers = _together(erp_client, [(method, [form])] * PEOPLE)

    assert [a["message"] for a in answers if not a["success"]] == []
    assert len({a["data"][number] for a in answers}) == PEOPLE


def test_a_bill_number_someone_is_just_using_gets_its_reason(erp_client):
    vendor, number = _name("Vendor"), _name("B")
    line = {"name": item_on_file(erp_client), "size": "", "qty": 1, "unit": "Pcs"}

    body = _just_behind(
        erp_client,
        "INSERT INTO erp.bill_headers (bill_number, vendor, bill_date) VALUES (%s, %s, %s)",
        (number, vendor, TODAY),
        "saveBill",
        [
            {
                "vendor": vendor,
                "billNumber": number,
                "billDate": TODAY,
                "items": [{**line, "price": 1, "gst": 0, "poNumber": "DIRECT"}],
            }
        ],
    )

    assert body["success"] is False
    assert "already exists for vendor" in body["message"]


def test_an_item_someone_is_just_adding_gets_its_reason(erp_client):
    name = _name("Chain")
    body = _just_behind(
        erp_client,
        "INSERT INTO erp.items (item_name, size) VALUES (%s, '')",
        (name,),
        "saveItem",
        [{"itemName": name, "itemSize": ""}],
    )
    assert body["success"] is False
    assert body["message"] == f'Duplicate: "{name}" with size "" already exists.'


def test_a_new_vendor_someone_is_just_adding_does_not_stop_a_bill(erp_client):
    """A bill puts its vendor on file. That is no reason to refuse it."""
    vendor = _name("Vendor")
    line = {"name": item_on_file(erp_client), "size": "", "qty": 1, "unit": "Pcs"}
    form = {
        "vendor": vendor,
        "billNumber": _name("B"),
        "billDate": TODAY,
        "items": [{**line, "price": 1, "gst": 0, "poNumber": "DIRECT"}],
    }

    body = _just_behind(
        erp_client,
        "INSERT INTO erp.vendors (vendor_name) VALUES (%s)",
        (vendor,),
        "saveBill",
        [form],
    )

    assert body["success"] is True, body["message"]
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT (SELECT count(*) FROM erp.vendors WHERE vendor_name = %s), "
            "(SELECT count(*) FROM erp.bill_headers WHERE vendor = %s)",
            (vendor, vendor),
        )
        assert cur.fetchone() == (1, 1)


def test_a_save_that_stored_something_is_not_run_again(erp_client, monkeypatch):
    """Run twice, it would store that part twice."""
    ran = []

    def half_done(_form):
        ran.append(1)
        with database.get_conn() as (_conn, cur):
            cur.execute("SELECT 1")
        raise psycopg2.errors.UniqueViolation("ux_probe")

    spec = dataclasses.replace(RPC_METHODS["saveUnit"], func=half_done)
    monkeypatch.setitem(RPC_METHODS, "saveUnit", spec)

    body = _rpc(erp_client, "saveUnit", [{}])

    assert ran == [1]
    assert "Something went wrong on our end" in body["message"]
