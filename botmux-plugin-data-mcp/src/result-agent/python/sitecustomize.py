"""Use Python's built-in MIME mappings in the result task interpreter."""

from importlib.machinery import PathFinder
from importlib.util import module_from_spec
import mimetypes
import os
import site
import sys
import sysconfig

# Libraries such as openpyxl initialize MIME mappings during import. Host
# MIME files are outside the task sandbox and are unnecessary for its output.
mimetypes.knownfiles = []


def _load_runtime_hook():
    # Keep the interpreter's normal startup hook, including distribution hooks
    # that add package directories. Do not search task or arbitrary PYTHONPATH entries.
    task_hook = os.path.realpath(__file__)
    task_dir = os.path.dirname(task_hook)
    runtime_dirs = {os.path.realpath(path) for path in (sysconfig.get_path('stdlib'), *site.getsitepackages()) if path}
    runtime_dirs.discard(task_dir)
    search = [path for path in sys.path if path and os.path.realpath(path) in runtime_dirs]
    spec = PathFinder.find_spec(__name__, search)
    if spec is None or spec.loader is None or not spec.origin or os.path.realpath(spec.origin) == task_hook:
        return
    hook = module_from_spec(spec)
    sys.modules[__name__] = hook
    spec.loader.exec_module(hook)


_load_runtime_hook()
