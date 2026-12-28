"""OpenTelemetry (telemetry.py): off by default; what is sent; and what must
never be."""

from __future__ import annotations

import dataclasses
import json
import logging
import subprocess
import sys

import psycopg2
import psycopg2.extras
import pytest

import database
import logging_config
import telemetry
from app.erp.registry import RPC_METHODS


@pytest.fixture
def sent(erp_app, monkeypatch):
    """Telemetry on for this app, sending to memory. Calling it gives the
    spans so far, by name."""
    from opentelemetry.sdk.metrics.export import InMemoryMetricReader
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
        InMemorySpanExporter,
    )

    monkeypatch.setattr(telemetry, "_tracer", None)
    monkeypatch.setattr(telemetry, "_durations", None)
    spans, reader = InMemorySpanExporter(), InMemoryMetricReader()
    telemetry._send_to(SimpleSpanProcessor(spans), reader)
    monkeypatch.setattr(erp_app, "wsgi_app", erp_app.wsgi_app)  # put back after
    telemetry.watch(erp_app)

    class _Sent:
        metrics = reader

        def __call__(self, name=None):
            found = spans.get_finished_spans()
            return [s for s in found if name is None or s.name == name]

        def as_text(self):
            return "".join(s.to_json() for s in self())

    yield _Sent()
    from flask import request_started

    request_started.disconnect(telemetry._name_request, erp_app)


def test_off_by_default_and_then_not_even_imported():
    code = (
        "import sys, os; os.environ.pop('OTEL_EXPORTER_OTLP_ENDPOINT', None);"
        "import telemetry; telemetry.start(None);"
        "exec('with telemetry.span(\"x\"): pass'); telemetry.failed(ValueError());"
        "assert telemetry.trace_id() is None; assert telemetry.cursor(None) is None;"
        "assert not [m for m in sys.modules if m.startswith('opentelemetry')]"
    )
    subprocess.run([sys.executable, "-c", code], check=True, timeout=60)


def test_a_request_is_one_trace_with_its_statements_inside(erp_client, sent):
    reply = erp_client.post("/api/erp/rpc/getUnitsData", json={"args": []})
    assert reply.status_code == 200
    (request,) = sent("POST /api/erp/rpc/getUnitsData")
    assert request.attributes["http.response.status_code"] == 200
    assert request.attributes["http.route"] == "/api/erp/rpc/getUnitsData"
    assert request.attributes["mtc.request_id"] == reply.headers["X-Request-ID"]
    assert request.parent is None
    statements = [s for s in sent() if s is not request]
    assert "SELECT users" in {s.name for s in statements}
    assert {s.parent.span_id for s in statements} == {request.context.span_id}
    assert {s.context.trace_id for s in statements} == {request.context.trace_id}


def test_the_histogram_p95_is_read_from(erp_client, sent):
    for _ in range(3):
        erp_client.post("/api/erp/rpc/getUnitsData", json={"args": []})
    data = sent.metrics.get_metrics_data().resource_metrics[0]
    (metric,) = data.scope_metrics[0].metrics
    assert metric.name == "http.server.request.duration"
    assert metric.unit == "s"
    (point,) = metric.data.data_points
    assert point.count == 3
    assert dict(point.attributes) == {
        "http.request.method": "POST",
        "http.response.status_code": 200,
        "http.route": "/api/erp/rpc/getUnitsData",
    }
    assert 0.5 in point.explicit_bounds  # seconds, not the SDK's milliseconds
    assert data.resource.attributes["service.instance.id"]


def test_secrets_in_an_address_are_not_sent_or_logged(erp_client, sent, caplog):
    with caplog.at_level(logging.INFO):
        erp_client.get("/auth/reset-password/THE-TOKEN?next=THE-QUERY")
        erp_client.get("/auth/google/callback?code=THE-CODE&state=THE-STATE")
        erp_client.get("/no/such/THE-PATH")
        erp_client.post("/api/erp/rpc/THE-METHOD", json={"args": []})
    assert "THE-" not in sent.as_text()
    assert sent("GET /auth/reset-password/<token>")
    assert sent("POST /api/erp/rpc/<method>")
    assert "THE-TOKEN" not in caplog.text
    ended = [r.path for r in caplog.records if getattr(r, "event", "") == "request_end"]
    assert "/auth/reset-password/<token>" in ended


def test_no_value_of_a_statement_is_sent(erp_app, sent):
    with erp_app.app_context(), telemetry.span("a request"):
        for factory in (
            None,
            psycopg2.extras.RealDictCursor,
            psycopg2.extras.DictCursor,
        ):
            with database.get_conn(cursor_factory=factory) as (_conn, cur):
                cur.execute(
                    "SELECT %s AS a, 'O''SECRET' AS b, 471147114711 AS c", ("SECRET",)
                )
                assert cur.fetchone()[0 if factory is None else "a"] == "SECRET"
        with database.get_conn() as (_conn, cur):
            cur.execute("CREATE TEMP TABLE told (a text) ON COMMIT DROP")
            psycopg2.extras.execute_values(
                cur, "INSERT INTO told VALUES %s", [("SECRET",), ("SECRET",)]
            )
            cur.executemany("INSERT INTO told VALUES (%s)", [("SECRET",)])
            cur.execute("SELECT count(*) FROM told")
            assert cur.fetchone()[0] == 3
    text = sent.as_text()
    assert "SECRET" not in text
    # Longer than the digits of a time: 4711 was once found in 16:13:28.084711.
    assert "471147114711" not in text
    assert sent("bulk statement")
    assert sent("SELECT")[0].attributes["db.query.text"] == (
        "SELECT %s AS a, ? AS b, ? AS c"
    )


def test_a_bug_shows_although_the_reply_is_an_envelope(erp_client, sent, monkeypatch):
    def broken(*_args):
        with database.get_conn() as (_conn, cur):
            cur.execute("SELECT 'SECRET'::int")

    spec = dataclasses.replace(RPC_METHODS["getUnitsData"], func=broken)
    monkeypatch.setitem(RPC_METHODS, "getUnitsData", spec)
    erp_client.post("/api/erp/rpc/getUnitsData", json={"args": []})
    (request,) = sent("POST /api/erp/rpc/getUnitsData")
    assert request.status.status_code.name == "ERROR"
    assert request.attributes["error.type"] == "InvalidTextRepresentation"
    assert "SECRET" not in sent.as_text()


def test_health_checks_are_not_traced(erp_client, sent):
    assert erp_client.get("/health").status_code == 200
    assert not sent()  # and neither is what they ask the database


def test_the_log_leads_to_the_trace(erp_client, sent):
    lines = []

    class _Keep(logging.Handler):
        def emit(self, record):
            lines.append(json.loads(self.format(record)))

    handler = _Keep()
    handler.setFormatter(logging_config.JsonFormatter())
    handler.addFilter(logging_config.RequestIdFilter())
    logger = logging.getLogger()
    level = logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    try:
        erp_client.post("/api/erp/rpc/getUnitsData", json={"args": []})
    finally:
        logger.removeHandler(handler)
        logger.setLevel(level)
    (ended,) = [line for line in lines if line.get("event") == "request_end"]
    (request,) = sent("POST /api/erp/rpc/getUnitsData")
    assert ended["trace_id"] == f"{request.context.trace_id:032x}"


def test_a_broken_setup_does_not_stop_the_app(erp_app, monkeypatch):
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:9")
    monkeypatch.setattr(telemetry, "_tracer", None)

    def broken(*_args):
        raise ImportError("opentelemetry is not installed")

    monkeypatch.setattr(telemetry, "_send_to", broken)
    before = erp_app.wsgi_app
    telemetry.start(erp_app)
    assert erp_app.wsgi_app == before
