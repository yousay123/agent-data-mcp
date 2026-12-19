"""Compatibility alias for agent_data_mcp.models.contracts."""
from importlib import import_module
import sys

sys.modules[__name__] = import_module("agent_data_mcp.models.contracts")
