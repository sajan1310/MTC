"""Authentication blueprint."""

# Note: auth_bp is defined in routes.py and imported here for backward compatibility
from .routes import auth_bp
from . import companies  # noqa: E402,F401,I001 -- adds its pages to auth_bp

__all__ = ["auth_bp"]
