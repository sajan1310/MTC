"""Prints the link that opens a new installation's setup page.

    python scripts/setup_link.py        with SECRET_KEY and BASE_URL as the app has them

It works until the installation has an administrator. See app/auth/first_setup.py.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth.first_setup import setup_code  # noqa: E402
from config import Config  # noqa: E402

if not Config.SECRET_KEY:
    sys.exit("SECRET_KEY is not set, so there is no setup code.")
print(f"{Config.BASE_URL.rstrip('/')}/auth/setup#code={setup_code(Config.SECRET_KEY)}")
