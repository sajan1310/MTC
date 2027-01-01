"""A save made from an old copy of a record is refused.

A form is filled from a list loaded earlier, and sends the whole record back.
One clerk corrected a bill from 10 to 15; another, whose list was older, added
a remark and saved, and the quantity went back to 10 with "updated
successfully". Now the form sends back the version its list gave it, and the
save is refused when the record has changed since.
"""

from __future__ import annotations

import threading
import uuid

import pytest

from app.erp.services import bom_service, edit_guard

from .lot_prefix import lot_prefix
from .on_file import item_on_file


def _call(client, method, *args, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": list(args)}, headers=headers
    ).get_json()


def _saved(client, method, *args):
    body = _call(client, method, *args, mutation=True)
    assert body["success"] is True, body["message"]
    return body["data"]


def _name(prefix):
    return f"{prefix} {uuid.uuid4().hex[:8]}"


class Record:
    """One kind of record: how it is saved, listed, and changed."""

    def __init__(self, client, app):
        self.app = app
        self.create(client)

    # Extra arguments of the save and of the list (the recipes' token).
    token = ()
    # The field every test changes, in the form and in the list.
    field = said = "remarks"
    # Where a save hands back the record it wrote, if it does.
    fresh = None

    def edit(self, text, **more):
        return {**self.form, self.field: text, **more}

    def save(self, client, form):
        return _call(client, self.method, form, *self.token, mutation=True)

    def open(self, client):
        rows = _call(client, self.listed, *self.token)["data"]
        return next(r for r in rows if self.mine(r))

    def expect(self, opened):
        return {"expectedVersion": opened["version"]}


class Bill(Record):
    method, listed, fresh = "saveBill", "getBillData", "bill"

    def create(self, client):
        self.item = _name("Rim")
        self.form = {
            "billNumber": _name("B"),
            "vendor": _name("Vendor"),
            "billDate": "2026-12-01",
            "remarks": "",
            "items": [{"name": self.item, "qty": 10, "price": 95.5, "gstRatePct": 0}],
        }
        _saved(client, self.method, self.form)
        self.form["existingBillNumber"] = self.form["billNumber"]
        self.form["existingVendor"] = self.form["vendor"]

    def mine(self, row):
        return row["billNumber"] == self.form["billNumber"]


class PO(Record):
    method, listed, fresh = "savePO", "getPOData", "po"
    field = said = "poRemarks"

    def create(self, client):
        self.form = {
            "vendor": _name("Vendor"),
            "poDate": "2026-12-01",
            "items": [{"name": _name("Rim"), "qty": 10, "price": 95.5}],
        }
        self.number = _saved(client, self.method, self.form)["po"]["poNumber"]
        self.form["existingPoNumber"] = self.number

    def mine(self, row):
        return row["poNumber"] == self.number


class Return(Record):
    method, listed, fresh = "saveReturn", "getReturnData", "ret"

    def create(self, client):
        self.form = {
            "vendor": _name("Vendor"),
            "returnDate": "2026-12-01",
            "items": [{"name": item_on_file(client), "qty": 1, "price": 95.5}],
        }
        self.number = _saved(client, self.method, self.form)["returnNumber"]
        self.form["existingReturnNumber"] = self.number

    def mine(self, row):
        return row["returnNumber"] == self.number


class Wastage(Record):
    method, listed = "saveWastage", "getWastageData"

    def create(self, client):
        self.form = {
            "date": "2026-12-01",
            "items": [{"name": item_on_file(client), "qty": 1, "reason": "Bent"}],
        }
        self.number = _saved(client, self.method, self.form)["wastageId"]
        self.form["existingWastageId"] = self.number

    def mine(self, row):
        return row["wastageId"] == self.number


class Issue(Record):
    method, listed = "saveIssueStock", "getIssueData"

    def create(self, client):
        self.form = {
            "date": "2026-12-01",
            "issuedTo": "Fitter",
            "items": [{"name": item_on_file(client), "qty": 1, "rate": 5}],
        }
        self.number = _saved(client, self.method, self.form)["issueId"]
        self.form["existingIssueId"] = self.number

    def mine(self, row):
        return row["issueId"] == self.number


class Lot(Record):
    method, listed, fresh = "saveProduction", "getProductionData", "row"

    def create(self, client):
        self.process = Process(client, self.app)
        self.form = {
            "processId": self.process.id,
            "assignedTo": "Worker A",
            "qty": 5,
            "componentsConsumed": [
                {"itemName": _name("Raw"), "qty": 5, "sourceType": "ITEM"}
            ],
        }
        self.id = _saved(client, self.method, self.form)["row"]["rowIdx"]
        self.form["rowIdx"] = self.id

    def mine(self, row):
        return row["rowIdx"] == self.id


class Item(Record):
    method, listed, fresh = "saveItem", "getItemsData", "item"
    field, said = "itemRemarks", "remarks"

    def create(self, client):
        self.name, self.vendor = _name("Rim"), _name("Vendor")
        self.form = {
            "itemName": self.name,
            "vendors": [{"vendor": self.vendor, "rate": 95.5}],
        }
        _saved(client, self.method, self.form)
        self.form["originalName"] = self.name

    def mine(self, row):
        return row["name"] == self.name


class Client(Record):
    method, listed, fresh = "saveClient", "getClientsData", "client"

    def create(self, client):
        self.name = _name("Client")
        self.form = {"clientName": self.name, "contact": "98"}
        _saved(client, self.method, self.form)
        self.form["originalClientName"] = self.name

    def mine(self, row):
        return row["name"] == self.name


class Vendor(Record):
    method, listed = "saveVendor", "getVendorsData"

    def create(self, client):
        self.name = _name("Vendor")
        self.form = {"vendorName": self.name, "contact": "98"}
        _saved(client, self.method, self.form)
        self.form["originalVendorName"] = self.name

    def mine(self, row):
        return row["name"] == self.name


class Contractor(Record):
    method, listed = "saveContractor", "getContractorsData"

    def create(self, client):
        self.name = _name("Contractor")
        self.form = {"contractorName": self.name, "contact": "98"}
        _saved(client, self.method, self.form)
        self.form["originalContractorName"] = self.name

    def mine(self, row):
        return row["contractorName"] == self.name


class Process(Record):
    method, listed, fresh = "saveProcess", "getProcessData", "process"

    def create(self, client):
        self.form = {
            "processName": _name("Process"),
            "lotPrefix": lot_prefix(),
            "outputItemName": _name("Output"),
            "sequence": 1,
            "active": True,
            "components": [{"itemName": _name("Raw"), "qtyPerUnit": 1}],
            "colorLinks": [],
        }
        self.id = _saved(client, self.method, self.form)["processId"]
        self.form["processId"] = self.id

    def mine(self, row):
        return row["processId"] == self.id


class Recipe(Record):
    method, listed, fresh = "saveBOM", "getBOMData", "product"

    def create(self, client):
        with self.app.app_context():
            bom_service.set_bom_password("test-only-bom-password")
        opened = _call(client, "verifyBOMAccess", "test-only-bom-password")
        self.token = (opened["data"]["token"],)
        self.form = {
            "productName": _name("Bicycle"),
            "components": [{"itemName": _name("Rim"), "qtyPerProduct": 2, "rate": 95}],
            "additionalCosts": [{"description": "Packing", "rate": 12}],
        }
        self.id = _saved(client, self.method, self.form, *self.token)["productId"]
        self.form["productId"] = self.id

    def mine(self, row):
        return row["productId"] == self.id


class Order(Record):
    method, listed, fresh = "saveClientOrder", "getClientOrdersData", "order"
    field = said = "orderRemarks"

    def create(self, client):
        recipe = Recipe(client, self.app)
        self.form = {
            "clientName": _name("Client"),
            "status": "Estimate",
            "lines": [{"productId": recipe.id, "qty": 10}],
        }
        self.number = _saved(client, self.method, self.form)["orderNumber"]
        self.form["orderNumber"] = self.number

    def mine(self, row):
        return row["orderNumber"] == self.number


class Dispatch(Record):
    method, listed = "saveDispatch", "getDispatchData"

    def create(self, client):
        recipe = Recipe(client, self.app)
        process = Process(client, self.app)
        _saved(client, "saveProcess", process.edit("", isFinalStage=True))
        _saved(
            client,
            "saveProduction",
            {
                "processId": process.id,
                "productId": recipe.id,
                "assignedTo": "Worker A",
                "qty": 50,
                "status": "Completed",
                "componentsConsumed": [
                    {"itemName": _name("Raw"), "qty": 5, "sourceType": "ITEM"}
                ],
            },
        )
        self.form = {
            "clientName": _name("Client"),
            "lines": [
                {"productId": recipe.id, "productName": "Bicycle", "qty": 4, "rate": 9},
                {"productId": recipe.id, "productName": "Bicycle", "qty": 2, "rate": 8},
            ],
        }
        self.number = _saved(client, self.method, self.form)["dispatchNumber"]
        self.form["existingDispatchNumber"] = self.number

    def mine(self, row):
        return row["dispatchNumber"] == self.number


class PlanLine(Record):
    """The phone's form. The desktop's board sends one box at a time."""

    method, listed = "saveDispatchPlanLine", "getDispatchPlans"

    def create(self, client):
        made = Dispatch(client, self.app).form["lines"][0]["productId"]
        self.form = {
            "planDate": "2026-12-01",
            "clientName": _name("Client"),
            "productId": made,
            "productName": "Bicycle",
            "qty": 4,
            "rate": 9,
            "transport": "Tempo",
        }
        self.form["lineId"] = _saved(client, self.method, self.form)["lineId"]

    def mine(self, row):
        return row["lineId"] == self.form["lineId"]


KINDS = [
    Bill,
    PO,
    Return,
    Wastage,
    Issue,
    Dispatch,
    PlanLine,
    Lot,
    Item,
    Order,
    Client,
    Vendor,
    Contractor,
    Process,
    Recipe,
]


@pytest.mark.parametrize("kind", KINDS, ids=lambda k: k.__name__)
def test_a_save_over_someone_elses_change_is_refused(
    kind, erp_app, erp_client, erp_admin_client
):
    record = kind(erp_client, erp_app)
    opened = record.open(erp_client)

    theirs = record.edit("Theirs", **record.expect(record.open(erp_admin_client)))
    assert record.save(erp_admin_client, theirs)["success"] is True

    mine = record.edit("Mine", **record.expect(opened))
    refused = record.save(erp_client, mine)
    assert refused["success"] is False
    assert refused["data"] == {"recordChanged": True}
    assert "has changed since you opened it (last edited " in refused["message"]
    assert " by ERP Admin Test User)" in refused["message"]
    assert "Nothing was saved." in refused["message"]
    assert record.open(erp_client)[record.said] == "Theirs"

    # Opened again, it saves -- and again, from what that save handed back.
    again = record.edit("Mine", **record.expect(record.open(erp_client)))
    done = record.save(erp_client, again)
    assert done["success"] is True, done["message"]
    now = record.open(erp_client)
    assert now[record.said] == "Mine"
    if record.fresh:
        assert done["data"][record.fresh]["version"] == now["version"]


@pytest.mark.parametrize("kind", KINDS, ids=lambda k: k.__name__)
def test_a_form_that_sends_no_version_is_saved_as_before(
    kind, erp_app, erp_client, erp_admin_client
):
    """A phone still running the version before this one, and an edit it
    queued with no signal."""
    record = kind(erp_client, erp_app)
    assert record.save(erp_admin_client, record.edit("Theirs"))["success"] is True
    done = record.save(erp_client, record.edit("Mine"))
    assert done["success"] is True, done["message"]
    assert record.open(erp_client)[record.said] == "Mine"


@pytest.mark.parametrize("kind", KINDS, ids=lambda k: k.__name__)
def test_saving_it_as_it_is_changes_no_version(
    kind, erp_app, erp_client, erp_admin_client
):
    """Every save writes the lines again, under new ids. Somebody who only
    looked and pressed Save has changed nothing for anybody else."""
    record = kind(erp_client, erp_app)
    before = record.open(erp_client)
    unchanged = record.edit(before[record.said])
    assert record.save(erp_admin_client, unchanged)["success"] is True
    assert record.open(erp_client)["version"] == before["version"]


def test_dispatch_hands_back_the_version_of_what_it_wrote(erp_app, erp_client):
    record = Dispatch(erp_client, erp_app)
    done = record.save(erp_client, record.edit("Mine"))
    versions = {row["version"] for row in done["data"]["rows"]}
    assert versions == {record.open(erp_client)["version"]}


def test_a_change_to_the_lines_alone_counts(erp_app, erp_client, erp_admin_client):
    """An item renamed elsewhere writes no bill, only its lines. Saving the
    old name back would bring the old item to life again."""
    bill = Bill(erp_client, erp_app)
    opened = bill.open(erp_client)
    renamed = {"itemName": f"{bill.item} BK", "originalName": bill.item}
    _saved(erp_admin_client, "saveItem", renamed)

    refused = bill.save(erp_client, bill.edit("Mine", **bill.expect(opened)))
    assert refused["data"] == {"recordChanged": True}
    assert bill.open(erp_client)["items"][0]["name"] == f"{bill.item} BK"


def test_an_item_form_does_not_undo_a_rate_from_a_later_po(
    erp_app, erp_client, erp_admin_client
):
    item = Item(erp_client, erp_app)
    opened = item.open(erp_client)
    order = {
        "vendor": item.vendor,
        "items": [{"name": item.name, "qty": 5, "price": 120}],
    }
    _saved(erp_admin_client, "savePO", order)

    refused = item.save(erp_client, item.edit("Mine", **item.expect(opened)))
    assert refused["data"] == {"recordChanged": True}
    assert item.open(erp_client)["vendors"][0]["rate"] == 120


def test_a_photo_added_since_is_not_wiped_and_a_new_one_refuses_nothing(
    erp_app, erp_client, erp_admin_client
):
    """The form sends no photo for an item that had none, and that clears it.
    It returns a photo's address for one that had, and the server then keeps
    whichever photo is there."""
    photo = "data:image/png;base64,iVBORw0KGgo="
    item = Item(erp_client, erp_app)
    opened = item.open(erp_client)
    _saved(erp_admin_client, "saveItem", {**item.form, "itemImage": photo})
    refused = item.save(erp_client, item.edit("Mine", **item.expect(opened)))
    assert refused["data"] == {"recordChanged": True}

    opened = item.open(erp_client)
    assert opened["image"]
    newer = {**item.form, "itemImage": f"{photo[:-1]}g=="}
    _saved(erp_admin_client, "saveItem", newer)
    mine = item.edit("Mine", itemImage=opened["image"], **item.expect(opened))
    assert item.save(erp_client, mine)["success"] is True


def test_the_production_sheet_and_the_lot_form_do_not_get_in_each_others_way(
    erp_app, erp_client
):
    """The sheet is saved apart from the lot, by the same person, from the
    same list, and the lot form sends none of it."""
    lot = Lot(erp_client, erp_app)
    opened = lot.open(erp_client)
    parts = '[{"itemName": "Rim", "qty": 5}]'
    _saved(erp_client, "saveProductionSheet", lot.id, "", 5, parts, "Packed")
    assert lot.open(erp_client)["sheetRemarks"] == "Packed"
    assert lot.open(erp_client)["version"] == opened["version"]


def test_a_status_somebody_moved_on_is_not_put_back(
    erp_app, erp_client, erp_admin_client
):
    lot = Lot(erp_client, erp_app)
    opened = lot.open(erp_client)
    _saved(erp_admin_client, "updateProductionStatus", lot.id, 5, "In Progress")
    mine = lot.edit("Mine", status="Pending", **lot.expect(opened))
    assert lot.save(erp_client, mine)["data"] == {"recordChanged": True}
    assert lot.open(erp_client)["status"] == "In Progress"


def _tick_first_item(client, lot_id):
    item = _call(client, "getInspection", lot_id)["data"]["items"][0]
    _saved(
        client,
        "setInspectionCheck",
        lot_id,
        item["key"],
        "checked",
        item["fingerprint"],
    )


def test_an_inspection_begun_meanwhile_does_not_refuse_the_lot(
    erp_app, erp_client, erp_admin_client
):
    """The inspector's first tick moves the lot to In Progress. The lot form
    open at the time was refused, and refused again on every try
    (LOT-PJKI26-0013, six times on 2026-12-31)."""
    lot = Lot(erp_client, erp_app)
    opened = lot.open(erp_client)
    assert opened["status"] == "Pending"
    _tick_first_item(erp_admin_client, lot.id)
    assert lot.open(erp_client)["status"] == "In Progress"

    done = lot.save(
        erp_client, lot.edit("Mine", status="Pending", **lot.expect(opened))
    )
    assert done["success"] is True, done["message"]
    assert (
        "Its inspection began while you had it open, so it is In Progress."
        in (done["message"])
    )
    now = lot.open(erp_client)
    assert (now["remarks"], now["status"]) == ("Mine", "In Progress")
    assert done["data"]["row"]["version"] == now["version"]

    # Saved again from what that save handed back, there is nothing to say.
    again = lot.save(
        erp_client, lot.edit("Again", status="In Progress", **lot.expect(now))
    )
    assert again["success"] is True, again["message"]
    assert "inspection" not in again["message"]


def test_a_status_chosen_on_the_form_stands_over_the_inspection(
    erp_app, erp_client, erp_admin_client
):
    lot = Lot(erp_client, erp_app)
    opened = lot.open(erp_client)
    _tick_first_item(erp_admin_client, lot.id)
    done = lot.save(
        erp_client, lot.edit("Mine", status="Completed", **lot.expect(opened))
    )
    assert done["success"] is True, done["message"]
    assert "Its inspection began while you had it open." in done["message"]
    assert lot.open(erp_client)["status"] == "Completed"


@pytest.mark.parametrize("edited_first", [True, False])
def test_an_inspection_hides_no_other_change(
    erp_app, erp_client, erp_admin_client, edited_first
):
    lot = Lot(erp_client, erp_app)
    opened = lot.open(erp_client)
    if not edited_first:
        _tick_first_item(erp_admin_client, lot.id)
    theirs = lot.open(erp_admin_client)
    edit = lot.edit("Theirs", status=theirs["status"], **lot.expect(theirs))
    assert lot.save(erp_admin_client, edit)["success"] is True
    if edited_first:
        _tick_first_item(erp_admin_client, lot.id)

    mine = lot.edit("Mine", status="Pending", **lot.expect(opened))
    assert lot.save(erp_client, mine)["data"] == {"recordChanged": True}
    now = lot.open(erp_client)
    assert (now["remarks"], now["status"]) == ("Theirs", "In Progress")


def test_a_process_guards_the_components_its_form_read_as_it_opened(
    erp_app, erp_client, erp_admin_client
):
    """The list doesn't carry them, so they have a version of their own."""
    process = Process(erp_client, erp_app)
    listed = process.open(erp_client)
    read = _call(erp_client, "getProcessComponentsData", process.id)
    theirs = [*process.form["components"], {"itemName": _name("Nut"), "qtyPerUnit": 4}]
    _saved(erp_admin_client, "saveProcess", process.edit("", components=theirs))
    assert process.open(erp_client)["version"] == listed["version"]

    mine = process.edit("Mine", **process.expect(listed))
    refused = process.save(
        erp_client, {**mine, "expectedRecipeVersion": read["version"]}
    )
    assert refused["data"] == {"recordChanged": True}
    read = _call(erp_client, "getProcessComponentsData", process.id)
    assert [c["itemName"] for c in read["data"]] == [c["itemName"] for c in theirs]

    mine = {**mine, "components": theirs, "expectedRecipeVersion": read["version"]}
    assert process.save(erp_client, mine)["success"] is True


def test_a_linked_process_saved_as_it_is_changes_nothing_at_the_other_end(
    erp_app, erp_client
):
    ours, other = Process(erp_client, erp_app), Process(erp_client, erp_app)
    before = _call(erp_client, "getProcessComponentsData", ours.id)["version"]
    link = {"otherProcessId": ours.id, "myColor": "RED", "theirColor": "BLACK"}
    _saved(erp_client, "saveProcess", other.edit("", colorLinks=[link]))
    linked = _call(erp_client, "getProcessComponentsData", ours.id)["version"]
    assert linked != before

    _saved(erp_client, "saveProcess", other.edit("Same links", colorLinks=[link]))
    after = _call(erp_client, "getProcessComponentsData", ours.id)["version"]
    assert after == linked


def test_of_two_saves_at_once_one_is_refused(erp_app, erp_client, erp_admin_client):
    """Both forms opened on the same copy and saved in the same moment: the
    row's lock makes the second wait, and it then sees the first."""
    for _ in range(5):
        bill = Bill(erp_client, erp_app)
        opened = bill.open(erp_client)
        start = threading.Barrier(2, timeout=20)
        replies = {}

        def _save(client, text):
            form = bill.edit(text, **bill.expect(opened))
            start.wait()
            replies[text] = bill.save(client, form)

        threads = [
            threading.Thread(target=_save, args=(erp_client, "Mine")),
            threading.Thread(target=_save, args=(erp_admin_client, "Theirs")),
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=40)
        saved = [text for text, reply in replies.items() if reply["success"]]
        assert len(replies) == 2 and len(saved) == 1
        assert bill.open(erp_client)["remarks"] == saved[0]


def test_a_version_gives_no_price_away(erp_app):
    """It is made from prices too, and goes to people whose role hides them:
    without the app's secret it can't be worked out from a guessed price."""
    row = [{"id": 1, "price": 95}]
    with erp_app.app_context():
        erp_app.config["SECRET_KEY"] = "one secret"
        ours = edit_guard.versions(row, "id")
        assert edit_guard.versions(row, "id") == ours
        erp_app.config["SECRET_KEY"] = "another secret"
        assert edit_guard.versions(row, "id") != ours
