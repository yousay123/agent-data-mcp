"""Compatibility alias for agent_data_mcp.credentials.base."""
from importlib import import_module
import sys

sys.modules[__name__] = import_module("agent_data_mcp.credentials.base")
