# Running on several servers

One server is enough for one factory, and everything here is off until it is
switched on. This is for a customer with more users than one machine carries,
or one who cannot have the ERP down while a machine is replaced.

## Several copies on one machine

```bash
docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d
APP_COPIES=4 docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d
```

This starts two (or four) copies of the app behind HAProxy, on port 8000
(`PORT`). `.env` is the same as for one copy.

Copies that stop answering are left out within seconds, and requests go to the
others. With the database down, users are told so at once and stay signed in.

**A new version:** check it out, then `deploy/rolling-update.sh`. It replaces
one copy at a time while people go on working, and goes back to the previous
version by itself if a new copy does not become healthy.

## Several machines

Run the same image on each, behind any load balancer. What they need:

| Setting | Value |
| --- | --- |
| `MULTIPLE_SERVERS` | `true`. A large PDF batch is then kept in Redis between its requests, not on one server's disk. |
| `SECRET_KEY`, `BASE_URL`, `GOOGLE_*`, `MAIL_*` | The same on every server. A different `SECRET_KEY` signs people out at every other click. |
| `DATABASE_URL` | One PostgreSQL. |
| `RATELIMIT_STORAGE_URL` | One Redis. The limits count across all servers. |
| `BACKUP_DIR` | One folder that every server sees (NFS, for example). One of them makes the nightly backup, whichever comes first, and the health report looks for it here. |
| `PROXY_FIX` | `x_for=1,x_proto=1` behind one proxy; `x_for=2` if there is another in front of it. |
| `HEALTH_VITALS_SCOPE` | `local` where the address is public, so that `/health` says only healthy or not. |

And the load balancer:

- **Health check:** `GET /health`, expecting 200. It answers 503 when that server
  cannot reach the database.
- **Before stopping a server:** create an empty file `draining` beside `wsgi.py` in it
  (`docker exec <copy> touch draining`). `/health` then
  answers 503 while everything else goes on, so the load balancer sends new
  requests elsewhere. Wait two checks, then stop it with 45 seconds of grace.
- **Retries:** only when the connection was refused.
- **Timeouts:** 120 s.
- **Sticky sessions** are not needed, except during an update: they keep a page
  from getting its scripts from one version and its data from the other.

`deploy/haproxy.cfg` does all of this and can be used as an example.

### Database connections

Servers × `WEB_CONCURRENCY` × `DB_POOL_MAX` must stay below PostgreSQL's
`max_connections`, with ten to spare. Six copies of 4 workers with a pool of 6
are 144; the compose file sets 200.

### Migrations

They run when a copy starts, one copy at a time. During an update, copies of the
previous version are still working on the changed database for a minute. Adding
tables and columns is safe. Removing or renaming takes two releases: one that no
longer uses it, then one that removes it.

## What depends on what

| If this stops | Then |
| --- | --- |
| One copy | Its requests in progress fail; everything after goes to the others. |
| Redis | Each worker counts rate limits by itself and a PDF batch is made in one request. A copy cannot start without it. |
| Google, the mail server | Sign-in with Google or reset mails fail at once; everything else works. |
| PostgreSQL | Everything waits for it. It is the one part here that there is only one of: for more, use a managed PostgreSQL with failover. |

Calls to something that has stopped answering fail at once instead of holding up
a worker (`breaker.py`), and one call at a time finds out whether it is back.
`/health` and `/metrics` show which are open.

## Traces and metrics (OpenTelemetry)

With several servers a log file on each no longer answers "why was that slow?".
Set `OTEL_EXPORTER_OTLP_ENDPOINT` to any service that takes OpenTelemetry over
HTTP (Grafana Cloud, Datadog, Honeycomb, a collector) and the app sends:

- a trace per request, with its database statements, PDFs, mails and calls to
  Google inside;
- the histogram `http.server.request.duration`, per route or RPC method, which
  p95 is read from.

To try it, with Grafana on http://localhost:3000 of the same machine:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://telemetry:4318 docker compose \
  -f docker-compose.yml -f docker-compose.scale.yml --profile telemetry up -d
```

In Grafana, Explore, Tempo shows the traces. For p95 choose Prometheus:

```
histogram_quantile(0.95, sum by (le, http_route)
  (rate(http_server_request_duration_seconds_bucket[5m])))
```

The values in a statement, addresses as typed and the messages of errors are not
sent. The log line of a request carries its `trace_id`, and a trace the reference
a user is shown with an error (`mtc.request_id`).

| Setting | |
| --- | --- |
| `OTEL_EXPORTER_OTLP_HEADERS` | The key of a hosted service: `authorization=Basic ...` |
| `OTEL_SERVICE_NAME` | `mtc-erp` unless set. One name per customer keeps them apart. |
| `OTEL_TRACES_SAMPLER=traceidratio`, `OTEL_TRACES_SAMPLER_ARG=0.1` | Sends one trace in ten. The histogram still counts every request. |
