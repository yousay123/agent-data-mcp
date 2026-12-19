"""Compatibility alias for agent_data_mcp.config."""
from importlib import import_module
import sys

sys.modules[__name__] = import_module("agent_data_mcp.config")
