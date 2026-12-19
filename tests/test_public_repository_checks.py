from pathlib import Path
import os
from runpy import run_path
import subprocess
import sys


REPO_ROOT = Path(__file__).resolve().parents[1]
IDENTITY_CHECK = REPO_ROOT / "tools" / "check_commit_identity.py"
PUBLIC_SCAN = REPO_ROOT / "tools" / "check_public_repo.py"
NOREPLY = "42+sample-user@users.noreply.github.com"


def git(repo, *args, author=NOREPLY, committer=NOREPLY):
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Synthetic contributor",
        "GIT_AUTHOR_EMAIL": author,
        "GIT_COMMITTER_NAME": "Synthetic contributor",
        "GIT_COMMITTER_EMAIL": committer,
    }
    return subprocess.check_output(
        ["git", "-C", str(repo), "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args],
        env=env,
        text=True,
    ).strip()


def initial_repo(path):
    git(path, "init", "-q")
    (path / "example.txt").write_text("Independent synthetic example\n")
    git(path, "add", "example.txt")
    git(path, "commit", "-m", "Synthetic initial commit")
    return git(path, "rev-parse", "HEAD")


def check_identity(path, revision="HEAD"):
    return subprocess.run(
        [sys.executable, str(IDENTITY_CHECK), revision],
        cwd=path,
        capture_output=True,
        text=True,
    )


def test_initial_push_scans_entire_history(tmp_path):
    initial_repo(tmp_path)
    # An unapproved synthetic private-address fixture must be caught even after
    # deletion from the worktree, including the first push's zero previous SHA.
    path = tmp_path / "example.txt"
    path.write_text("Synthetic address: " + ".".join(["192", "168", "22", "33"]) + "\n")
    git(tmp_path, "add", "example.txt")
    git(tmp_path, "commit", "-m", "Synthetic invalid history")
    git(tmp_path, "rm", "example.txt")
    git(tmp_path, "commit", "-m", "Remove synthetic fixture")
    scan_history = run_path(str(PUBLIC_SCAN))["scan_history"]
    scan_history.__globals__["ROOT"] = tmp_path
    assert any("private IPv4 address" in finding for finding in scan_history("0" * 40))
    assert scan_history() == scan_history("0" * 40)
    assert scan_history(git(tmp_path, "rev-parse", "HEAD~1")) == []


def test_commit_identity_checks_author_and_committer_across_history(tmp_path):
    root = initial_repo(tmp_path)
    assert check_identity(tmp_path, root).returncode == 0
    private_email = "sample@example.com"
    git(tmp_path, "commit", "--allow-empty", "-m", "Synthetic author", author=private_email)
    author_result = check_identity(tmp_path)
    assert author_result.returncode == 1
    assert "non-noreply author" in author_result.stdout
    assert private_email not in author_result.stdout
    git(tmp_path, "commit", "--allow-empty", "-m", "Synthetic committer", committer=private_email)
    git(tmp_path, "commit", "--allow-empty", "-m", "Synthetic valid head")
    history_result = check_identity(tmp_path)
    assert history_result.returncode == 1
    assert "non-noreply author" in history_result.stdout
    assert "non-noreply committer" in history_result.stdout
    assert private_email not in history_result.stdout
    assert check_identity(tmp_path, root).returncode == 0
