"""Only a dedicated, trusted version PR can enter the release build."""
import json
import os
import re
import subprocess
from pathlib import Path

REPO = "openinterpreter/interpreter-workstation"
REPO_ID = 1319411827
OWNER_ID = 163192481
RELEASER_ID = 226179499  # interpreterwork
REF = "refs/heads/main"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def version(value):
    require(isinstance(value, str) and re.fullmatch(r"0\.2\.(0|[1-9][0-9]{0,8})", value),
            "Invalid publicVersion")
    return int(value.split(".")[-1])


def authorize(event, previous, current, files, notes, pull, tip):
    repo = event["repository"]
    require(repo["id"] == REPO_ID and repo["full_name"] == REPO
            and repo["owner"]["id"] == OWNER_ID and repo["fork"] is False,
            "Unexpected repository")
    require(event["ref"] == REF and event["sender"]["id"] == RELEASER_ID
            and all(event[k] is False for k in ("created", "deleted", "forced")),
            "Unexpected push")
    require(event["after"] == tip and re.fullmatch("[a-f0-9]{40}", tip),
            "Stale main commit")
    require(pull["merged"] is True and pull["merge_commit_sha"] == tip
            and pull["base"]["ref"] == "main" and pull["base"]["repo"]["id"] == REPO_ID
            and pull["head"]["repo"]["id"] == REPO_ID
            and pull["user"]["id"] == pull["merged_by"]["id"] == RELEASER_ID,
            "Require a release PR authored and merged by the release account")
    target = current["publicVersion"]
    require(version(target) > max(285, version(previous["publicVersion"])),
            "Expected a new desktop version above 0.2.285")
    require(files == {"package.json", "RELEASE_NOTES.md"}
            and current == {**previous, "publicVersion": target},
            "Release PR may only change publicVersion and release notes")
    require(notes.startswith(f"<!-- release-notes-for: {target} -->\n")
            and re.search(r"^## What's new\n\n- \S", notes, re.M),
            "Expected release notes for this version")
    return target


def git(*args):
    return subprocess.check_output(["git", *args], encoding="utf-8").strip()


def api(route):
    return json.loads(subprocess.check_output(["gh", "api", f"repos/{REPO}/{route}"]))


def main():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    sha = os.environ["GITHUB_SHA"]
    require(os.environ["GITHUB_EVENT_NAME"] == "push" and os.environ["GITHUB_REF_PROTECTED"] == "true"
            and event["after"] == sha == os.environ["GITHUB_WORKFLOW_SHA"] == git("rev-parse", "HEAD")
            and git("show", "-s", "--format=%P", "HEAD") == event["before"],
            "Require one protected, linear push to main")
    old = json.loads(git("show", "HEAD^:package.json"))
    new = json.loads(git("show", "HEAD:package.json"))
    if old["publicVersion"] == new["publicVersion"]:
        print("No desktop release requested.")
        return
    linked = [p for p in api(f"commits/{sha}/pulls") if p["merge_commit_sha"] == sha]
    require(len(linked) == 1, "Expected one merged release PR")
    pull = api(f"pulls/{int(linked[0]['number'])}")
    release = authorize(event, old, new, set(git("diff", "--name-only", "HEAD^", "HEAD").splitlines()),
                        git("show", "HEAD:RELEASE_NOTES.md"), pull, api("commits/main")["sha"])
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
        print(f"version={release}", file=out)


if __name__ == "__main__":
    main()
