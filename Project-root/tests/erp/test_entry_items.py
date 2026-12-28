"""A return, a wastage note and a stock issue take a real item off the shelf.

Stock is kept per item and size. A line that names neither was saved with
"recorded successfully" and moved nothing: "Rim Stel", a size nobody makes, a
size left blank, or no name at all. And one dated before the item's last count
rightly moves nothing, but nothing said so.
"""

from __future__ import annotations

import uuid
from datetime import date, timedelta

import pytest

import database

from .lot_prefix import lot_prefix
from .on_file import item_on_file, take_off_file

TODAY = date.today()
EARLIER = TODAY - timedelta(days=3)


def _call(client, method, *args, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": list(args)}, headers=headers
    ).get_json()


def _ok(body):
    assert body["success"] is True, body["message"]
    return body


class Entry:
    """One of the three, saved with the same lines."""

    def __init__(self, kind):
        self.save, self.id_key, self.edit_key, self.listed, self.day = {
            "return": (
                "saveReturn",
                "returnNumber",
                "existingReturnNumber",
                "getReturnData",
                "returnDate",
            ),
            "wastage": (
                "saveWastage",
                "wastageId",
                "existingWastageId",
                "getWastageData",
                "date",
            ),
            "issue": (
                "saveIssueStock",
                "issueId",
                "existingIssueId",
                "getIssueData",
                "date",
            ),
        }[kind]

    def enter(self, client, *lines, day=TODAY, existing=None, **more):
        form = {
            "vendor": "Shree Traders",
            "issuedTo": "Fitter",
            self.day: day.isoformat(),
            "items": [
                {"qty": 2, "price": 5, "unit": "Pcs", "reason": "Bent", **line}
                for line in lines
            ],
            **more,
        }
        if existing:
            form[self.edit_key] = existing
        return _call(client, self.save, form, mutation=True)

    def names(self, client, number):
        rows = _call(client, self.listed)["data"]
        row = next((r for r in rows if r[self.id_key] == number), None)
        return row and [(i["name"], i["size"]) for i in row["items"]]


@pytest.fixture(params=["return", "wastage", "issue"])
def entry(request):
    return Entry(request.param)


def _stock(client, name, size=""):
    rows = _call(client, "getStockData")["data"]
    return next(
        r["currentStock"] for r in rows if (r["name"], r["size"]) == (name, size)
    )


def _sizes(client, *sizes):
    """One item in these sizes."""
    name = item_on_file(client, "Rim", sizes[0])
    for size in sizes[1:]:
        _ok(
            _call(
                client, "saveItem", {"itemName": name, "itemSize": size}, mutation=True
            )
        )
    return name


def test_an_item_that_is_not_on_file_is_refused(erp_client, entry):
    body = entry.enter(erp_client, {"name": "Rim Stel"})

    assert body["success"] is False
    assert '"Rim Stel" is not in Items Master' in body["message"]


def test_a_size_that_is_not_on_file_is_refused_with_those_that_are(erp_client, entry):
    name = _sizes(erp_client, "28", "24", "")

    wrong = entry.enter(erp_client, {"name": name, "size": "26"})
    assert wrong["success"] is False
    assert f'"{name}" has no size "26" in Items Master' in wrong["message"]
    assert "no size, 24, 28" in wrong["message"]


def test_a_size_left_out_is_asked_for(erp_client, entry):
    name = _sizes(erp_client, "24", "28")

    body = entry.enter(erp_client, {"name": name})

    assert body["success"] is False
    assert body["message"] == f'Choose the size of "{name}": 24, 28.'


def test_nothing_of_a_refused_entry_is_kept(erp_client, entry):
    good = item_on_file(erp_client)
    before = len(_call(erp_client, entry.listed)["data"])

    body = entry.enter(erp_client, {"name": good}, {"name": "Rim Stel"})

    assert body["success"] is False
    assert len(_call(erp_client, entry.listed)["data"]) == before
    assert _stock(erp_client, good) == 0


def test_spaces_and_capitals_do_not_make_it_another_item(erp_client, entry):
    name = _sizes(erp_client, "24 Inch")

    body = _ok(
        entry.enter(erp_client, {"name": f" {name.upper()} ", "size": " 24 inch "})
    )

    assert _stock(erp_client, name, "24 Inch") == -2
    assert "Note" not in body["message"]


def test_goods_made_here_are_pointed_to_the_pool(erp_client, entry):
    output = f"Painted Frame {uuid.uuid4().hex[:6]}"
    _ok(
        _call(
            erp_client,
            "saveProcess",
            {
                "processName": output,
                "lotPrefix": lot_prefix(),
                "outputItemName": output,
                "sequence": 1,
                "active": True,
                "components": [],
            },
            mutation=True,
        )
    )

    body = entry.enter(erp_client, {"name": output})

    assert body["success"] is False
    assert f'"{output}" is made here and kept in the Warehouse Pool' in body["message"]


def test_an_entry_from_before_the_check_can_still_be_corrected(erp_client, entry):
    """Its lines stay as they are; what is added to it is checked."""
    old = item_on_file(erp_client, "Never listed")
    number = _ok(entry.enter(erp_client, {"name": old}))["data"][entry.id_key]
    take_off_file(old)

    _ok(entry.enter(erp_client, {"name": old, "qty": 3}, existing=number))
    assert entry.names(erp_client, number) == [(old, "")]

    body = entry.enter(erp_client, {"name": old}, {"name": "Rim Stel"}, existing=number)
    assert body["success"] is False
    assert entry.names(erp_client, number) == [(old, "")]


def _count(client, name, qty, size=""):
    _ok(
        _call(
            client,
            "adjustStockManually",
            name,
            size,
            qty,
            "Counted",
            mutation=True,
        )
    )


def test_an_entry_dated_before_the_last_count_says_that_stock_stays(erp_client, entry):
    name = _sizes(erp_client, "24")
    _count(erp_client, name, 50, "24")

    body = _ok(entry.enter(erp_client, {"name": name, "size": "24"}, day=EARLIER))

    assert _stock(erp_client, name, "24") == 50
    assert (
        f"Note: This entry is dated {EARLIER:%d/%m/%Y}, from before a count: "
        f'"{name}" (24) was recounted on {TODAY:%d/%m/%Y}. What left before a count is '
        "already missing from it, so Items Stock does not change. If the date is "
        "wrong, edit the entry and correct it."
    ) in body["message"]


def test_counts_of_different_days_are_told_in_one_note(erp_client, entry):
    """An issue of 28/12/2026 was saved as 26/02/2026, and the message gave a
    paragraph for each count and not the date that was wrong."""
    first, second = item_on_file(erp_client, "Handle"), item_on_file(erp_client, "Tyre")
    counted = {first: TODAY - timedelta(days=2), second: TODAY}
    for name, day in counted.items():
        _count(erp_client, name, 50)
        with database.get_conn() as (conn, cur):
            cur.execute(
                "UPDATE erp.stock_adjustments SET created_at = %s WHERE item_name = %s",
                (day, name),
            )
            conn.commit()

    body = _ok(entry.enter(erp_client, {"name": first}, {"name": second}, day=EARLIER))

    assert body["message"].count("Note:") == 1
    assert (
        f"This entry is dated {EARLIER:%d/%m/%Y}, from before a count: "
        f'"{first}" was recounted on {counted[first]:%d/%m/%Y}; '
        f'"{second}" was recounted on {TODAY:%d/%m/%Y}.'
    ) in body["message"]

    # With the date put right, both come off the shelf.
    number = body["data"][entry.id_key]
    body = _ok(
        entry.enter(erp_client, {"name": first}, {"name": second}, existing=number)
    )
    assert "Note" not in body["message"]
    assert (_stock(erp_client, first), _stock(erp_client, second)) == (48, 48)


def test_a_year_typed_with_two_digits_is_refused(erp_client, entry):
    """A date box makes the year 0026 of "26" and calls it valid."""
    name = item_on_file(erp_client, "Rim")
    before = len(_call(erp_client, entry.listed)["data"])

    body = entry.enter(erp_client, {"name": name}, day=TODAY.replace(year=26, day=1))

    assert body["success"] is False
    assert f"/{TODAY:%m}/0026 has the wrong year" in body["message"]
    assert len(_call(erp_client, entry.listed)["data"]) == before


def test_only_the_counted_items_are_named(erp_client, entry):
    counted, other = item_on_file(erp_client, "Rim"), item_on_file(erp_client, "Tube")
    second = item_on_file(erp_client, "Spoke")
    _count(erp_client, counted, 50)
    _count(erp_client, second, 60)

    body = _ok(
        entry.enter(
            erp_client,
            {"name": counted},
            {"name": other},
            {"name": second},
            {"name": counted, "qty": 1},
            day=EARLIER,
        )
    )

    note = body["message"].split("Note: ", 1)[1]
    assert f'before a count: "{counted}", "{second}" were recounted on ' in note
    assert other not in note
    assert _stock(erp_client, other) == -2


def test_an_entry_after_the_count_says_nothing(erp_client, entry):
    name = item_on_file(erp_client, "Rim")
    _count(erp_client, name, 50)

    body = _ok(entry.enter(erp_client, {"name": name}))

    assert "Note" not in body["message"]
    assert _stock(erp_client, name) == 48


def test_a_return_line_without_an_item_is_refused(erp_client):
    good = item_on_file(erp_client)

    body = Entry("return").enter(erp_client, {"name": good}, {"name": "  "})

    assert body["success"] is False
    assert "row 2" in body["message"]
    assert _stock(erp_client, good) == 0


def test_a_bill_line_without_an_item_is_refused(erp_client):
    number = f"B-{uuid.uuid4().hex[:8]}"
    line = {"qty": 2, "price": 5, "unit": "Pcs"}

    body = _call(
        erp_client,
        "saveBill",
        {
            "vendor": "Shree Traders",
            "billNumber": number,
            "billDate": TODAY.isoformat(),
            "items": [{**line, "name": f"Rim {number}"}, {**line, "name": ""}],
        },
        mutation=True,
    )

    assert body["success"] is False
    assert "row 2" in body["message"]
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "SELECT count(*) FROM erp.bill_headers WHERE bill_number = %s", (number,)
        )
        assert cur.fetchone()[0] == 0
