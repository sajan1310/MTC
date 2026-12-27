#!/usr/bin/env bash
#
# MTC ERP — one-command first install on Ubuntu 24.04 or 26.04 LTS.
#
#   sudo ./install.sh --repo https://github.com/sajan1310/MTC.git \
#                     --base-url http://192.168.1.50
#
# Wraps provision.sh (host setup) and deploy.sh (code) so a fresh server
# goes from nothing to a running app in one step. Both remain usable on
# their own -- this only removes the awkward part of doing it by hand,
# which was cloning the repo twice: once somewhere temporary to get at
# provision.sh, and again into /opt/mtc/src once provision.sh had created
# the user that should own it. Here it is cloned once, as root, and handed
# over afterwards.
#
# Needs the internet. That is deliberate: apt and pip both reach out, and
# an offline install would need a bundle of .debs and wheels built on a
# matching Ubuntu host, which is a different tool.
#
# Idempotent. Re-running updates the checkout and re-applies both scripts.
set -euo pipefail

REPO=""
REF=""
BASE_URL=""
RUN_DEPLOY=1
SUPER_ADMIN=""
SUPER_ADMIN_KEY=""

APP_USER=mtc
APP_DIR=/opt/mtc
SRC_DIR="$APP_DIR/src"
ENV_FILE=/etc/mtc/mtc.env
VENV_DIR="$APP_DIR/venv"

log()  { printf '\n==> %s\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

usage() {
    cat <<USAGE
Usage: sudo ./install.sh --repo <git-url> --base-url <url> [--ref <ref>] [--no-deploy]

  --repo       Git URL to clone. Required on a fresh machine; optional if
               $SRC_DIR already exists.
  --base-url   The URL browsers will actually use, INCLUDING the scheme and
               any non-standard port. Required, and not cosmetic: its scheme
               decides whether HTTPS is enforced and whether the session
               cookie is marked Secure. Get it wrong on a plain-http LAN and
               nobody can stay logged in.
                 LAN example:  http://192.168.1.50
                 TLS example:  https://mtc.example.com
  --ref        Branch or tag to deploy. Defaults to the repo's default branch.
               Prefer a tag: "deploy.sh --ref v1.2.0" is a far better rollback
               story than a moving branch head.
  --super-admin  Your own e-mail address, if you install this for a company you
               look after. Makes you its super admin, and prints a link for
               choosing the password.
  --super-admin-key  As My Companies shows it in your own installation. You then
               open this one from there, without signing in again.
  --no-deploy  Provision the host and place the code, but stop before
               starting the app. Use when you want to edit $ENV_FILE first.
USAGE
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --repo)      REPO="$2"; shift 2 ;;
        --ref)       REF="$2"; shift 2 ;;
        --base-url)  BASE_URL="$2"; shift 2 ;;
        --super-admin) SUPER_ADMIN="$2"; shift 2 ;;
        --super-admin-key) SUPER_ADMIN_KEY="$2"; shift 2 ;;
        --no-deploy) RUN_DEPLOY=0; shift ;;
        -h|--help)   usage; exit 0 ;;
        *) usage; fail "Unknown argument: $1" ;;
    esac
done

[[ $EUID -eq 0 ]] || { usage; fail "Run with sudo."; }
[[ -n "$BASE_URL" ]] || { usage; fail "--base-url is required."; }
[[ "$BASE_URL" =~ ^https?:// ]] || fail "--base-url must start with http:// or https://"
# --repo is one way to get the code here, not the only one. If it has already
# been placed at $SRC_DIR -- rsync'd, untarred, or checked out from a bare
# repo on this machine -- there is nothing to clone and no reason to insist
# on a remote. Presence of Project-root is the real test, not of .git.
[[ -n "$REPO" || -d "$SRC_DIR/Project-root" ]] \
    || { usage; fail "No code at $SRC_DIR. Pass --repo, or put the source there first."; }

if ! grep -qE 'VERSION_ID="(24|26)\.04"' /etc/os-release 2>/dev/null; then
    printf 'WARN: not Ubuntu 24.04 or 26.04. python3 --version should be 3.10-3.14;\n' >&2
    printf 'WARN: outside that range the app runs on a version CI never tests.\n' >&2
fi

# ── Code ─────────────────────────────────────────────────────────────────
# Cloned as root, before the mtc user exists; deploy.sh chowns it afterwards.
log "Installing git"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends git ca-certificates

if [[ -d "$SRC_DIR/.git" ]]; then
    log "Updating the existing checkout at $SRC_DIR"
    git -C "$SRC_DIR" fetch --all --tags --prune
    if [[ -n "$REF" ]]; then
        git -C "$SRC_DIR" checkout --force "$REF"
    fi
elif [[ -n "$REPO" ]]; then
    log "Cloning $REPO"
    mkdir -p "$APP_DIR"
    if [[ -n "$REF" ]]; then
        git clone --branch "$REF" "$REPO" "$SRC_DIR"
    else
        git clone "$REPO" "$SRC_DIR"
    fi
else
    # Code already placed here by other means -- rsync, a tarball, or a
    # checkout from a bare repo on this machine. Nothing to fetch, and no
    # remote to fetch it from.
    log "Using the code already at $SRC_DIR"
fi

PROJECT_DIR="$SRC_DIR/Project-root"
# -f, not -x. Both scripts are invoked below as `bash <path>`, so the execute
# bit is irrelevant to whether they run -- and requiring it turned a working
# tree into a confusing "not executable" failure whenever the code arrived
# via a transport that does not carry file modes, or from a clone made where
# core.filemode is false (every Windows checkout).
[[ -f "$PROJECT_DIR/deploy/provision.sh" ]] \
    || fail "$PROJECT_DIR/deploy/provision.sh not found -- wrong repo, wrong ref, or a partial copy?"

# ── Host ─────────────────────────────────────────────────────────────────
log "Provisioning the host"
bash "$PROJECT_DIR/deploy/provision.sh"

# ── Configuration ────────────────────────────────────────────────────────
# provision.sh seeds $ENV_FILE with a generated SECRET_KEY and DATABASE_URL.
# Two values it cannot know are filled in here.
log "Configuring $ENV_FILE"
CORES=$(nproc)
WORKERS=$((CORES * 2 + 1))

# sed with | as the delimiter: the URL contains forward slashes.
sed -i "s|^BASE_URL=.*|BASE_URL=$BASE_URL|" "$ENV_FILE"
sed -i "s|^WEB_CONCURRENCY=.*|WEB_CONCURRENCY=$WORKERS|" "$ENV_FILE"
echo "    BASE_URL=$BASE_URL"
echo "    WEB_CONCURRENCY=$WORKERS  ($CORES cores)"

if [[ "$BASE_URL" == http://* ]]; then
    cat <<'PLAINHTTP'

    Plain http, so the session cookie is issued without Secure and HSTS
    stays off -- which is what lets a LAN deployment log in at all. The
    cookie does cross the network in the clear. Anyone with the WiFi
    password is on the same broadcast domain, so prefer an internal
    certificate when you can: issue one, set BASE_URL=https://..., and
    every hardening flag turns itself back on with no other change.
PLAINHTTP
fi

# ── App ──────────────────────────────────────────────────────────────────
if [[ $RUN_DEPLOY -eq 1 ]]; then
    log "Deploying"
    # --no-pull: the checkout above is already at the wanted ref, and
    # deploy.sh's own pull would fail anyway -- it runs git as the mtc user,
    # which has no credentials for a private remote.
    bash "$PROJECT_DIR/deploy/deploy.sh" --no-pull
else
    chown -R "$APP_USER:$APP_USER" "$SRC_DIR"
    log "Stopping before deploy, as asked"
fi

# The link carries the setup code (app/auth/first_setup.py). The key goes in the
# environment, not on the command line, where `ps` shows it to everybody.
SETUP_LINK=""
SUPER_ADMIN_LINK=""
if [[ $RUN_DEPLOY -eq 1 ]]; then
    SETUP_LINK="$(
        cd "$PROJECT_DIR"
        SECRET_KEY="$(sed -n 's/^SECRET_KEY=//p' "$ENV_FILE" | head -1)" BASE_URL="$BASE_URL" \
            runuser -u "$APP_USER" -- "$VENV_DIR/bin/python" scripts/setup_link.py
    )" || SETUP_LINK=""
    if [[ -n "$SUPER_ADMIN" ]]; then
        SUPER_ADMIN_LINK="$(bash "$PROJECT_DIR/deploy/super-admin.sh" "$SUPER_ADMIN" \
            ${SUPER_ADMIN_KEY:+--key "$SUPER_ADMIN_KEY"} | tail -1)" \
            || SUPER_ADMIN_LINK=""
    fi
fi
# Not deployed, or it did not work: the log names the code (first_setup.log_code).
SETUP_LINK="${SETUP_LINK:-$BASE_URL/auth/setup
       Once it is running and you have opened the page, this shows the code:
       journalctl -u mtc | grep 'setup code'}"
if [[ -n "$SUPER_ADMIN_LINK" ]]; then
    SUPER_ADMIN_NOTE="You are its super admin. Choose your password within the hour:

       $SUPER_ADMIN_LINK"
else
    SUPER_ADMIN_NOTE="To be its super admin, who sees everything and can add administrators,
     run: sudo $PROJECT_DIR/deploy/super-admin.sh you@example.com"
fi

cat <<DONE

────────────────────────────────────────────────────────────────────────
Installed. $( [[ $RUN_DEPLOY -eq 1 ]] && echo "The app is running at $BASE_URL" || echo "Not started yet." )

Still to do:

  1. A new system: this link asks for the company's name, address and logo,
     and creates the company's administrator. Open it, or send it to them.
     Whoever has the link can do that, until it is done; then it stops working.

       $SETUP_LINK

     $SUPER_ADMIN_NOTE

     A database moved from another server has its users already. Sign in.

  2. Google Sign-In is set to placeholders. It cannot work on a private
     address anyway -- Google rejects private-IP redirect URIs -- so on a
     LAN, leave them and use email + password. On a public domain, put the
     real values in $ENV_FILE and restart.

  3. TLS, if this is internet-facing:
       sudo certbot --nginx -d your.domain
     then set BASE_URL=https://... in $ENV_FILE and: systemctl restart mtc

Updating later:

  sudo $PROJECT_DIR/deploy/deploy.sh --ref v1.2.0

Remember that any edit under static/erp/ needs CACHE_NAME bumped in
sw.js, or installed clients keep serving their cached copy.
────────────────────────────────────────────────────────────────────────

DONE
