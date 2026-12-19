"""Compatibility alias for agent_data_mcp.access_audit."""
from importlib import import_module
import sys

sys.modules[__name__] = import_module("agent_data_mcp.access_audit")
