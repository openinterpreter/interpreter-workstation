"""Compile unsigned build metadata into a release plan. No write transport."""
import base64
import hashlib
import json
import os
import re
import sys
from pathlib import Path
from urllib.request import HTTPRedirectHandler, build_opener

BASE = "https://downloads.openinterpreter.com/releases/"
TARGETS = ("windows-x64", "macos-arm64", "macos-x64", "linux-x64")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def packages(v):
    require(re.fullmatch(r"0\.2\.[1-9][0-9]{0,8}", v) and int(v.split(".")[-1]) > 285,
            "Invalid desktop release")
    return {
        "windows-x64": [f"Interpreter-win-x64-{v}.exe"],
        "macos-arm64": [f"Interpreter-mac-arm64-{v}.zip", f"Interpreter-arm64-{v}.dmg"],
        "macos-x64": [f"Interpreter-mac-x64-{v}.zip", f"Interpreter-x64-{v}.dmg"],
        "linux-x64": [f"Interpreter-linux-x86_64-{v}.AppImage", f"Interpreter-linux-amd64-{v}.deb"],
    }


def inventory(stream):
    size, sha256, sha512 = 0, hashlib.sha256(), hashlib.sha512()
    while chunk := stream.read(1024 * 1024):
        sha256.update(chunk)
        sha512.update(chunk)
        size += len(chunk)
    require(size > 0, "Empty installer")
    return {"size": size, "sha256": sha256.hexdigest(),
            "sha512": base64.b64encode(sha512.digest()).decode("ascii")}


def receipt(identity, target, directory):
    items = {}
    for name in packages(identity["version"])[target]:
        path = directory / name
        require(path.is_file() and not path.is_symlink(), f"Missing regular file {name}")
        with path.open("rb") as stream:
            items[name] = inventory(stream)
    return {"source": identity, "target": target, "unsigned": items}


def plan(identity, receipts):
    expected = packages(identity["version"])
    by_target = {}
    for record in receipts:
        target = record["target"]
        require(record["source"] == identity and target in expected and target not in by_target,
                "Mixed run, source or duplicate target")
        files = record["unsigned"]
        require(set(files) == set(expected[target]), "Unexpected build outputs")
        for item in files.values():
            require(type(item["size"]) is int and item["size"] > 0
                    and re.fullmatch("[a-f0-9]{64}", item["sha256"])
                    and len(base64.b64decode(item["sha512"], validate=True)) == 64,
                    "Invalid file metadata")
        by_target[target] = files
    require(set(by_target) == set(TARGETS), "Missing platform")
    names = [name for group in expected.values() for name in group]
    return {
        "mode": "plan-only", "source": identity,
        "jobs": {
            "sign-windows": ["build-windows-x64"],
            "sign-macos": ["build-macos-arm64", "build-macos-x64"],
            "sign-linux": ["build-linux-x64"],
            "files": ["sign-windows", "sign-macos", "sign-linux"],
            "public-readback": ["files"],
            "website-pr": ["public-readback"],
            "lists": ["public-readback", "website-pr"],
        },
        "unsignedCandidates": by_target,
        "requiredChecks": {
            "windows-x64": ["Authenticode app", "Authenticode installer", "timestamp"],
            "macos-arm64": ["Developer ID", "notarization", "staple", "Gatekeeper"],
            "macos-x64": ["Developer ID", "notarization", "staple", "Gatekeeper"],
            "linux-x64": ["DEB", "AppImage", "signed checksum manifest"],
        },
        "createOnly": [{"object": "releases/" + name, "ifGenerationMatch": 0} for name in names],
        "publicReadback": [BASE + name for name in names],
        "website": {"repository": "openinterpreter/website", "base": "main",
                    "path": "src/lib/downloads.ts", "branch": "desktop-v" + identity["version"],
                    "urls": {"windows": BASE + expected["windows-x64"][0],
                             "appleSilicon": BASE + expected["macos-arm64"][1],
                             "intel": BASE + expected["macos-x64"][1],
                             "linux": BASE + expected["linux-x64"][0],
                             "linuxDeb": BASE + expected["linux-x64"][1]}},
        "listsLast": feed_names(identity["version"]),
    }


def feed_names(v):
    files = packages(v)
    return {"latest.yml": files["windows-x64"],
            "latest-mac.yml": files["macos-arm64"] + files["macos-x64"],
            "latest-linux.yml": files["linux-x64"]}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Unexpected public redirect")


def public_file(name):
    return build_opener(NoRedirect).open(BASE + name, timeout=90)


def checked_lists(version, final_files, release_date, fetch=public_file):
    """For the future read-only job. Takes metadata from the final signed outputs only."""
    groups = feed_names(version)
    require(set(final_files) == {n for names in groups.values() for n in names},
            "Expected the complete signed release")
    for name, expected in final_files.items():
        with fetch(name) as response:
            require(response.status == 200 and inventory(response) == expected,
                    f"Public bytes do not match {name}")
    # Use the JSON subset of YAML. Only basenames generated here reach the updater.
    result = {}
    for feed, names in groups.items():
        files = [{"url": name, "sha512": final_files[name]["sha512"],
                  "size": final_files[name]["size"]} for name in names]
        result[feed] = json.dumps({"version": version, "files": files,
                                   "path": names[0], "sha512": files[0]["sha512"],
                                   "releaseDate": release_date}, indent=2) + "\n"
    return result


def list_writes(version, verified_lists, current):
    """Plan a generation-conditional replacement only for the three live lists.

    The caller supplies the current (version, generation) for each live object
    from the storage API. Missing live state is never treated as a fresh bucket.
    """
    groups = feed_names(version)
    require(set(groups) == set(verified_lists) == set(current), "Incomplete list state")
    updates = []
    for name, names in groups.items():
        old, generation = current[name]
        require(re.fullmatch(r"0\.2\.(0|[1-9][0-9]{0,8})", old)
                and int(old.split(".")[-1]) < int(version.split(".")[-1]),
                "Refuse a stale or repeated release")
        require(type(generation) is int and generation > 0, "Missing live generation")
        data = json.loads(verified_lists[name])
        require(data["version"] == version and data["path"] == names[0]
                and [f["url"] for f in data["files"]] == names,
                "Unexpected update list")
        updates.append({"object": "releases/" + name, "ifGenerationMatch": generation,
                        "body": verified_lists[name]})
    return updates


def main():
    identity = {"version": os.environ["VERSION"], "commit": os.environ["GITHUB_SHA"],
                "run": os.environ["GITHUB_RUN_ID"], "attempt": os.environ["GITHUB_RUN_ATTEMPT"]}
    if sys.argv[1] == "record":
        target = sys.argv[2]
        data = receipt(identity, target, Path("dist"))
        output = Path(os.environ["RUNNER_TEMP"]) / f"{target}.json"
    elif sys.argv[1] == "plan":
        paths = Path("records")
        records = [json.loads((paths / f"{t}.json").read_text()) for t in TARGETS]
        data = plan(identity, records)
        output = Path("desktop-plan.json")
    else:
        raise ValueError("Unknown command")
    output.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
