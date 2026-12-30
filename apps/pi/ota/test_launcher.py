import json
import os
import subprocess
import sys
import tempfile
import unittest
from base64 import b64encode
from pathlib import Path
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

import launcher
import runner
from release import FILES


def encode(data):
    return b64encode(data).decode()


class LauncherTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.store = self.home / "cache"
        self.store.mkdir()
        (self.home / ".env").write_bytes(b"local")
        (self.home / "requirements-voice.txt").write_bytes(b"deps\r\n")
        self.key = Ed25519PrivateKey.generate()
        self.pem = self.key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo)

    def package(self, version, deps=b"deps\n", program=b"pass"):
        files = {name: encode(b"pass") for name in FILES}
        files["requirements-voice.txt"] = encode(deps)
        files["yukai_pi.py"] = encode(program)
        body = json.dumps(dict(schema=1, version=version, files=files)).encode()
        return json.dumps(dict(payload=encode(body), signature=encode(self.key.sign(body)))).encode()

    def boot(self, package=None, fail=()):
        attempts = []

        def start(python, entry, home):
            self.assertEqual(home, self.home)
            self.assertEqual(python, home / "bin/python")
            self.assertEqual({f.name for f in entry.parent.iterdir()}, FILES)
            version = entry.parent.name
            attempts.append(version)
            return None if version in fail else version

        with tempfile.TemporaryDirectory() as work, \
                patch.object(launcher, "download", return_value=package,
                             side_effect=None if package else subprocess.TimeoutExpired("fetch", 12)), \
                patch.object(launcher, "run_checked", start):
            child = launcher.select_and_start(self.home, self.store, Path(work), self.pem)
        self.assertEqual((self.home / ".env").read_bytes(), b"local")
        self.assertEqual((self.home / "requirements-voice.txt").read_bytes(), b"deps\r\n")
        return child, attempts

    def test_first_boot_offline_or_unsigned_uses_factory(self):
        self.assertEqual(self.boot(), (None, []))
        self.assertEqual(self.boot(b"bad"), (None, []))
        self.assertEqual(list(self.store.iterdir()), [])

    def test_upgrade_offline_downgrade_and_pruning(self):
        for version in ("1.0.0", "1.9.0", "1.10.0"):
            self.assertEqual(self.boot(self.package(version)), (version, [version]))
        self.assertEqual(self.boot(), ("1.10.0", ["1.10.0"]))
        self.assertEqual(self.boot(self.package("1.8.0")), ("1.10.0", ["1.10.0"]))
        self.assertEqual({p.name for p in self.store.iterdir()},
                         {"state.json", "state.backup.json", "1.9.0.json", "1.10.0.json"})

    def test_missing_or_invalid_copy_is_repaired_offline(self):
        self.boot(self.package("1.0.0"))
        primary, backup = (self.store / name for name in launcher.STATE_FILES)
        original = primary.read_bytes()
        for path in (primary, backup):
            for damage in (None, b"{", b"0" * 1025):
                if damage is None:
                    path.unlink()
                else:
                    path.write_bytes(damage)
                self.assertEqual(self.boot(), ("1.0.0", ["1.0.0"]))
                self.assertEqual(path.read_bytes(), original)

    def test_larger_highest_wins_even_in_backup(self):
        self.boot(self.package("1.0.0"))
        primary, backup = (self.store / name for name in launcher.STATE_FILES)
        earlier = primary.read_bytes()
        failed = self.package("1.1.0")
        self.boot(failed, fail=["1.1.0"])
        latest = primary.read_bytes()
        for path in (primary, backup):
            path.write_bytes(earlier)
            self.assertEqual(self.boot(failed), ("1.0.0", ["1.0.0"]))
            self.assertEqual(path.read_bytes(), latest)

    def test_missing_both_copies_keeps_cache_and_skips_unconfirmed_package(self):
        self.boot(self.package("1.0.0"))
        orphan = self.store / "2.0.0.json"
        orphan.write_bytes(self.package("2.0.0"))
        for name in launcher.STATE_FILES:
            (self.store / name).unlink()
        for corrupt in (False, True):
            if corrupt:
                for name in launcher.STATE_FILES:
                    (self.store / name).write_bytes(b"{")
            with self.assertRaises(ValueError):
                self.boot(self.package("0.1.0"))
            self.assertTrue((self.store / "1.0.0.json").exists())
            self.assertTrue(orphan.exists())

    def test_interrupted_first_trial_can_retry(self):
        update = self.package("1.0.0")
        with tempfile.TemporaryDirectory() as work, patch.object(launcher, "download", return_value=update), \
                patch.object(launcher, "run_checked", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                launcher.select_and_start(self.home, self.store, Path(work), self.pem)
        self.assertEqual(self.boot(), (None, []))
        self.assertEqual(self.boot(update), ("1.0.0", ["1.0.0"]))

    def test_bad_candidate_not_tried_again(self):
        self.boot(self.package("1.0.0"))
        release = self.package("1.1.0")
        self.assertEqual(self.boot(release, fail=["1.1.0"]), ("1.0.0", ["1.1.0", "1.0.0"]))
        self.assertEqual(self.boot(release), ("1.0.0", ["1.0.0"]))
        self.assertEqual(self.boot(self.package("1.1.1")), ("1.1.1", ["1.1.1"]))

    def test_stored_signature_and_pinned_version(self):
        self.boot(self.package("1.0.0"))
        self.boot(self.package("2.0.0"))
        (self.store / "2.0.0.json").write_bytes(self.package("9.0.0"))
        self.assertEqual(self.boot(), ("1.0.0", ["1.0.0"]))
        self.assertEqual(self.boot(self.package("2.0.0")), ("1.0.0", ["1.0.0"]))
        (self.store / "1.0.0.json").write_bytes(b'{"signature":"invalid"}')
        self.assertEqual(self.boot(), (None, []))

    def test_active_stops_starting(self):
        self.boot(self.package("1.0.0"))
        self.boot(self.package("2.0.0"))
        self.assertEqual(self.boot(fail=["2.0.0"]), ("1.0.0", ["2.0.0", "1.0.0"]))
        self.assertEqual(self.boot(), ("1.0.0", ["1.0.0"]))

    def test_incompatible_dependencies_do_not_modify_venv(self):
        self.boot(self.package("1.0.0"))
        self.assertEqual(self.boot(self.package("2.0.0", b"other")), ("1.0.0", ["1.0.0"]))

    def test_storage_failure_and_interrupted_commit(self):
        self.boot(self.package("1.0.0"))
        with patch.object(launcher, "atomic_write", side_effect=OSError):
            self.assertEqual(self.boot(self.package("2.0.0")), ("1.0.0", ["1.0.0"]))
        replace = os.replace

        def fail_pointer(src, dest):
            if dest.name == "state.json":
                raise OSError("disk full")
            replace(src, dest)

        with patch.object(os, "replace", fail_pointer):
            self.assertEqual(self.boot(self.package("2.0.0")), ("2.0.0", ["2.0.0"]))
        self.assertEqual(self.boot(), ("1.0.0", ["1.0.0"]))
        self.assertFalse((self.store / "2.0.0.json").exists())

    def test_invalid_state_cannot_select_a_path(self):
        state = dict(highest="1.0.0", active="../file", previous=None)
        (self.store / "state.json").write_text(json.dumps(state))
        with self.assertRaises(ValueError):
            self.boot(self.package("1.1.0"))

    def test_missing_mount_does_not_use_overlay(self):
        with patch.dict(os.environ, YUKAI_OTA_MOUNT="1"), patch.object(sys, "argv", ["launcher"]), \
                patch.object(Path, "is_mount", return_value=False), patch.object(launcher, "factory") as factory, \
                patch.object(launcher, "download") as download:
            launcher.main()
        factory.assert_called_once()
        download.assert_not_called()

    def test_fetch_has_no_account_settings(self):
        with patch.dict(os.environ, YUKAI_PASSWORD="test"), patch.object(subprocess, "run") as command:
            launcher.download()
        self.assertNotIn("YUKAI_PASSWORD", command.call_args.kwargs["env"])
        self.assertEqual(command.call_args.kwargs["timeout"], 12)

    @unittest.skipUnless(os.name == "posix", "Нужны файловые дескрипторы POSIX")
    def test_real_process_rollback(self):
        program = b"""
import os, time, fish_voice
assert os.environ["YUKAI_HOME"] == os.getcwd()
os.write(int(os.environ["YUKAI_READY_FD"]), b"1")
time.sleep(30)
"""
        (self.home / "bin").mkdir()
        (self.home / "bin/python").symlink_to(sys.executable)

        def trial(*args):
            return runner.run_checked(*args, timeout=3, grace=0.1)

        for data in (self.package("1.0.0", program=program), self.package("1.1.0", program=b"exit(1)")):
            with tempfile.TemporaryDirectory() as work, patch.object(launcher, "download", return_value=data), \
                    patch.object(launcher, "run_checked", trial):
                child = launcher.select_and_start(self.home, self.store, Path(work), self.pem)
                self.assertIsNotNone(child)
                try:
                    self.assertEqual(child.args[-1].parent.name, "1.0.0")
                    self.assertIsNone(child.poll())
                finally:
                    runner._discard(child)
