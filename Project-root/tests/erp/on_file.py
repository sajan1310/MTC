"""Items for the tests of returns, wastage notes and stock issues, which can
only name an item that is in Items Master."""

from __future__ import annotations

import uuid

import database


def item_on_file(client, prefix: str = "Item", size: str = "") -> str:
    """Adds an item to Items Master and returns its name, a new one each time."""
    name = f"{prefix}-{uuid.uuid4().hex[:8]}"
    body = client.post(
        "/api/erp/rpc/saveItem",
        json={"args": [{"itemName": name, "itemSize": size}]},
        headers={"X-Mutation-Id": str(uuid.uuid4())},
    ).get_json()
    assert body["success"] is True, body["message"]
    return name


def take_off_file(*names: str) -> None:
    """Leaves entries whose item is not in Items Master, as those saved before
    that was refused. The app won't delete an item that has entries."""
    with database.get_conn() as (_conn, cur):
        cur.execute(
            "UPDATE erp.items SET deleted_at = NOW() "
            "WHERE deleted_at IS NULL AND item_name = ANY(%s)",
            (list(names),),
        )
        assert cur.rowcount == len(names)
