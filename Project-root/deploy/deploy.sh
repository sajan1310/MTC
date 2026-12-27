#!/usr/bin/env bash
#
# MTC ERP — deploy the current checkout.
#
#   sudo /opt/mtc/src/Project-root/deploy/deploy.sh          # deploy HEAD
#   sudo .../deploy.sh --ref v1.2.0                          # deploy a tag
#   sudo .../deploy.sh --no-pull                             # deploy what is on disk
#   sudo .../deploy.sh --python python3.12                   # pin the interpreter
#
# The virtualenv is built with --python, else MTC_PYTHON from mtc.env, else
# python3. If the existing venv was built on a different Python -- which is
# what an Ubuntu release upgrade does to it, silently -- it is rebuilt.
#
# Idempotent, and safe to re-run. Run deploy/provision.sh once first.
#
# Order matters here: dependencies are installed and VERIFIED before the
# service is restarted, so a broken deploy fails while the old workers are
# still serving traffic rather than after they have been replaced. If it fails
# all the same, the previous version is put back (see "When it fails").
set -eEuo pipefail  # -E: a failure inside a function reaches the trap too

APP_USER=mtc
APP_DIR=/opt/mtc
SRC_DIR="$APP_DIR/src"
VENV_DIR="$APP_DIR/venv"
PROJECT_DIR="$SRC_DIR/Project-root"
ENV_FILE=/etc/mtc/mtc.env
HEALTH_URL=http://127.0.0.1:8000/health
HEALTH_SECONDS=60
UNIT_DIR=/etc/systemd/system

REF=""
PULL=1
PYTHON_ARG=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --ref)     REF="$2"; shift 2 ;;
        --no-pull) PULL=0; shift ;;
        --python)  PYTHON_ARG="$2"; shift 2 ;;
        *) echo "Unknown argument: $1" >&2; exit 2 ;;
    esac
done

# ── When it fails ────────────────────────────────────────────────────────
# Whatever fails, and Ctrl-C or a dropped SSH connection too, the server goes
# back to what it was running: the commit, the virtualenv, and the service if
# it had been restarted by then.
#
# Also when it had not: gunicorn replaces a worker every 1000 requests or so,
# and the new one loads whatever code is on the disk.
#
# With one exception. Migrations only go forward, and what older code does with
# a newer database nobody has tried: it may refuse, or it may save wrong
# figures. So once this deploy has applied one, going back is left to a person.
PREVIOUS=""         # the commit before the pull, once there may be a newer one
PREVIOUS_BRANCH=""
MIGRATED=""         # the migrations this deploy has applied
VENV_REPLACED=""    # the previous virtualenv, moved or copied aside
VENV_COPIED=""
RESTARTED=""

log()  { printf '\n==> %s\n' "$*"; }
code() { sudo -u "$APP_USER" git -C "$SRC_DIR" "$@"; }

restart() {
    # After five failed starts in five minutes systemd refuses the next one,
    # also of a version that would start.
    systemctl reset-failed mtc 2>/dev/null || true
    systemctl restart mtc
}

# /health reports the DATABASE, not just that Flask answered, so this is a
# real readiness check. It returns 503 while the pool is down, which is why
# a plain "did systemctl exit 0" check is not enough.
healthy() {
    # By the clock, not a number of tries: a version whose workers die as they
    # start takes the connection and never answers, so each try lasts its 5 s.
    local until=$((SECONDS + HEALTH_SECONDS))
    while (( SECONDS < until )); do
        curl -fsS --max-time 5 "$HEALTH_URL" >/dev/null 2>&1 && return 0
        sleep 2
    done
    return 1
}

fail() {
    trap - ERR
    [[ $BASH_SUBSHELL -eq 0 ]] || exit 1  # in a $(...): the script itself decides
    trap '' INT TERM HUP
    set +e
    printf '\nFAILED: %s\n' "$*" >&2
    if [[ -n "$MIGRATED" ]]; then
        [[ -z "$VENV_COPIED" ]] || rm -rf "$VENV_REPLACED"
        printf '\nNOT rolled back: this deploy had already changed the database (%s).\n' "$MIGRATED" >&2
        printf 'Best is a fix on top. If the previous version is known to work with it:\n' >&2
        printf '    sudo %s/deploy/deploy.sh --ref %s\n' "$PROJECT_DIR" "${PREVIOUS:-<previous commit>}" >&2
        exit 1
    fi
    roll_back >&2
    exit 1
}

roll_back() {
    [[ -n "$PREVIOUS$VENV_REPLACED$RESTARTED" ]] || return  # nothing done yet
    local back=""
    if [[ -n "$PREVIOUS" && "$(code rev-parse HEAD)" != "$PREVIOUS" ]]; then
        log "Going back to $(code rev-parse --short "$PREVIOUS")"
        chown -R "$APP_USER:$APP_USER" "$SRC_DIR"
        # --keep: a change somebody made on the server is not thrown away.
        if code checkout --quiet "${PREVIOUS_BRANCH:-$PREVIOUS}" \
                && code reset --quiet --keep "$PREVIOUS"; then
            back=1
        else
            log "Could not restore the code. By hand: git -C $SRC_DIR checkout $PREVIOUS"
        fi
    fi
    if [[ -n "$VENV_REPLACED" && -d "$VENV_REPLACED" ]]; then
        # Only a venv that still WORKED is put back. After a release upgrade
        # the old one is broken by definition, and restoring it would trade a
        # half-built new venv -- worth inspecting -- for one known not to
        # start. "Worked" = its interpreter runs and finds its OWN
        # site-packages: the same test venv_matches() applies, minus the
        # version it was asked for.
        local v
        if v="$("$VENV_REPLACED/bin/python" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)" \
                && [[ -d "$VENV_REPLACED/lib/python$v/site-packages" ]]; then
            log "Restoring the previous virtualenv"
            rm -rf "$VENV_DIR"
            mv "$VENV_REPLACED" "$VENV_DIR"
            back=1
        else
            log "The previous virtualenv ($VENV_REPLACED) does not run either; leaving the new one in place."
        fi
    fi
    if [[ -n "$back" && -f "$PROJECT_DIR/app/erp/minified.py" ]]; then
        sudo -u "$APP_USER" "$VENV_DIR/bin/python" "$PROJECT_DIR/app/erp/minified.py" >/dev/null
    fi
    if [[ -z "$RESTARTED" ]]; then
        log "The service was not restarted: it is still running the previous version."
        return
    fi
    if [[ -z "$back" ]]; then
        log "There is no earlier version to go back to: this deploy changed neither code nor packages."
        return
    fi
    log "Restarting mtc on the previous version"
    restart
    if healthy; then
        log "ROLLED BACK. The previous version is running and healthy."
    else
        log "ROLLED BACK, but the previous version is not healthy either, so the cause is probably not this release. Logs: journalctl -u mtc -n 100"
    fi
}

trap 'fail "unexpected error on line $LINENO"' ERR
trap 'fail "interrupted"' INT TERM HUP


[[ $EUID -eq 0 ]] || fail "Run with sudo."
[[ -f "$ENV_FILE" ]] || fail "$ENV_FILE missing. Run deploy/provision.sh first."
[[ -d "$PROJECT_DIR" ]] || fail "$PROJECT_DIR missing. Clone the repo to $SRC_DIR first."

# A .env inside the checkout would beat everything in $ENV_FILE: config.py
# calls load_dotenv(override=True), which overwrites the process environment
# rather than filling gaps in it. That silently ignores systemd's settings,
# and the symptom is a value you cannot find the source of.
if [[ -f "$PROJECT_DIR/.env" ]]; then
    fail "$PROJECT_DIR/.env exists and would OVERRIDE $ENV_FILE (load_dotenv(override=True)). Remove it."
fi

# ── Code ─────────────────────────────────────────────────────────────────
# A git checkout is the usual case but not a requirement: the code can also
# arrive by rsync, by tarball, or from a bare repo on this machine. Pulling
# is skipped automatically when there is nothing to pull from, so --no-pull
# is only needed to deliberately hold a checkout at its current revision.
if [[ $PULL -eq 1 && -d "$SRC_DIR/.git" ]]; then
    log "Fetching code"
    PREVIOUS_BRANCH="$(code symbolic-ref --quiet --short HEAD || true)"
    PREVIOUS="$(code rev-parse HEAD)"
    code fetch --all --tags --prune
    if [[ -n "$REF" ]]; then
        code checkout --force "$REF"
    else
        # An earlier --ref left the checkout on no branch, with nothing to pull.
        [[ -n "$PREVIOUS_BRANCH" ]] || code checkout --quiet main
        code pull --ff-only
    fi
elif [[ $PULL -eq 1 ]]; then
    log "No git checkout at $SRC_DIR -- deploying the code already in place"
    [[ -z "$REF" ]] || fail "--ref needs a git checkout; $SRC_DIR has none."
fi

# What got deployed, for the log and the closing message. Never fatal: under
# `set -e` an unconditional `git rev-parse` here aborted the whole deploy
# before it did anything whenever the code had arrived any way other than
# git -- which is exactly the case this branch exists to support.
#   git SHA  ->  a RELEASE file, which a tarball can carry  ->  give up.
if DEPLOYED_REF="$(code rev-parse --short HEAD 2>/dev/null)"; then
    :
elif [[ -f "$SRC_DIR/RELEASE" ]]; then
    DEPLOYED_REF="$(head -1 "$SRC_DIR/RELEASE")"
else
    DEPLOYED_REF="unversioned"
fi
log "Deploying $DEPLOYED_REF"

# ── Virtualenv ───────────────────────────────────────────────────────────
# ONE interpreter, at an absolute path, matching the unit's ExecStart.
# requirements.txt documents the outage this prevents: the server ran from
# venv2 while WeasyPrint had been installed into venv, so Download PDF
# returned 503 and reported the renderer as unavailable. A missing package
# here degrades silently instead of crashing, which is exactly why it went
# unnoticed -- hence the explicit verification below, not just an install.
#
# The interpreter is chosen explicitly and the venv is checked against it on
# every deploy. A venv is bound to the Python it was built with: its packages
# live in lib/pythonX.Y/. A release upgrade replaces the system python3, and
# bin/python then starts the NEW interpreter, which looks in a lib/pythonX.Y/
# that does not exist -- so the unit dies on `No module named 'psycopg2'`
# while the venv directory, the thing the old `[[ -d ]]` test looked at, is
# still there. That took production down after 24.04 -> 26.04.
PYTHON="$PYTHON_ARG"
[[ -n "$PYTHON" ]] || PYTHON="$(sed -n 's/^MTC_PYTHON=//p' "$ENV_FILE" | tail -1)"
[[ -n "$PYTHON" ]] || PYTHON=python3
PYTHON_BIN="$(command -v "$PYTHON")" \
    || fail "Python interpreter '$PYTHON' not found (from --python, MTC_PYTHON in $ENV_FILE, or the python3 default)."
PY_VER="$("$PYTHON_BIN" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"
log "Python: $PYTHON_BIN ($PY_VER)"

# Healthy means: bin/python runs, it IS the chosen X.Y, and that X.Y's
# site-packages exists. The last test is the one that catches the upgrade
# case, where bin/python happily runs the new interpreter.
venv_matches() {
    local v
    v="$("$VENV_DIR/bin/python" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)" || return 1
    [[ "$v" == "$PY_VER" && -d "$VENV_DIR/lib/python$v/site-packages" ]]
}

if [[ -d "$VENV_DIR" ]] && ! venv_matches; then
    VENV_REPLACED="$VENV_DIR.replaced-$(date +%Y%m%d-%H%M%S)"
    log "Virtualenv was not built on Python $PY_VER -- rebuilding (previous kept at $VENV_REPLACED)"
    mv "$VENV_DIR" "$VENV_REPLACED"
fi

[[ -d "$VENV_DIR" ]] || {
    log "Creating $VENV_DIR on Python $PY_VER"
    "$PYTHON_BIN" -m venv "$VENV_DIR" \
        || fail "Could not create the venv. Install the venv module: apt install python$PY_VER-venv"
    chown -R "$APP_USER:$APP_USER" "$VENV_DIR"
}

# pip changes the virtualenv in place, so going back needs a copy of it.
if [[ -n "$PREVIOUS" && -z "$VENV_REPLACED" ]] \
        && ! code diff --quiet "$PREVIOUS" HEAD -- Project-root/requirements.txt; then
    log "New dependencies -- keeping a copy of the virtualenv until this deploy is healthy"
    VENV_REPLACED="$VENV_DIR.previous"
    VENV_COPIED=1
    rm -rf "$VENV_REPLACED"
    cp -a "$VENV_DIR" "$VENV_REPLACED" || fail "No room for a copy of $VENV_DIR."
fi

log "Syncing dependencies"
"$VENV_DIR/bin/pip" install --quiet --upgrade pip \
    || fail "pip upgrade failed -- not restarting the service."
"$VENV_DIR/bin/pip" install --quiet -r "$PROJECT_DIR/requirements.txt" \
    || fail "Dependency install failed -- not restarting the service."
chown -R "$APP_USER:$APP_USER" "$VENV_DIR"

log "Verifying the runtime"
# cd first: the check imports app.erp.services, which resolves only with
# Project-root as the working directory -- the same one the unit sets.
cd "$PROJECT_DIR"
"$VENV_DIR/bin/python" - <<'PYCHECK' || fail "Runtime verification failed -- not restarting the service."
import sys

# Fail the DEPLOY on a missing dependency rather than letting a feature
# degrade quietly in production. Each of these is a silent failure mode:
#   weasyprint  -> Download PDF returns 503, falls back to the print dialog
#   redis       -> create_app() raises at boot under FLASK_ENV=production
#   gunicorn    -> the unit's ExecStart is simply not there
missing = []
for mod, why in (
    ("flask",      "the application itself"),
    ("psycopg2",   "every database call"),
    ("gunicorn",   "the WSGI server the unit starts"),
    ("redis",      "rate-limit storage; create_app() raises without it"),
    ("weasyprint", "Download PDF; degrades to 503 rather than crashing"),
):
    try:
        __import__(mod)
    except Exception as exc:
        missing.append(f"  {mod:12} {why}\n               ({type(exc).__name__}: {exc})")

if missing:
    print("Missing or broken imports in this virtualenv:\n" + "\n".join(missing))
    sys.exit(1)

# weasyprint imports fine without its C libraries and only fails when asked
# to render, so import success is NOT proof that PDF export works.
from app.erp.services import pdf_render_service

ok, detail = pdf_render_service.probe()
print(f"  weasyprint   {detail}")
if not ok:
    print("  -> install: apt install libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0")
    sys.exit(1)

# Said, not failed: a missing script font spoils only text in that script, and
# the rest of the deploy is worth having meanwhile.
missing = pdf_render_service.missing_scripts()
if missing:
    print(f"  fonts        WARNING: no {' or '.join(missing)} font -- that text prints as boxes")
    print("  -> install: sudo apt install fonts-noto-core")
else:
    print("  fonts        Gurmukhi and Devanagari covered")
print("  runtime      ok")
PYCHECK

# ── Migrations ───────────────────────────────────────────────────────────
# Also run by the unit's ExecStartPre; doing it here as well means a schema
# failure surfaces in this script's output, where someone is watching, and
# aborts before the restart. The runner is idempotent and tracks its own
# state in erp.migrations_applied.
log "Applying database migrations"
# Read DATABASE_URL out of the env file rather than sourcing it. systemd
# accepts unquoted values containing spaces (RATELIMIT_DEFAULT=200 per day);
# `. "$ENV_FILE"` would try to run the second word as a command.
DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' "$ENV_FILE" | head -1)"
[[ -n "$DATABASE_URL" ]] || fail "DATABASE_URL is not set in $ENV_FILE"

# One migration path (MIG-001). runner.py builds the public core tables too,
# via 000_public_core.sql, so a virgin database comes up complete from this
# single command. Verified by running the runner against an empty database
# and diffing the result against production: 50 erp tables, 3 public tables,
# matching columns, zero seeded accounts.
#
# This replaces a `psql -f migrations/init_schema.sql` step that ran on every
# deploy. Besides being a second, untracked schema source, that file created
# 17 tables this application no longer uses and seeded two admin accounts
# (admin@mtc.local and demo@example.com, both role 'admin') -- which meant
# deleting those accounts did not keep them deleted. See
# migrations/legacy/README.md.
#
# runuser, not sudo, with the URL in the environment, not on the command
# line. sudo writes to the journal (readable by group adm) every command line
# it runs and every variable it is told to keep. This used to be
# `sudo -u mtc env DATABASE_URL=postgresql://mtc:<password>@...`, so each
# deploy logged the database password, and `sudo --preserve-env=` logs it
# too (as ENV=...). runuser logs neither; it needs root, which this script has.
MIGRATION_LOG="$(mktemp)"
DATABASE_URL="$DATABASE_URL" runuser -u "$APP_USER" -- \
    "$VENV_DIR/bin/python" "$PROJECT_DIR/migrations/erp/runner.py" \
    2>&1 | tee "$MIGRATION_LOG" && MIGRATIONS_OK=1 || MIGRATIONS_OK=""
# Each is committed on its own, so one may be in although a later one failed.
MIGRATED="$(sed -n 's/^\[OK\] Applied \([0-9][0-9]*_.*\)/\1/p' "$MIGRATION_LOG" | paste -sd ' ')"
rm -f "$MIGRATION_LOG"
[[ -n "$MIGRATIONS_OK" ]] || fail "Migrations failed -- not restarting the service."

# ── Scripts and stylesheets ──────────────────────────────────────────────
# Copies without comments, about half the download (app/erp/minified.py). The
# app uses a copy only for the exact source it was made from, so a deploy
# where this fails serves the sources, as before it existed.
log "Making the scripts smaller"
sudo -u "$APP_USER" "$VENV_DIR/bin/python" "$PROJECT_DIR/app/erp/minified.py" \
    || log "WARNING: could not write static/erp/min -- serving the sources"

# ── Ownership ────────────────────────────────────────────────────────────
# git may have written new files as root if anyone ran a command by hand.
chown -R "$APP_USER:$APP_USER" "$SRC_DIR"

# ── Restart and verify ───────────────────────────────────────────────────
log "Restarting mtc"
RESTARTED=1
if ! restart || { log "Waiting for $HEALTH_URL"; ! healthy; }; then
    systemctl status mtc --no-pager --lines=30 || true
    fail "The new version did not start, or did not become healthy within 60s. Logs: journalctl -u mtc -n 100"
fi
trap - ERR INT TERM HUP

echo
curl -fsS "$HEALTH_URL"; echo
if [[ -n "$VENV_COPIED" ]]; then
    rm -rf "$VENV_REPLACED"
elif [[ -n "$VENV_REPLACED" ]]; then
    log "Rebuilt the virtualenv on Python $PY_VER. Once satisfied: rm -rf $VENV_REPLACED"
fi

# ── The monitor ──────────────────────────────────────────────────────────
# Only now, so that a version taken back leaves nothing behind. Turned on once,
# when it is new here: an operator who turns it off has it stay off.
new=""
changed=""
for unit in mtc-monitor.service mtc-monitor.timer; do
    # Not in the versions before it: --ref can name one.
    [[ -f "$PROJECT_DIR/deploy/$unit" ]] || continue
    [[ -e "$UNIT_DIR/$unit" ]] || new=1
    cmp -s "$PROJECT_DIR/deploy/$unit" "$UNIT_DIR/$unit" && continue
    install -m 0644 "$PROJECT_DIR/deploy/$unit" "$UNIT_DIR/$unit"
    changed=1
done
[[ -z "$changed" ]] || systemctl daemon-reload
if [[ -n "$new" ]]; then
    log "Turning on the monitor: mail when the app is down, slow or failing (scripts/monitor.py)"
    systemctl enable --now mtc-monitor.timer || log "WARNING: could not turn it on"
fi

log "Deployed $DEPLOYED_REF successfully"
