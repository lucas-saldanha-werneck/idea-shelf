"""Tests for bin/idea-shelf-ideas (list and send from outside). Run: python3 tests/test_ideas_cli.py"""
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "bin", "idea-shelf-ideas")
loader = importlib.machinery.SourceFileLoader("ideas_cli", SCRIPT)
spec = importlib.util.spec_from_loader("ideas_cli", loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)


class IdeasCli(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = self.tmp.name
        self.folder = os.path.join(root, "project")
        os.makedirs(self.folder)
        self.store_dir = os.path.join(root, "store")
        self.inbox = os.path.join(root, "inbox")
        os.makedirs(self.store_dir)
        self.store = os.path.join(self.store_dir, "idea-shelf_lucas-tools-abc.json")
        data = {
            f"shelf:1797000000000002:{self.folder}": {"text": "second [ext]"},
            f"shelf:1797000000000001:{self.folder}": {"text": "first"},
            f"shelf:1797000000000003:/other": {"text": "not this folder"},
            f"ideas:{self.folder}": {"items": [{"id": 1, "text": "old  single\nkey"}], "nextId": 2},
        }
        with open(self.store, "w") as f:
            json.dump(data, f)
        with open(self.store + ".tmp.1234", "w") as f:
            f.write("{}")
        os.environ["IDEA_SHELF_STORE_DIR"] = self.store_dir
        os.environ["IDEA_SHELF_INBOX"] = self.inbox

    def tearDown(self):
        self.tmp.cleanup()

    def test_hash_matches_the_mod(self):
        # The value hooks/register.tsx's hashed() gives for this text (computed with node).
        self.assertEqual(cli.hashed("/x/" + "ação😀" * 60), "#52ffcf4743705f57")
        long_folder = "/" + "a" * 300
        self.assertTrue(cli.folder_part(long_folder).startswith("#"))
        self.assertEqual(cli.folder_part("/short"), "/short")
        # Lengths count UTF-16 units, as in JavaScript: each emoji is 2 units (146 characters, 266 units).
        emoji = "/p/" + "😀" * 120
        self.assertTrue(cli.folder_part(emoji).startswith("#"))

    def test_list_in_shelf_order_with_inbox_ideas_after(self):
        cli.write_inbox({"folder": self.folder, "text": "from the phone", "source": "t"})
        cli.write_inbox({"folder": "/other", "text": "elsewhere"})
        info = cli.listing(self.folder)
        self.assertEqual([(i["n"], i["text"], i["waiting_in_inbox"]) for i in info["ideas"]], [
            (1, "old single key", False), (2, "first", False), (3, "second [ext]", False),
            (4, "from the phone [ext]", True)])
        self.assertEqual(info["ideas"][2]["id"], 1797000000000002)
        self.assertTrue(info["ideas"][2]["ext"])

    def test_send_writes_a_request_the_mod_reads(self):
        out = cli.send(self.folder, 3, "start  with\ntests", expect_id=1797000000000002, source="t")
        with open(out["file"]) as f:
            data = json.load(f)
        self.assertEqual(data, {"folder": self.folder, "source": "t",
                                "send": {"idea": "second [ext]", "note": "start with tests", "id": 1797000000000002}})
        self.assertNotIn("text", data)  # 0.5.0 sessions skip it
        self.assertEqual(cli.listing(self.folder)["sends_waiting"][0]["idea"], "second [ext]")

    def test_send_refuses_a_changed_list_and_a_missing_number(self):
        with self.assertRaises(ValueError):
            cli.send(self.folder, 3, expect_id=99)
        with self.assertRaises(ValueError):
            cli.send(self.folder, 9)
        self.assertFalse(os.path.isdir(self.inbox) and os.listdir(self.inbox))

    def test_send_of_an_inbox_idea_has_no_id(self):
        cli.write_inbox({"folder": self.folder, "text": "from the phone"})
        out = cli.send(self.folder, 4)
        with open(out["file"]) as f:
            self.assertEqual(json.load(f)["send"], {"idea": "from the phone [ext]", "note": ""})

    def test_command_line(self):
        run = lambda *a: subprocess.run([sys.executable, SCRIPT, *a], capture_output=True, text=True)
        r = run("list", self.folder)
        self.assertEqual(r.returncode, 0)
        self.assertIn("2. first", r.stdout)
        r = run("send", self.folder, "2", "--note", "be quick", "--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["note"], "be quick")
        self.assertEqual(run("send", self.folder, "7").returncode, 1)
        self.assertEqual(json.loads(run("list", self.folder, "--json").stdout)["folder"], self.folder)

    def test_no_store_yet(self):
        os.environ["IDEA_SHELF_STORE_DIR"] = os.path.join(self.tmp.name, "none")
        self.assertEqual(cli.listing(self.folder)["ideas"], [])


if __name__ == "__main__":
    unittest.main()
