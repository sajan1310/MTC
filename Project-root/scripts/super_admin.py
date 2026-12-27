"""Makes you, the provider, the super admin of this installation.

    python scripts/super_admin.py you@example.com "Your Name" [--key KEY] [--replace]

With the key that My Companies shows in your own installation, you open this one
from there without signing in again.

There is only one super admin. If somebody else is it, --replace makes them an
ordinary user.

Prints a link for choosing the password, good for one hour; run it again for a
new one. If an account with that address is there already, its password stops
working, unless it was the super admin before. Needs DATABASE_URL, SECRET_KEY and BASE_URL as
the app has them. See app/auth/first_setup.py for what a super admin is.
"""

import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from flask import Flask  # noqa: E402
from flask_wtf.csrf import CSRFProtect  # noqa: E402

import database  # noqa: E402
from app.auth.companies import trust  # noqa: E402
from app.auth.first_setup import AccountRefused, add_super_admin  # noqa: E402
from app.auth.routes import generate_reset_token  # noqa: E402
from config import Config  # noqa: E402

parser = argparse.ArgumentParser(
    description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
)
parser.add_argument("email")
parser.add_argument("name", nargs="?", default="Super Admin")
parser.add_argument("--replace", action="store_true")
parser.add_argument("--key", help="as My Companies shows it in your own installation")
wanted = parser.parse_args()
email = wanted.email.strip().lower()
if not re.fullmatch(r"[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}", email):
    parser.error("Please give your e-mail address first.")
if not Config.SECRET_KEY:
    sys.exit("SECRET_KEY is not set, so no link can be made.")

# Not create_app(): that starts the nightly backup's scheduler as well.
app = Flask(__name__)
CSRFProtect(app)  # as everywhere, though this one serves no page
app.config.from_object(Config)
database.init_app(app)
with app.app_context():
    try:
        if wanted.key:
            trust(wanted.key)
        add_super_admin(email, wanted.name, wanted.replace)
    except AccountRefused as exc:
        sys.exit(f"{exc} To take over from them, add --replace: they become a user.")
    except ValueError as exc:
        sys.exit(str(exc))
    token = generate_reset_token(email)
print(f"{Config.BASE_URL.rstrip('/')}/auth/reset-password/{token}")
