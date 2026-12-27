# Logging Guide

This document describes the logging configuration, best practices, and how to use request IDs for distributed tracing.

## Log Levels

The application uses standard Python logging levels:

- **DEBUG**: Detailed information for diagnosing problems (development only).
- **INFO**: Confirmation that things are working as expected (default for production).
- **WARNING**: Indication of potential issues or unexpected behavior.
- **ERROR**: Due to a more serious problem, the app has not been able to perform a function.
- **CRITICAL**: A serious error indicating the program may be unable to continue.

Set the log level via the `LOG_LEVEL` environment variable (default: `INFO` in production, `DEBUG` in development).

## Log Locations

- **Development**: Logs are output to the console/terminal.
- **Production**:
  - `logs/app.log`: everything, one JSON object per line. A new file each day; the previous ones are `app.log.2026-12-26` and so on, and `LOG_RETENTION_DAYS` (30) of them are kept.
  - `logs/error.log`: the errors only. A new file each week, `ERROR_LOG_RETENTION_WEEKS` (12) kept.
  - The console, which systemd keeps in the journal (`journalctl -u mtc`): the same events as plain text.

`logging_config.py` sets this up.

## How long requests take

Every request is one event, with its figures as fields:

```json
{"timestamp": "2026-12-27T04:10:02.114Z", "level": "INFO", "event": "request_end", "method": "POST", "path": "/api/erp/rpc/getBillData", "status_code": 200, "duration_ms": 412.7, "user_id": 3, "ip_address": "192.168.1.20", "request_id": "…"}
```

To add them up into a median and a p95 per address, on the server:

```bash
cd /opt/mtc/src/Project-root
sudo -u mtc python3 scripts/request_times.py --days 7
```

## Request ID Tracking

Every incoming request is automatically assigned a unique request ID (UUID) for distributed tracing:

- **Request Header**: Clients can send `X-Request-ID` to propagate IDs across services.
- **Response Header**: The app returns `X-Request-ID` in all responses.
- **Logging**: Everything logged while a request runs carries its `request_id`, so `grep <id> logs/app.log` finds all of it.

### Usage in Code

```python
from app.middleware import get_request_id

def some_function():
    request_id = get_request_id()
    logger.info(f"[{request_id}] Processing user action")
```

### Disabling Request ID Middleware

Set `DISABLE_REQUEST_ID_MIDDLEWARE=true` in your environment or config to disable request ID tracking (useful for minimal overhead in high-throughput scenarios).

## Adding Fields to a Log Line

Pass them as `extra`; each becomes a field of its own in `logs/app.log`:

```python
app.logger.info("Backup finished", extra={"size_mb": 412, "duration_ms": 8300})
```

## Best Practices

1. **Use appropriate log levels**: Avoid excessive DEBUG logs in production; reserve ERROR for actual failures.
2. **Include context**: Log request IDs, user IDs, or resource IDs to trace events.
3. **Avoid logging sensitive data**: Do not log passwords, tokens, or PII.
4. **Use structured fields**: When possible, log structured data (JSON) for easier parsing.
5. **Monitor log volume**: Excessive logging can impact performance and storage.

## Monitoring Integration

- **Sentry**: For error tracking, set `SENTRY_DSN` in production (see `production.env.example`).
- **New Relic**: For APM, set `NEW_RELIC_LICENSE_KEY` and `NEW_RELIC_APP_NAME`.
- **ELK/Splunk**: Ship JSON logs via Filebeat, Fluentd, or rsyslog for centralized analysis.

## Example Log Output

**Console (Development)**:
```
2025-01-12 10:15:23,456 INFO: Application started in DEVELOPMENT mode
2025-01-12 10:15:30,123 DEBUG: [abc123-def456] GET /api/items
2025-01-12 10:15:30,456 INFO: [abc123-def456] Retrieved 42 items for user 5
```

**File (Production)**:
```
2025-01-12 10:15:23,456 INFO: [RATE LIMIT] Redis-based rate limiting enabled.
2025-01-12 10:15:30,123 INFO: Request ID middleware enabled
2025-01-12 10:15:35,789 WARNING: [xyz789-abc123] Low stock alert: item_id=12, stock=3
```

## Troubleshooting

- **No logs appearing**: Check file permissions on `logs/` directory; ensure log level is appropriate.
- **Disk space issues**: Reduce `LOG_BACKUP_COUNT` or adjust rotation policy in `_init_logging`.
- **Request IDs not propagating**: Ensure clients send `X-Request-ID` headers if using distributed tracing.
