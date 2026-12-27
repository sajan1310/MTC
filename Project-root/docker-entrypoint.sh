#!/usr/bin/env sh
set -e

# One migration path (MIG-001). runner.py now builds the public core tables
# too, via 000_public_core.sql, so a virgin database comes up complete from
# this single command -- no psql step, no second untracked schema source.
#
# The step this replaces ran migrations/init_schema.sql on every start. That
# file also created 17 tables this application no longer uses and seeded two
# admin accounts (admin@mtc.local, demo@example.com); see
# migrations/legacy/README.md.
rm -f /tmp/mtc-draining  # left by a stop (deploy/rolling-update.sh)
echo "Applying migrations..."
python migrations/erp/runner.py

echo "Starting gunicorn..."
# As deploy/mtc.service runs it. Threads: a request spends its time waiting for
# Postgres, and without them everybody else waits with it.
exec gunicorn wsgi:app --bind 0.0.0.0:"${PORT:-8000}" --workers "${WEB_CONCURRENCY:-4}" \
    --threads "${WEB_THREADS:-4}" --timeout 120 --graceful-timeout 30 \
    --max-requests 1000 --max-requests-jitter 100 --log-file - --log-level info --access-logfile - --error-logfile -
