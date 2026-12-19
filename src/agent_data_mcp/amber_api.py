"""Compatibility alias for the optional api module."""
from importlib import import_module
import sys

if __name__ == "__main__":
    import_module("agent_data_mcp.extensions.amber.api").main()
else:
    sys.modules[__name__] = import_module("agent_data_mcp.extensions.amber.api")
