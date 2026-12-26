"""The materials list (asked 2026-12-12): everything one contractor's lots on
one day need, added up into one line per distinct Stock item and one per
distinct Warehouse Pool item, for the store to print. getMaterialsList reads
each lot's live Production Sheet and moves nothing.

A coloured row is a line in its colour, which the page prints as a matrix
column; each line also names its matrix row and the tag under its quantity
(folded by Color Master, as the Production Sheet folds them).
"""

from __future__ import annotations

import uuid
from datetime import date

import psycopg2.extras
import pytest

import database
from app.erp.services import roles_service

DAY = date(2031, 3, 14)


def _rpc(client, method, args=None, mutation=False):
    headers = {"X-Mutation-Id": str(uuid.uuid4())} if mutation else {}
    return client.post(
        f"/api/erp/rpc/{method}", json={"args": args or []}, headers=headers
    )


def _ok(resp) -> dict:
    body = resp.get_json()
    assert body["success"] is True, body["message"]
    return body


def _colour(client, name):
    _ok(_rpc(client, "saveColor", [{"name": name}], mutation=True))


def _item(client, name, size="", base_unit="Pcs"):
    _ok(
        _rpc(
            client,
            "saveItem",
            [{"itemName": name, "itemSize": size, "itemBaseUnit": base_unit}],
            mutation=True,
        )
    )


def _lot(app, contractor, components, *, day=DAY, status="Pending", custom=None):
    with app.app_context():
        with database.get_conn() as (_conn, cur):
            cur.execute(
                """
                INSERT INTO erp.production (production_date, qty, assigned_to, status, process_id,
                                            lot_number, output_item_name, components_consumed,
                                            custom_components)
                VALUES (%s, 10, %s, %s, 'PRC-MAT', %s, 'Painted Frame', %s, %s)
                RETURNING lot_number
                """,
                (
                    day,
                    contractor,
                    status,
                    f"LOT-MAT-{uuid.uuid4().hex[:8].upper()}",
                    psycopg2.extras.Json(components),
                    psycopg2.extras.Json(custom or []),
                ),
            )
            return cur.fetchone()[0]


def _component(name, qty, size="", source="ITEM", color_group="COMMON", **extra):
    return {
        "itemName": name,
        "size": size,
        "qty": qty,
        "unit": extra.pop("unit", ""),
        "sourceType": source,
        "colorGroup": color_group,
        **extra,
    }


def _list(client, contractor, day=DAY) -> dict:
    return _ok(_rpc(client, "getMaterialsList", [day.isoformat(), contractor]))["data"]


def _lines(section) -> dict:
    return {
        (x["itemName"], x["size"], x["color"], x["narration"]): (x["qty"], x["unit"])
        for x in section
    }


@pytest.fixture
def names():
    tag = uuid.uuid4().hex[:6]
    return {
        "contractor": f"Contractor {tag}",
        "seat": f"Seat-{tag}",
        "spoke": f"Spoke-{tag}",
        "frame": f"Painted Frame {tag}",
        "odd": f"Sticker-{tag}",
    }


def test_the_days_lots_for_the_contractor_are_added_up(erp_app, erp_client, names):
    n = names
    _item(erp_client, n["seat"], "20 inch")
    first = _lot(
        erp_app,
        n["contractor"],
        [
            _component(n["seat"], 10, "20 inch", unit="Pcs"),
            _component(n["frame"], 6, source="POOL", color_group="Red"),
            _component(n["frame"], 4, source="POOL", color_group="Blue"),
        ],
    )
    # The same contractor typed differently is the same contractor.
    second = _lot(
        erp_app,
        f"  {n['contractor'].upper()} ",
        [
            _component(n["seat"], 5, "20 inch", unit="Pcs"),
            _component(n["frame"], 3, source="POOL", color_group="Red"),
            # Draws on any colour: a line of its own, with no colour.
            _component(n["frame"], 2, source="POOL", color_group="COMMON"),
        ],
        status="In Progress",
    )
    # Not that day's, not that contractor's, cancelled: none of them count.
    _lot(
        erp_app,
        n["contractor"],
        [_component(n["seat"], 100, "20 inch")],
        day=date(2031, 3, 15),
    )
    _lot(erp_app, f"{n['contractor']} Two", [_component(n["seat"], 100, "20 inch")])
    _lot(
        erp_app,
        n["contractor"],
        [_component(n["seat"], 100, "20 inch")],
        status="Cancelled",
    )

    data = _list(erp_client, n["contractor"])

    assert [lot["lotNumber"] for lot in data["lots"]] == [first, second]
    assert data["date"] == "2031-03-14"
    assert _lines(data["stock"]) == {(n["seat"], "20 inch", "", ""): (15, "Pcs")}
    # The pool counts pieces, recorded with a unit or not.
    assert _lines(data["pool"]) == {
        (n["frame"], "", "", ""): (2, "Pcs"),
        (n["frame"], "", "Blue", ""): (4, "Pcs"),
        (n["frame"], "", "Red", ""): (9, "Pcs"),
    }
    assert data["other"] == []
    seat_line = data["stock"][0]
    assert seat_line["lots"] == [first, second]
    # A pool line draws on its own colour's bucket; COMMON on any.
    assert [(x["color"], x["bucket"]) for x in data["pool"]] == [
        ("", ""),
        ("Blue", "Blue"),
        ("Red", "Red"),
    ]


def test_a_pool_row_lists_under_the_bucket_it_draws_on(erp_app, erp_client, names):
    """A Blue mudguard fitted to a Purple lot draws on Blue (poolColor)."""
    n = names
    _lot(
        erp_app,
        n["contractor"],
        [
            _component(
                n["frame"], 5, source="POOL", color_group="Purple", poolColor="Blue"
            )
        ],
    )
    [line] = _list(erp_client, n["contractor"])["pool"]
    # In the lot's Purple column, drawn on (and tagged) Blue.
    assert (line["color"], line["bucket"], line["tag"], line["qty"]) == (
        "Purple",
        "Blue",
        "Blue",
        5,
    )


def test_a_saved_sheet_is_what_the_lot_needs(erp_app, erp_client, names):
    """The sheet the contractor is handed: its rows replace the recorded
    ones. A row the sheet added on its own is an Items Master item if Items
    Master has it, else a pool item if the pool knows it, else "other"."""
    n = names
    _item(erp_client, n["seat"], "20 inch")
    _item(erp_client, n["spoke"])
    with erp_app.app_context():
        with database.get_conn() as (_conn, cur):
            cur.execute(
                "INSERT INTO erp.warehouse_pool "
                "(output_item_name, process_id, produced_qty, consumed_qty, available_qty, color) "
                "VALUES (%s, 'PRC-MAT', 1, 0, 1, 'Red')",
                (n["frame"],),
            )
    _lot(
        erp_app,
        n["contractor"],
        [_component(n["seat"], 10, "20 inch", unit="Pcs")],
        custom=[
            {
                "itemName": n["seat"],
                "size": "20 inch",
                "colorGroup": "COMMON",
                "requiredQty": 12,
            },
            {
                "itemName": n["spoke"],
                "size": "",
                "colorGroup": "COMMON",
                "requiredQty": 36,
            },
            {
                "itemName": n["frame"],
                "size": "",
                "colorGroup": "Red",
                "requiredQty": 10,
            },
            {
                "itemName": n["odd"],
                "size": "",
                "colorGroup": "COMMON",
                "requiredQty": 3,
            },
        ],
    )

    data = _list(erp_client, n["contractor"])

    assert _lines(data["stock"]) == {
        (n["seat"], "20 inch", "", ""): (12, "Pcs"),
        (n["spoke"], "", "", ""): (36, "Pcs"),
    }
    assert _lines(data["pool"]) == {(n["frame"], "", "Red", ""): (10, "Pcs")}
    assert _lines(data["other"]) == {(n["odd"], "", "", ""): (3, "")}


def test_rows_in_other_units_are_added_in_the_base_unit(erp_app, erp_client, names):
    n = names
    tag = uuid.uuid4().hex[:6]
    dozen, kilo = f"Dozen-{tag}", f"Kilo-{tag}"
    for unit, family, factor in ((dozen, "Count", 12), (kilo, "Weight", 1000)):
        _ok(
            _rpc(
                erp_client,
                "saveUnit",
                [{"unitName": unit, "family": family, "factorToBase": factor}],
                mutation=True,
            )
        )
    _item(erp_client, n["seat"])
    _lot(
        erp_app,
        n["contractor"],
        [
            _component(n["seat"], 2, unit=dozen),  # 24 Pcs
            _component(n["seat"], 6, unit="Pcs"),
            # Weight to a count needs a weight per piece, which this item has
            # not got: it stays in its own unit rather than being added.
            _component(n["seat"], 1.5, unit=kilo),
        ],
    )
    assert sorted(
        (x["qty"], x["unit"]) for x in _list(erp_client, n["contractor"])["stock"]
    ) == [(1.5, kilo), (30, "Pcs")]


def test_a_pool_item_is_in_pieces_whatever_its_base_unit(erp_app, erp_client, names):
    n = names
    dozen = f"Dozen-{uuid.uuid4().hex[:6]}"
    unit = {"unitName": dozen, "family": "Count", "factorToBase": 12}
    _ok(_rpc(erp_client, "saveUnit", [unit], mutation=True))
    _item(erp_client, n["frame"], base_unit=dozen)
    _lot(
        erp_app,
        n["contractor"],
        [
            _component(n["frame"], 36, source="POOL", unit="Pcs"),
            _component(n["frame"], 2, source="POOL", unit=dozen),
            _component(n["frame"], 1, source="POOL"),
        ],
    )
    assert _lines(_list(erp_client, n["contractor"])["pool"]) == {
        (n["frame"], "", "", ""): (61, "Pcs")
    }


def test_a_different_specification_is_a_different_line(erp_app, erp_client, names):
    """Of an item Items Master does not know -- a pool item, whose
    specification is the lot's own."""
    n = names
    _lot(
        erp_app,
        n["contractor"],
        [
            _component(n["frame"], 36, source="POOL", narration="Zinc"),
            _component(n["frame"], 36, source="POOL", narration="Chrome"),
            _component(n["frame"], 36, source="POOL", narration="zinc"),
        ],
    )
    pool = _list(erp_client, n["contractor"])["pool"]
    assert [(x["narration"], x["qty"]) for x in pool] == [("Chrome", 36), ("Zinc", 72)]


def test_an_items_master_item_has_the_specification_items_master_gives_it(
    erp_app, erp_client, names
):
    """As the Production Sheet shows it. A lot keeps a copy from the day it
    was logged: lots from before the narration changed printed the old
    text, and the item as two lines (CRYSTA-RIM-PAPER---ORANGE, 3 Dec)."""
    n = names
    _ok(
        _rpc(
            erp_client,
            "saveItem",
            [{"itemName": n["spoke"], "itemSize": "26 inch", "itemNarration": "Zinc"}],
            mutation=True,
        )
    )
    _item(erp_client, n["seat"], "20 inch")  # no narration at all
    _lot(
        erp_app,
        n["contractor"],
        [
            _component(n["spoke"], 36, "26 inch", narration="Chrome (old)"),
            _component(n["seat"], 10, "20 inch", narration='LOVE MAHARAJA (8")'),
        ],
    )
    _lot(
        erp_app,
        n["contractor"],
        [
            _component(n["spoke"], 36, "26 inch"),
            _component(n["seat"], 5, "20 inch"),
        ],
    )
    assert _lines(_list(erp_client, n["contractor"])["stock"]) == {
        (n["seat"], "20 inch", "", ""): (15, "Pcs"),
        (n["spoke"], "26 inch", "", "Zinc"): (72, "Pcs"),
    }


def test_each_row_draws_on_its_own_bucket(erp_app, erp_client, names):
    """LOT-FTD024-0005 drew one mudguard from three buckets, every row
    COMMON: the list put all 20 on Red, the first row's bucket."""
    n = names
    _lot(
        erp_app,
        n["contractor"],
        [
            _component(n["frame"], 10, source="POOL", poolColor="Red"),
            _component(n["frame"], 5, source="POOL", poolColor="Orange"),
            _component(n["frame"], 5, source="POOL", poolColor="Blue"),
        ],
    )
    pool = _list(erp_client, n["contractor"])["pool"]
    assert [(x["bucket"], x["qty"]) for x in pool] == [
        ("Blue", 5),
        ("Orange", 5),
        ("Red", 10),
    ]


def test_a_checklist_row_borrows_from_its_own_component():
    """The second row of one item, size and colour (key "#2") is the second
    such component -- for the inspection's stock column and photo too."""
    from app.erp.services import inspection_service as service

    consumed = [
        _component("Mudguard", qty, source="POOL", poolColor=colour)
        for qty, colour in ((10, "Red"), (5, "Orange"), (5, "Blue"))
    ]
    rows = service.sheet_rows([], consumed)
    recorded = service._recorded_components(consumed)
    assert [r["key"] for r in rows] == ["mudguard||", "mudguard||#2", "mudguard||#3"]
    assert [service._component_for(recorded, r)["poolColor"] for r in rows] == [
        "Red",
        "Orange",
        "Blue",
    ]
    # A saved sheet with more such rows than the lot recorded borrows the first.
    extra = {"itemName": "Mudguard", "size": "", "color": "", "key": "mudguard||#4"}
    assert service._component_for(recorded, extra)["poolColor"] == "Red"


def test_lines_sort_by_item_then_size_as_numbers(erp_app, erp_client, names):
    n = names
    for size in ("8 inch", "20 inch", "12 inch"):
        _item(erp_client, n["seat"], size)
    _lot(
        erp_app,
        n["contractor"],
        [_component(n["seat"], 1, size) for size in ("20 inch", "8 inch", "12 inch")],
    )
    assert [x["size"] for x in _list(erp_client, n["contractor"])["stock"]] == [
        "8 inch",
        "12 inch",
        "20 inch",
    ]


def test_a_coloured_row_is_a_line_in_its_colour(erp_app, erp_client, names):
    """Not added into the item's other colours -- the page prints each
    colour in its own column -- while the same colour on two lots, in any
    case, adds up. A COMMON row stays a line of its own, for the list."""
    n = names
    _item(erp_client, n["seat"])
    first = _lot(
        erp_app,
        n["contractor"],
        [
            _component(n["seat"], 10, unit="Pcs", color_group="Blue-White"),
            _component(n["seat"], 8, unit="Pcs", color_group="Red-Black"),
            _component(n["seat"], 5, unit="Pcs"),
        ],
    )
    second = _lot(
        erp_app,
        n["contractor"],
        [_component(n["seat"], 2, unit="Pcs", color_group="BLUE-WHITE")],
    )
    stock = _list(erp_client, n["contractor"])["stock"]
    assert [
        (x["color"], x["qty"], x["row"], x["tag"], x["bucket"], x["lots"])
        for x in stock
    ] == [
        ("", 5, n["seat"], "", "", [first]),
        ("Blue-White", 12, n["seat"], "", "", [first, second]),
        ("Red-Black", 8, n["seat"], "", "", [first]),
    ]


def test_an_items_colour_variants_share_a_matrix_row(erp_app, erp_client, names):
    """As on the Production Sheet: a Flap in Ivory in the Blue column and in
    Ebony in the Red one print as one "Flap" row, tagged Ivory and Ebony --
    the words Color Master knows. A pool row is tagged with its bucket."""
    n = names
    tag = uuid.uuid4().hex[:6]
    ivory, ebony, flap = f"Ivory{tag}", f"Ebony{tag}", f"Flap{tag}"
    for colour in (ivory, ebony):
        _colour(erp_client, colour)
    _lot(
        erp_app,
        n["contractor"],
        [
            _component(f"{flap} {ivory}", 10, color_group="Blue"),
            _component(f"{flap} {ebony}", 10, color_group="Red"),
            _component(n["frame"], 10, source="POOL", color_group="Blue"),
            _component(
                n["frame"], 10, source="POOL", color_group="Red", poolColor="Purple"
            ),
        ],
    )
    data = _list(erp_client, n["contractor"])
    assert [(x["itemName"], x["color"], x["row"], x["tag"]) for x in data["stock"]] == [
        (f"{flap} {ivory}", "Blue", flap, ivory),
        (f"{flap} {ebony}", "Red", flap, ebony),
    ]
    assert [(x["color"], x["row"], x["tag"]) for x in data["pool"]] == [
        ("Blue", n["frame"], "Blue"),
        ("Red", n["frame"], "Purple"),
    ]


def test_variants_keep_their_own_rows_when_one_colour_holds_both(
    erp_app, erp_client, names
):
    """Folded, the Blue column would hold two different flaps in one cell:
    each item keeps its own row instead, under its full name, untagged."""
    n = names
    tag = uuid.uuid4().hex[:6]
    ivory, ebony, flap = f"Ivory{tag}", f"Ebony{tag}", f"Flap{tag}"
    for colour in (ivory, ebony):
        _colour(erp_client, colour)
    _lot(
        erp_app,
        n["contractor"],
        [
            _component(f"{flap} {ivory}", 10, color_group="Blue"),
            _component(f"{flap} {ebony}", 4, color_group="Blue"),
            _component(f"{flap} {ebony}", 10, color_group="Red"),
        ],
    )
    stock = _list(erp_client, n["contractor"])["stock"]
    assert [(x["row"], x["color"], x["tag"]) for x in stock] == [
        (f"{flap} {ebony}", "Blue", ""),
        (f"{flap} {ebony}", "Red", ""),
        (f"{flap} {ivory}", "Blue", ""),
    ]


def test_no_lots_is_an_empty_list_not_an_error(erp_client, names):
    data = _list(erp_client, names["contractor"])
    assert data["lots"] == [] and data["stock"] == [] and data["pool"] == []
    assert data["contractor"] == names["contractor"]


@pytest.mark.parametrize(
    "args, message",
    [
        (["", "Someone"], "date"),
        (["2031-02-30", "Someone"], "date"),
        (["2031-03-14", " "], "contractor"),
    ],
)
def test_a_date_and_a_contractor_are_needed(erp_client, args, message):
    body = _rpc(erp_client, "getMaterialsList", args).get_json()
    assert body["success"] is False
    assert message in body["message"].lower()


def test_it_belongs_to_the_production_page():
    assert (
        roles_service.TAB_BY_SERVICE_MODULE["materials_list_service"] == "productionTab"
    )


@pytest.mark.parametrize(
    "name, expected",
    [
        ("Maharaja SEAT WHITE", "Maharaja SEAT"),
        ("Seat-Black", "Seat"),
        # A longer Color Master name goes first, and words between stay joined.
        ("Grip Sky Blue Long", "Grip Long"),
        ("Grip-Sky-Blue-Long", "Grip-Long"),
        # A point or a slash inside a figure stays: "2.80" is a tyre width.
        ("MEGWHEEL-2.80---BLUE", "MEGWHEEL-2.80"),
        ("Chain Cover 14/16 Blue", "Chain Cover 14/16"),
        # Nothing left is the name itself.
        ("White", "White"),
    ],
)
def test_colour_words_come_off_as_the_production_sheet_takes_them(name, expected):
    """materials_list_service._strip_colours is production.js's
    _stripAllColorTokens, in Python."""
    from app.erp.services import materials_list_service as service

    vocab = service._vocabulary(["White", "Black", "Sky Blue", "Blue"])
    assert service._strip_colours(name, vocab) == expected


def test_a_tag_is_what_the_row_label_does_not_say():
    """production.js's _cellItemTag."""
    from app.erp.services import materials_list_service as service

    assert service._cell_tag("Maharaja SEAT", "Maharaja SEAT WHITE") == "WHITE"
    assert service._cell_tag("Seat", "Seat-Sky-Blue") == "Sky-Blue"
    assert service._cell_tag("Seat", "Seat") == ""
