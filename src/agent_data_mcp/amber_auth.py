"""Compatibility alias for the optional auth module."""
from importlib import import_module
import sys

sys.modules[__name__] = import_module("agent_data_mcp.extensions.amber.auth")
