"""What every database session of this application is opened with."""

from __future__ import annotations

import database


def test_queries_are_not_compiled(erp_app):
    """jit=off (database.init_app). Postgres turns it on by itself, and then
    spent several times longer compiling the queries behind Purchase Orders
    and the dashboard than running them."""
    with database.get_conn() as (_conn, cur):
        cur.execute("SHOW jit")
        assert cur.fetchone()[0] == "off"
