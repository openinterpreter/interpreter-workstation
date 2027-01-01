"""Release policy and transport. Each job receives only its own short-lived identity."""
import base64
import gzip
import hashlib
import http.client
import io
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, build_opener

BASE = "https://downloads.openinterpreter.com/releases/"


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


def objects(v):
    installers = packages(v)
    # Electron derives these URLs by adding .blockmap to the final filename.
    maps = [name + ".blockmap" for target, names in installers.items()
            if target.startswith(("windows-", "macos-")) for name in names]
    return {**installers, "blockmaps": maps}


def verify_blockmap(path, package):
    """Check the unprivileged job's gzip v2 map against the signed artifact."""
    limit = 16 * 1024 * 1024
    with gzip.open(path, "rb") as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit, "Oversized blockmap")
    doc = json.loads(data)
    require(doc["version"] == "2" and len(doc["files"]) == 1, "Invalid blockmap format")
    entry = doc["files"][0]
    sizes, checksums = entry["sizes"], entry["checksums"]
    require(entry["name"] == "file" and entry["offset"] == 0
            and isinstance(sizes, list) and isinstance(checksums, list)
            and len(sizes) == len(checksums) > 0, "Invalid blockmap entries")
    with package.open("rb") as stream:
        for size, checksum in zip(sizes, checksums):
            require(type(size) is int and 0 < size <= 32768, "Invalid block size")
            chunk = stream.read(size)
            digest = hashlib.blake2b(chunk, digest_size=18).digest()
            require(len(chunk) == size and base64.b64encode(digest).decode("ascii") == checksum,
                    f"Blockmap mismatch for {package.name}")
        require(not stream.read(1), f"Incomplete blockmap for {package.name}")


def inventory(stream):
    size, sha256, sha512 = 0, hashlib.sha256(), hashlib.sha512()
    while chunk := stream.read(1024 * 1024):
        sha256.update(chunk)
        sha512.update(chunk)
        size += len(chunk)
    require(size > 0, "Empty installer")
    return {"size": size, "sha256": sha256.hexdigest(),
            "sha512": base64.b64encode(sha512.digest()).decode("ascii")}


def feed_names(v):
    files = packages(v)
    return {"latest.yml": files["windows-x64"],
            "latest-mac.yml": files["macos-arm64"] + files["macos-x64"],
            "latest-linux.yml": [name for name in files["linux-x64"] if name.endswith(".deb")],
            "appimage-linux.yml": [name for name in files["linux-x64"] if name.endswith(".AppImage")]}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Unexpected public redirect")


def public_file(name):
    return build_opener(NoRedirect).open(BASE + name, timeout=90)


def checked_lists(version, final_files, release_date, fetch=None):
    """Only issue lists after every public object matches its final package."""
    fetch = fetch or public_file
    groups = feed_names(version)
    require(set(final_files) == {n for names in objects(version).values() for n in names},
            "Expected the complete final release")
    for name, expected in final_files.items():
        with fetch(name) as response:
            require(response.status == 200 and inventory(response) == expected,
                    f"Public bytes do not match {name}")
    # Use the JSON subset of YAML. Only basenames generated here reach the updater.
    result = {}
    for feed, names in groups.items():
        files = [{"url": name, "sha256": final_files[name]["sha256"], "sha512": final_files[name]["sha512"],
                  "size": final_files[name]["size"]} for name in names]
        result[feed] = json.dumps({"version": version, "files": files,
                                   "path": names[0], "sha512": files[0]["sha512"],
                                   "releaseDate": release_date}, indent=2) + "\n"
    return result


def list_writes(version, verified_lists, current):
    """Plan a generation-conditional replacement only for the four live lists.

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
                and [f["url"] for f in data["files"]] == names
                and data["sha512"] == data["files"][0]["sha512"]
                and all(re.fullmatch("[a-f0-9]{64}", f["sha256"]) and f["size"] > 0
                        and len(base64.b64decode(f["sha512"], validate=True)) == 64
                        for f in data["files"]),
                "Unexpected update list")
        updates.append({"object": "releases/" + name, "ifGenerationMatch": generation,
                        "body": verified_lists[name]})
    return updates


BUCKET = "interpreter-public-releases"


def storage(method, path, stream=None, length=0, media="application/octet-stream"):
    # Fixed authority, streaming request, no redirects or credentials on the command line.
    conn = http.client.HTTPSConnection("storage.googleapis.com", timeout=240)
    headers = {"Authorization": "Bearer " + os.environ["STORAGE_TOKEN"]}
    if stream is not None:
        headers.update({"Content-Type": media, "Content-Length": str(length)})
    try:
        conn.request(method, path, stream, headers)
        response = conn.getresponse()
        require(response.status in (200, 201), f"Storage {method} failed ({response.status})")
        return response.read(1024 * 1024), response.getheader("x-goog-generation")
    finally:
        conn.close()


def upload(name, stream, size, generation=0):
    key = "releases/" + name
    kind, media = "media", "application/octet-stream"
    if generation:
        # Cache policy and body must change in the same conditional write.
        kind, media = "multipart", "multipart/related; boundary=desktop-list"
        metadata = json.dumps({"name": key, "cacheControl": "no-store"})
        data = (f"--desktop-list\r\nContent-Type: application/json\r\n\r\n{metadata}\r\n"
                "--desktop-list\r\nContent-Type: application/yaml\r\n\r\n").encode()
        data += stream.read() + b"\r\n--desktop-list--\r\n"
        stream, size = io.BytesIO(data), len(data)
    query = urlencode(dict(uploadType=kind, name=key, ifGenerationMatch=generation))
    storage("POST", f"/upload/storage/v1/b/{BUCKET}/o?{query}", stream, size, media)


def current_list(name):
    obj = quote("releases/" + name, safe="")
    data, generation = storage("GET", f"/storage/v1/b/{BUCKET}/o/{obj}?alt=media")
    text = data.decode("utf-8")
    if text.lstrip().startswith("{"):
        old = json.loads(text)["version"]
    else:
        # Existing electron-builder lists have a single top-level scalar version.
        versions = re.findall(r"""^version:[ \t]*['"]?(0\.2\.\d+)['"]?[ \t]*\r?$""", text, re.M)
        require(len(versions) == 1, "Unknown current list format")
        old = versions[0]
    return old, int(generation)


def files(version, root):
    final = {}
    paths = {}
    for target, names in objects(version).items():
        for name in names:
            path = root / target.split("-")[0] / name
            paths[name] = path
            require(path.is_file() and not path.is_symlink(), f"Missing release file {name}")
            with path.open("rb") as stream:
                final[name] = inventory(stream)
    for name in objects(version)["blockmaps"]:
        verify_blockmap(paths[name], paths[name.removesuffix(".blockmap")])
    for name, item in final.items():
        with paths[name].open("rb") as stream:
            upload(name, stream, item["size"])
    manifest = f"Interpreter-{version}-checksums.json"
    data = (json.dumps(final, sort_keys=True, indent=2) + "\n").encode()
    upload(manifest, io.BytesIO(data), len(data))
    with public_file(manifest) as response:
        require(response.status == 200 and response.read(len(data) + 1) == data,
                "Public checksum manifest mismatch")
    return checked_lists(version, final, datetime.now(timezone.utc).isoformat()), data


def main():
    version = os.environ["VERSION"]
    packages(version)
    if sys.argv[1] == "files":
        feeds, checksums = files(version, Path("packages"))
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
            print("feeds=" + json.dumps(feeds), file=out)
            print("checksums=" + json.dumps(checksums.decode("utf-8")), file=out)
    elif sys.argv[1] == "lists":
        current = {name: current_list(name) for name in feed_names(version)}
        for change in list_writes(version, json.loads(os.environ["FEEDS"]), current):
            data = change["body"].encode()
            upload(change["object"].removeprefix("releases/"), io.BytesIO(data),
                   len(data), change["ifGenerationMatch"])
    else:
        raise ValueError("Unknown release job")


if __name__ == "__main__":
    main()
