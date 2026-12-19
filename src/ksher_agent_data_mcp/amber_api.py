"""Compatibility alias for agent_data_mcp.amber_api."""
from importlib import import_module
import sys

if __name__ == "__main__":
    import_module("agent_data_mcp.amber_api").main()
else:
    sys.modules[__name__] = import_module("agent_data_mcp.amber_api")
