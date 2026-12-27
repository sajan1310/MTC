"""A save and the mark that says it was made are stored together (DATA-003).

The mark -- the envelope in erp.rpc_mutations -- used to be written after the
save had committed, on another connection. When only that second write failed,
the id was released and the retry it invited saved again: one contractor
payment of 5,000 became two. The mark now belongs to the save's transaction.
"""

from __future__ import annotations

import uuid

import psycopg2
import pytest

import database
from app.erp import mutations
from app.erp.envelope import build_response
from app.erp.registry import RPC_METHODS


@pytest.fixture
def payment(erp_admin_client):
    """Post one contractor payment under one mutation id; count its rows."""
    name = f"Once {uuid.uuid4().hex[:8]}"
    mutation_id = str(uuid.uuid4())

    class Payment:
        id = mutation_id

        def post(self):
            return erp_admin_client.post(
                "/api/erp/rpc/recordContractorPayment",
                json={"args": [{"contractorName": name, "amount": 5000}]},
                headers={"X-Mutation-Id": mutation_id},
            )

        def rows(self):
            with database.get_conn() as (_conn, cur):
                cur.execute(
                    "SELECT count(*) FROM erp.contractor_payments"
                    " WHERE contractor_name = %s",
                    (name,),
                )
                return cur.fetchone()[0]

        def mark(self):
            with database.get_conn() as (_conn, cur):
                cur.execute(
                    "SELECT status, result FROM erp.rpc_mutations"
                    " WHERE mutation_id = %s",
                    (mutation_id,),
                )
                return cur.fetchone()

    yield Payment()

    with database.get_conn() as (_conn, cur):
        cur.execute(
            "DELETE FROM erp.contractor_payments WHERE contractor_name = %s", (name,)
        )
        cur.execute("DELETE FROM erp.contractors WHERE contractor_name = %s", (name,))
        cur.execute(
            "DELETE FROM erp.rpc_mutations WHERE mutation_id = %s", (mutation_id,)
        )


def _connection_lost(*_args, **_kwargs):
    raise psycopg2.OperationalError("connection lost")


def test_when_the_mark_cannot_be_written_nothing_is_saved(payment, monkeypatch):
    """THE regression test: this left one row, and the retry made it two."""
    with monkeypatch.context() as broken:
        broken.setattr(mutations, "complete", _connection_lost)
        with pytest.raises(psycopg2.OperationalError):
            payment.post()
    assert payment.rows() == 0

    retry = payment.post()
    assert retry.get_json()["success"] is True
    assert payment.rows() == 1

    again = payment.post()
    assert again.headers["X-Mutation-Replayed"] == "1"
    assert again.get_json() == retry.get_json()
    assert payment.rows() == 1


def test_the_mark_is_written_once_inside_the_save(payment, monkeypatch):
    calls = []
    real = mutations.complete

    def spy(mutation_id, result, cur=None):
        calls.append((database.connection_depth(), cur is not None))
        return real(mutation_id, result, cur)

    monkeypatch.setattr(mutations, "complete", spy)
    assert payment.post().get_json()["success"] is True
    assert calls == [(1, True)]
    assert payment.mark()[0] == "completed"


def test_a_commit_whose_answer_was_lost_is_still_known_to_be_saved(
    payment, monkeypatch
):
    """The server commits and the connection drops before it says so. The
    person sees an error; the retry must find the save, not the error."""
    real = database.get_conn
    dropped = []

    from contextlib import contextmanager

    @contextmanager
    def drops_after_the_save(*args, **kwargs):
        with real(*args, **kwargs) as pair:
            yield pair
        with real() as (_conn, cur):
            cur.execute(
                "SELECT 1 FROM erp.rpc_mutations"
                " WHERE mutation_id = %s AND status = 'completed'",
                (payment.id,),
            )
            saved = cur.fetchone()
        if saved and not dropped:
            dropped.append(True)
            raise psycopg2.OperationalError("server closed the connection")

    with monkeypatch.context() as flaky:
        flaky.setattr(database, "get_conn", drops_after_the_save)
        first = payment.post()
    assert dropped == [True]
    assert first.get_json()["success"] is False
    assert payment.rows() == 1

    retry = payment.post()
    assert retry.get_json()["success"] is True
    assert payment.rows() == 1


def test_a_refused_save_is_still_replayed_as_refused(erp_admin_client):
    mutation_id = str(uuid.uuid4())

    def post():
        return erp_admin_client.post(
            "/api/erp/rpc/recordContractorPayment",
            json={"args": [{"contractorName": "", "amount": 1}]},
            headers={"X-Mutation-Id": mutation_id},
        )

    first, second = post(), post()
    assert first.get_json()["message"] == "Contractor is required."
    assert second.headers["X-Mutation-Replayed"] == "1"
    assert second.get_json() == first.get_json()


def test_the_hook_is_for_the_named_function_only(erp_app):
    seen = []

    @database.transactional
    def inner(conn, cur):
        return "inner"

    @database.transactional
    def outer(conn, cur):
        return "outer"

    with erp_app.app_context():
        with database.before_commit(outer, lambda cur, result: seen.append(result)):
            inner()
            outer()
        outer()
    assert seen == ["outer"]


# Saves that are not one transaction, so their mark is written after them.
# Each stores the same thing when repeated: an audit or a backup already
# running is watched instead of started again, a finding's status and a photo
# note are set to what they already are, and a password that was changed no
# longer matches "current password".
NOT_ONE_TRANSACTION = {
    "runAudit",
    "setAuditFindingStatus",
    "triggerBackup",
    "noteInspectionPhoto",
    "changeMyPassword",
}


def test_every_other_save_is_one_transaction(erp_app, monkeypatch):
    """A new save that is not @transactional would quietly get the old gap
    back. Either give it one, or say here why saving twice does no harm."""

    def is_transactional(func):
        return func.__code__ is database.transactional(lambda: None).__code__

    plain = {
        name
        for name, spec in RPC_METHODS.items()
        if spec.mutation and not is_transactional(spec.func)
    }
    assert plain == NOT_ONE_TRANSACTION


def test_a_save_without_a_transaction_still_gets_its_mark(erp_admin_client):
    mutation_id = str(uuid.uuid4())
    response = erp_admin_client.post(
        "/api/erp/rpc/noteInspectionPhoto",
        json={"args": [1, "some row", "not_saved"]},
        headers={"X-Mutation-Id": mutation_id},
    )
    assert response.get_json() == build_response(True, {"event": "not_saved"}, "")
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT status FROM erp.rpc_mutations WHERE mutation_id = %s",
            (mutation_id,),
        )
        assert cur.fetchone()[0] == "completed"
