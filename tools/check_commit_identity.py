#!/usr/bin/env python3
"""Check public Git author and committer email formats without printing addresses."""
from __future__ import annotations

import argparse
import re
import subprocess


NOREPLY = re.compile(r"(?:[0-9]+\+)?[A-Za-z0-9-]+(?:\[bot\])?@users\.noreply\.github\.com", re.IGNORECASE)


def is_noreply(email: str) -> bool:
    return email.lower() == "noreply@github.com" or NOREPLY.fullmatch(email) is not None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("revision", nargs="?", default="HEAD")
    revision = parser.parse_args().revision
    commit = subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", revision + "^{commit}"], text=True,
    ).strip()
    records = subprocess.check_output(
        ["git", "log", "--format=%H%x00%ae%x00%ce", commit], text=True,
    ).splitlines()
    invalid = 0
    for record in records:
        oid, author, committer = record.split("\x00")
        for role, email in (("author", author), ("committer", committer)):
            if not is_noreply(email):
                invalid += 1
                print(f"{oid}: non-noreply {role} email")
    if invalid:
        print(f"Commit identity check failed ({invalid} fields)")
        return 1
    print(f"Commit identity check passed ({len(records)} commits)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
