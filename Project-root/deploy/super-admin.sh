#!/usr/bin/env bash
#
# Makes you, who look after this installation, its super admin.
#
#   sudo deploy/super-admin.sh you@example.com "Your Name" [--key KEY] [--replace]
#
# KEY: as My Companies shows it in your own installation; you then open this one
# from there. There is only one super admin. If somebody else is it, --replace
# makes them an ordinary user.
#
# Prints a link for choosing the password, good for one hour. Run it again for a
# new link. What a super admin is: DEPLOYMENT.md, "Who Sees What".

set -euo pipefail

APP_USER=mtc
ENV_FILE=/etc/mtc/mtc.env
VENV_DIR=/opt/mtc/venv
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

[[ $EUID -eq 0 ]] || { echo "Run with sudo." >&2; exit 1; }

setting() {
    local name="$1"
    sed -n "s/^$name=//p" "$ENV_FILE" | head -1
}

# As the app's own user, never as root: that user can write to the code. The
# settings go in the environment, not on the command line, where `ps` shows them.
cd "$PROJECT_DIR"
SECRET_KEY="$(setting SECRET_KEY)" DATABASE_URL="$(setting DATABASE_URL)" BASE_URL="$(setting BASE_URL)" \
    runuser -u "$APP_USER" -- "$VENV_DIR/bin/python" scripts/super_admin.py "$@"
