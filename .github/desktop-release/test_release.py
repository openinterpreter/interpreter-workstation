import base64
import gzip
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

import gate
import release


class PushTests(unittest.TestCase):
    def setUp(self):
        self.repo = dict(id=gate.REPO_ID, full_name=gate.REPO, owner=dict(id=gate.OWNER_ID), fork=False)
        self.sha = "a" * 40
        self.event = dict(repository=self.repo, ref=gate.REF, sender=dict(id=gate.RELEASER_ID),
                          created=False, forced=False, deleted=False, after=self.sha)
        self.pull = dict(merged=True, merge_commit_sha=self.sha, head=dict(repo=self.repo),
                         base=dict(ref="main", repo=self.repo), user=dict(id=gate.RELEASER_ID),
                         merged_by=dict(id=gate.RELEASER_ID))
        self.args = dict(event=self.event, previous=dict(publicVersion="0.2.287"),
                         current=dict(publicVersion="0.2.288"), files={"package.json", "RELEASE_NOTES.md"},
                         notes="<!-- release-notes-for: 0.2.288 -->\n\n## What's new\n\n- Change",
                         pull=self.pull, tip=self.sha)

    def test_trusted_bump(self):
        self.assertEqual(gate.authorize(**self.args), "0.2.288")

    def test_manual_releases_are_below_the_automation_floor(self):
        for target in ("0.2.286", "0.2.287"):
            with self.subTest(target=target):
                with self.assertRaisesRegex(ValueError, "above 0.2.287"):
                    gate.authorize(**{**self.args, "previous": {"publicVersion": "0.2.285"},
                                      "current": {"publicVersion": target},
                                      "notes": self.args["notes"].replace("0.2.288", target)})
                with self.assertRaisesRegex(ValueError, "Invalid desktop release"):
                    release.packages(target)

    def test_wrong_origin_or_unrelated_changes(self):
        for changes in [
            dict(event={**self.event, "forced": True}),
            dict(event={**self.event, "ref": "refs/tags/main"}),
            dict(event={**self.event, "sender": {"id": 1}}),
            dict(pull={**self.pull, "head": {"repo": {"id": 1}}}),
            dict(pull={**self.pull, "user": {"id": 1}}),
            dict(pull={**self.pull, "merged_by": {"id": 1}}),
            dict(pull={**self.pull, "merged": False}),
            dict(tip="b" * 40), dict(notes="old"),
            dict(previous={"publicVersion": "0.2.288"}),
            dict(previous={"publicVersion": "0.2.289"}),
            dict(current={"publicVersion": "0.2.288", "scripts": {}}),
            dict(files=self.args["files"] | {"extra.py"}),
        ]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                gate.authorize(**{**self.args, **changes})


class Download(io.BytesIO):
    status = 200


def fixture(name):
    if not name.endswith(".blockmap"):
        return name.encode()
    package = name.removesuffix(".blockmap").encode()
    digest = hashlib.blake2b(package, digest_size=18).digest()
    entry = {"name": "file", "offset": 0, "sizes": [len(package)],
             "checksums": [base64.b64encode(digest).decode("ascii")]}
    return gzip.compress(json.dumps({"version": "2", "files": [entry]}).encode(), mtime=0)


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.v = "0.2.288"
        self.final = {name: release.inventory(io.BytesIO(fixture(name)))
                      for names in release.objects(self.v).values() for name in names}

    def test_create_only_then_download_every_file(self):
        stored = {}
        fetched = set()

        def store(method, path, body, size, media):
            params = parse_qs(urlsplit(path).query)
            self.assertEqual(method, "POST")
            self.assertEqual(params["ifGenerationMatch"], ["0"])
            name = params["name"][0].removeprefix("releases/")
            self.assertIn(self.v, name)
            stored[name] = body.read()
            self.assertEqual(size, len(stored[name]))

        def fetch(name):
            self.assertEqual(len(stored), 13)
            fetched.add(name)
            return Download(stored[name])

        with tempfile.TemporaryDirectory() as tmp, patch.object(release, "storage", store), \
                patch.object(release, "public_file", fetch):
            root = Path(tmp)
            for target, names in release.objects(self.v).items():
                folder = root / target.split("-")[0]
                folder.mkdir(exist_ok=True)
                for name in names:
                    (folder / name).write_bytes(fixture(name))
            sidecar = root / "blockmaps" / f"Interpreter-win-x64-{self.v}.exe.blockmap"
            sidecar.write_bytes(fixture(f"Interpreter-mac-x64-{self.v}.zip.blockmap"))
            with self.assertRaisesRegex(ValueError, "Blockmap mismatch"):
                release.files(self.v, root)
            self.assertFalse(stored)
            sidecar.write_bytes(fixture(sidecar.name))
            lists, checksums = release.files(self.v, root)
            self.assertEqual(checksums, stored[f"Interpreter-{self.v}-checksums.json"])
            self.assertEqual(json.loads(stored[f"Interpreter-{self.v}-checksums.json"]), self.final)
            self.assertEqual(len(lists), 4)

            # Both Linux packages remain public, but DebUpdater requires one DEB.
            appimage = f"Interpreter-linux-x86_64-{self.v}.AppImage"
            deb = f"Interpreter-linux-amd64-{self.v}.deb"
            for name in (appimage, deb):
                self.assertIn(name, fetched)
                self.assertIn(name, self.final)
            linux = json.loads(lists["latest-linux.yml"])
            self.assertEqual(linux["files"], [{"url": deb, **self.final[deb]}])
            self.assertEqual(linux["path"], deb)
            self.assertEqual(linux["sha512"], self.final[deb]["sha512"])

            sidecar.unlink()
            with self.assertRaisesRegex(ValueError, "Missing release file"):
                release.files(self.v, root)

    def test_existing_yaml_and_new_json_lists(self):
        for body in [b"version: 0.2.287\nfiles: []", b'{"version":"0.2.287"}']:
            with patch.object(release, "storage", return_value=(body, "123")):
                self.assertEqual(release.current_list("latest.yml"), ("0.2.287", 123))
        with patch.object(release, "storage") as store:
            release.upload("latest.yml", io.BytesIO(b"{}"), 2, 123)
            self.assertIn("ifGenerationMatch=123", store.call_args.args[1])
            self.assertIn("releases%2Flatest.yml", store.call_args.args[1])

    def test_lists_use_public_final_bytes_and_bare_names(self):
        fetch = Mock(side_effect=lambda name: Download(fixture(name)))
        lists = release.checked_lists(self.v, self.final, "2027-01-01T00:00:00Z", fetch)
        self.assertEqual(fetch.call_count, len(self.final))
        self.assertEqual(set(lists), {"latest.yml", "latest-mac.yml", "latest-linux.yml", "appimage-linux.yml"})
        self.assertEqual({n for n in self.final if n.endswith(".blockmap")}, {
            f"Interpreter-win-x64-{self.v}.exe.blockmap",
            *(f"Interpreter-mac-{arch}-{self.v}.zip.blockmap" for arch in ("arm64", "x64")),
            *(f"Interpreter-{arch}-{self.v}.dmg.blockmap" for arch in ("arm64", "x64")),
        })
        for text in lists.values():
            self.assertNotIn(".blockmap", text)
            parsed = json.loads(text)
            self.assertEqual(parsed["path"], parsed["files"][0]["url"])
            for row in parsed["files"]:
                self.assertNotIn("/", row["url"])
                self.assertEqual(row["sha256"], self.final[row["url"]]["sha256"])
                self.assertEqual(row["sha512"], self.final[row["url"]]["sha512"])

    def test_linux_lists_select_one_format_each_and_require_both_generations(self):
        lists = release.checked_lists(self.v, self.final, "2027-01-01T00:00:00Z",
                                      lambda name: Download(fixture(name)))
        current = {name: ("0.2.287", i) for i, name in enumerate(lists, 1)}
        writes = {w["object"]: w for w in release.list_writes(self.v, lists, current)}
        for name, package in [("latest-linux.yml", f"Interpreter-linux-amd64-{self.v}.deb"),
                              ("appimage-linux.yml", f"Interpreter-linux-x86_64-{self.v}.AppImage")]:
            write = writes["releases/" + name]
            self.assertEqual(write["ifGenerationMatch"], current[name][1])
            feed = json.loads(write["body"])
            self.assertEqual(feed["files"], [{"url": package, **self.final[package]}])
            self.assertEqual(feed["path"], package)
            self.assertEqual(feed["sha512"], self.final[package]["sha512"])
        with self.assertRaisesRegex(ValueError, "Unexpected update list"):
            release.list_writes(self.v, {**lists, "appimage-linux.yml": lists["latest-linux.yml"]}, current)
        del current["appimage-linux.yml"]
        with self.assertRaisesRegex(ValueError, "Incomplete list state"):
            release.list_writes(self.v, lists, current)

    def test_live_lists_require_forward_version_and_known_generations(self):
        lists = release.checked_lists(self.v, self.final, "2027-01-01T00:00:00Z",
                                      lambda name: Download(fixture(name)))
        current = {name: ("0.2.287", i) for i, name in enumerate(lists, 1)}
        writes = release.list_writes(self.v, lists, current)
        self.assertEqual([w["ifGenerationMatch"] for w in writes], [1, 2, 3, 4])
        for invalid in [("0.2.287", 0), ("0.2.288", 1), ("0.2.289", 2)]:
            with self.assertRaises(ValueError):
                release.list_writes(self.v, lists, {**current, "latest.yml": invalid})
        lists["latest.yml"] = lists["latest.yml"].replace("Interpreter-", release.BASE + "Interpreter-")
        with self.assertRaises(ValueError):
            release.list_writes(self.v, lists, current)

    def test_no_list_if_one_public_download_differs(self):
        for suffix in (".deb", ".AppImage", ".zip.blockmap"):
            def fetch(name):
                return Download(b"truncated" if name.endswith(suffix) else fixture(name))
            with self.subTest(suffix=suffix), self.assertRaisesRegex(ValueError, "Public bytes"):
                release.checked_lists(self.v, self.final, "2027-01-01T00:00:00Z", fetch)
        missing = self.final.copy()
        del missing[f"Interpreter-x64-{self.v}.dmg.blockmap"]
        with self.assertRaisesRegex(ValueError, "complete"):
            release.checked_lists(self.v, missing, "2027-01-01T00:00:00Z", fetch)
        with self.assertRaisesRegex(ValueError, "complete"):
            release.checked_lists(self.v, {}, "2027-01-01T00:00:00Z", fetch)


if __name__ == "__main__":
    unittest.main()
