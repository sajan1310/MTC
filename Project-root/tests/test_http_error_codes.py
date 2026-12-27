"""A refusal keeps its own status code, in production too.

logging_config.log_errors registers a handler for Exception, in production
only. werkzeug's 400, 405, 413 and 415 are exceptions, so each was logged as
a crash and answered 500 "Internal server error". Tests run without that
handler and never saw it: the fixture here adds it.
"""

from __future__ import annotations

import logging

import pytest

import logging_config


@pytest.fixture
def production_like(app):
    logging_config.log_errors(app)

    @app.route("/api/crash-probe")
    def crash():
        raise KeyError("a real bug")

    app.config["PROPAGATE_EXCEPTIONS"] = False
    app.config["TESTING"] = False
    return app.test_client()


def test_a_wrong_method_is_405_and_names_the_right_one(production_like):
    response = production_like.get("/api/erp/rpc/getItemsData")
    assert response.status_code == 405
    assert "POST" in response.headers["Allow"]
    body = response.get_json()
    assert body["success"] is False
    assert body["message"] == body["error"] != ""


def test_a_body_that_is_not_json_is_415(production_like):
    response = production_like.post("/auth/api/login", data="email=x")
    assert response.status_code == 415


def test_malformed_json_is_400(production_like):
    response = production_like.post(
        "/auth/api/login", data="{not json", content_type="application/json"
    )
    assert response.status_code == 400
    assert response.get_json()["success"] is False


def test_a_body_over_the_limit_is_413(production_like):
    production_like.application.config["MAX_CONTENT_LENGTH"] = 1000
    response = production_like.post(
        "/auth/api/login", json={"email": "x" * 2000, "password": "x"}
    )
    assert response.status_code == 413


def test_a_page_navigation_gets_a_page_not_json(production_like):
    response = production_like.post("/erp/offline.html")
    assert response.status_code == 405
    assert response.mimetype == "text/html"


def test_the_handlers_with_their_own_answer_keep_it(production_like):
    response = production_like.get("/no-such-page")
    assert response.status_code == 404
    assert response.mimetype == "text/html"


def test_a_real_bug_is_still_500_logged_and_not_leaked(production_like, caplog):
    with caplog.at_level(logging.ERROR):
        response = production_like.get("/api/crash-probe")
    assert response.status_code == 500
    assert "a real bug" not in response.get_data(as_text=True)
    assert any("Unhandled exception" in r.getMessage() for r in caplog.records)


def test_a_refusal_is_not_logged_as_a_crash(production_like, caplog):
    with caplog.at_level(logging.ERROR):
        production_like.get("/api/erp/rpc/getItemsData")
    assert not [r for r in caplog.records if "Unhandled exception" in r.getMessage()]
