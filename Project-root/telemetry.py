"""OpenTelemetry: where the time of a request went, across several servers.

Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (docs/SCALING.md), and then
nothing is imported and nothing runs. On one server scripts/request_times.py
and /metrics answer the same questions without another service to look after.

What is sent: a span per request, named by its route or RPC method, with a
span inside it for each database statement, PDF, mail and call to Google; and
the http.server.request.duration histogram, which p95 is read from.

What is never sent, because a tracing service is one more place it could leak
from: addresses as typed (a reset link carries its token, Google's callback a
code), the values of a statement, and the message of an error (Postgres quotes
the row). An error is sent as its type; the message is in the log, under the
same trace id.

The rest is OpenTelemetry's own settings: OTEL_EXPORTER_OTLP_HEADERS for a key,
OTEL_SERVICE_NAME, OTEL_TRACES_SAMPLER and so on.
"""

from __future__ import annotations

import logging
import os
import re
import socket
import time
import uuid
from contextlib import contextmanager
from functools import lru_cache

import psycopg2.extensions

# Asked every few seconds by machines; they would bury the requests of people.
_NOT_TRACED = ("/health", "/metrics")
_ROUTE = "mtc.route"

_tracer = None
_durations = None


def start(app) -> None:
    """Called by create_app(), so once in each gunicorn worker."""
    if not os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
        return
    try:
        if _tracer is None:
            # An export that hangs also holds up a worker that is stopping.
            os.environ.setdefault("OTEL_EXPORTER_OTLP_TIMEOUT", "3")
            from opentelemetry.exporter.otlp.proto.http.metric_exporter import (
                OTLPMetricExporter,
            )
            from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
                OTLPSpanExporter,
            )
            from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
            from opentelemetry.sdk.trace.export import BatchSpanProcessor

            for exporter in (OTLPSpanExporter, OTLPMetricExporter):
                log = logging.getLogger(exporter.__module__)
                log.setLevel(logging.ERROR)
                log.addFilter(_NowAndThen())
            _send_to(
                BatchSpanProcessor(OTLPSpanExporter()),
                PeriodicExportingMetricReader(OTLPMetricExporter()),
            )
    except Exception:  # noqa: BLE001 -- not a reason for the ERP to be down
        app.logger.exception("[Telemetry] could not start; running without it")
        return
    watch(app)
    app.logger.info("[Telemetry] sending traces and metrics")


class _NowAndThen(logging.Filter):
    """One line per ten minutes. While the collector is down, every worker
    has something to say about it every few seconds."""

    _next = 0.0

    def filter(self, record):
        now = time.monotonic()
        if now < self._next:
            return False
        self._next = now + 600
        return True


def _send_to(span_processor, metric_reader) -> None:
    global _tracer, _durations
    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider

    resource = Resource.create(
        {
            "service.name": os.environ.get("OTEL_SERVICE_NAME") or "mtc-erp",
            # Workers count separately; without this they overwrite each other.
            "service.instance.id": str(uuid.uuid4()),
            "host.name": socket.gethostname(),
        }
    )
    traces = TracerProvider(resource=resource)
    traces.add_span_processor(span_processor)
    metrics = MeterProvider(resource=resource, metric_readers=[metric_reader])
    _durations = metrics.get_meter("mtc").create_histogram(
        "http.server.request.duration",
        unit="s",
        description="Duration of HTTP server requests.",
        explicit_bucket_boundaries_advisory=[
            *(0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75),
            *(1, 2.5, 5, 7.5, 10, 30, 60),
        ],
    )
    _tracer = traces.get_tracer("mtc")


# ── Requests ─────────────────────────────────────────────────────────────


def watch(app) -> None:
    from flask import request_started

    request_started.connect(_name_request, app)
    app.wsgi_app = _traced(app.wsgi_app)


def _name_request(_app, **_extra) -> None:
    """The route as it is written in the code, before anything can answer."""
    from flask import request

    if request.url_rule is None:
        return
    route = request.url_rule.rule
    if request.endpoint == "erp_rpc.call":
        from app.erp.registry import RPC_METHODS

        # Only names that exist: anybody can post to any other.
        method = request.view_args["method"]
        if method in RPC_METHODS:
            route = route.replace("<method>", method)
    request.environ[_ROUTE] = route


def _traced(handle):
    from opentelemetry.context import Context
    from opentelemetry.trace import SpanKind, Status, StatusCode

    def wsgi(environ, start_response):
        if environ.get("PATH_INFO") in _NOT_TRACED:
            return handle(environ, start_response)
        method = environ.get("REQUEST_METHOD", "")
        if method not in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"):
            method = "_OTHER"
        about = {
            "http.request.method": method,
            # If nothing is answered, gunicorn answers this.
            "http.response.status_code": 500,
        }
        began = time.perf_counter()
        # Always a trace of its own: one named by the browser could be anything.
        with _tracer.start_as_current_span(
            method,
            context=Context(),
            kind=SpanKind.SERVER,
            record_exception=False,
            set_status_on_exception=False,
        ) as current:

            def answer(status, headers, *exc_info):
                about["http.response.status_code"] = int(status[:3])
                # The reference a user is shown with an error.
                for name, value in headers:
                    if name.lower() == "x-request-id":
                        current.set_attribute("mtc.request_id", value)
                return start_response(status, headers, *exc_info)

            try:
                return handle(environ, answer)
            finally:
                if _ROUTE in environ:
                    about["http.route"] = environ[_ROUTE]
                    current.update_name(f"{method} {environ[_ROUTE]}")
                current.set_attributes(about)
                if about["http.response.status_code"] >= 500:
                    current.set_status(Status(StatusCode.ERROR))
                _durations.record(time.perf_counter() - began, about)

    return wsgi


# ── What a request waits for ─────────────────────────────────────────────


def failed(error: BaseException) -> None:
    """Marks the current span as failed. The type only, never the message."""
    if _tracer is None:
        return
    from opentelemetry.trace import Status, StatusCode, get_current_span

    current = get_current_span()
    current.set_attribute("error.type", type(error).__qualname__)
    current.set_status(Status(StatusCode.ERROR))


@contextmanager
def span(name: str, *, inside: bool = False, **attributes):
    """`inside`: work of our own rather than a call to another system."""
    if _tracer is None:
        yield
        return
    from opentelemetry.trace import SpanKind

    with _tracer.start_as_current_span(
        name,
        kind=SpanKind.INTERNAL if inside else SpanKind.CLIENT,
        attributes={key.replace("__", "."): v for key, v in attributes.items()},
        record_exception=False,
        set_status_on_exception=False,
    ):
        try:
            yield
        except Exception as error:
            failed(error)
            raise


def trace_id() -> str | None:
    """For the log, so that a line leads to its trace and back."""
    if _tracer is None:
        return None
    from opentelemetry.trace import format_trace_id, get_current_span

    context = get_current_span().get_span_context()
    return format_trace_id(context.trace_id) if context.is_valid else None


_VALUE = re.compile(r"'(?:[^']|'')*'|\b\d+(?:\.\d+)?\b")
_TABLE = re.compile(r"\b(?:FROM|INTO|UPDATE)\s+([a-z_][\w.]*)", re.IGNORECASE)


@lru_cache(maxsize=2048)
def _describe(statement: str) -> tuple[str, str]:
    """("SELECT erp.items", the statement without values)."""
    text = " ".join(_VALUE.sub("?", statement).split())
    table = _TABLE.search(text)
    summary = text.split(" ", 1)[0].upper()
    if table:
        summary += f" {table.group(1)}"
    return summary, text[:2000]


@contextmanager
def _statement(statement):
    from opentelemetry.trace import get_current_span

    # Not those of a health check or of the schedulers, nor of a request that
    # was not chosen by the sampler.
    if not get_current_span().is_recording():
        yield
        return
    # Only a plain string still has its values apart from it. Bytes come from
    # execute_values(), which has written them in.
    if isinstance(statement, str):
        summary, text = _describe(statement)
        about = {"db__query__text": text}
    else:
        summary, about = "bulk statement", {}
    with span(summary, db__system__name="postgresql", **about):
        yield


def cursor(factory):
    """`factory` with a span around each statement (database.get_conn)."""
    return factory if _tracer is None else _traced_cursor(factory)


@lru_cache(maxsize=None)
def _traced_cursor(factory):
    class Traced(factory or psycopg2.extensions.cursor):
        def execute(self, query, vars=None):
            with _statement(query):
                return super().execute(query, vars)

        def executemany(self, query, vars_list):
            with _statement(query):
                return super().executemany(query, vars_list)

    return Traced
