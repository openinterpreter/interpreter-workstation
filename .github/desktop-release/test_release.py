import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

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
        self.args = dict(event=self.event, previous=dict(publicVersion="0.2.285"),
                         current=dict(publicVersion="0.2.286"), files={"package.json", "RELEASE_NOTES.md"},
                         notes="<!-- release-notes-for: 0.2.286 -->\n\n## What's new\n\n- Change",
                         pull=self.pull, tip=self.sha)

    def test_trusted_bump(self):
        self.assertEqual(gate.authorize(**self.args), "0.2.286")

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
            dict(previous={"publicVersion": "0.2.286"}),
            dict(previous={"publicVersion": "0.2.287"}),
            dict(current={"publicVersion": "0.2.286", "scripts": {}}),
            dict(files=self.args["files"] | {"extra.py"}),
        ]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                gate.authorize(**{**self.args, **changes})


class Download(io.BytesIO):
    status = 200


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.v = "0.2.286"
        self.source = {"version": self.v, "commit": "a" * 40, "run": "123", "attempt": "1"}
        self.records = []
        self.final = {}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for target, names in release.packages(self.v).items():
                for name in names:
                    (root / name).write_bytes(b"before signing")
                    self.final[name] = release.inventory(io.BytesIO(name.encode()))
                self.records.append(release.receipt(self.source, target, root))

    def test_all_targets_same_run_and_versioned_creates_only(self):
        plan = release.plan(self.source, self.records)
        self.assertEqual(plan["mode"], "plan-only")
        self.assertEqual(plan["jobs"]["lists"], ["public-readback", "website-pr"])
        self.assertEqual(len(plan["website"]["urls"]), 5)
        self.assertEqual(len(plan["createOnly"]), 7)
        for item in plan["createOnly"]:
            self.assertEqual(item["ifGenerationMatch"], 0)
            self.assertIn(self.v, item["object"])
            self.assertNotIn("latest", item["object"])
        for records in [self.records[:-1], self.records + self.records[:1],
                        [{**self.records[0], "source": {**self.source, "run": "456"}}] + self.records[1:]]:
            with self.assertRaises(ValueError):
                release.plan(self.source, records)

    def test_lists_use_public_final_bytes_and_bare_names(self):
        fetch = Mock(side_effect=lambda name: Download(name.encode()))
        lists = release.checked_lists(self.v, self.final, "2027-01-01T00:00:00Z", fetch)
        self.assertEqual(fetch.call_count, len(self.final))
        self.assertEqual(set(lists), {"latest.yml", "latest-mac.yml", "latest-linux.yml"})
        for text in lists.values():
            parsed = json.loads(text)
            self.assertEqual(parsed["path"], parsed["files"][0]["url"])
            for row in parsed["files"]:
                self.assertNotIn("/", row["url"])
                self.assertEqual(row["sha512"], self.final[row["url"]]["sha512"])

    def test_live_lists_require_forward_version_and_known_generations(self):
        lists = release.checked_lists(self.v, self.final, "2027-01-01T00:00:00Z",
                                      lambda name: Download(name.encode()))
        current = {name: ("0.2.285", i) for i, name in enumerate(lists, 1)}
        writes = release.list_writes(self.v, lists, current)
        self.assertEqual([w["ifGenerationMatch"] for w in writes], [1, 2, 3])
        for invalid in [("0.2.285", 0), ("0.2.286", 1), ("0.2.287", 2)]:
            with self.assertRaises(ValueError):
                release.list_writes(self.v, lists, {**current, "latest.yml": invalid})
        lists["latest.yml"] = lists["latest.yml"].replace("Interpreter-", release.BASE + "Interpreter-")
        with self.assertRaises(ValueError):
            release.list_writes(self.v, lists, current)

    def test_no_list_if_one_public_download_differs(self):
        def fetch(name):
            return Download(b"truncated" if name.endswith(".deb") else name.encode())
        with self.assertRaisesRegex(ValueError, "Public bytes"):
            release.checked_lists(self.v, self.final, "2027-01-01T00:00:00Z", fetch)
        with self.assertRaisesRegex(ValueError, "complete"):
            release.checked_lists(self.v, {}, "2027-01-01T00:00:00Z", fetch)


if __name__ == "__main__":
    unittest.main()
