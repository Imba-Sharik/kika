import json
import subprocess
import unittest
from unittest.mock import patch

import install_local
import launcher
import test_launcher


class LocalInstallTests(unittest.TestCase):
    def setUp(self):
        # Эмулируем последующий запуск тем же стендом, что и в тестах загрузчика.
        self.pi = test_launcher.LauncherTests()
        self.addCleanup(self.pi.doCleanups)
        self.pi.setUp()
        key = self.pi.home / "signing.pub"
        key.write_bytes(self.pi.pem)
        self.store = self.pi.store
        self.enterContext(patch.multiple(launcher, STORE=self.store, HOME=self.pi.home, KEY=key))
        self.enterContext(patch.object(launcher, "download", side_effect=AssertionError("Сеть")))
        self.enterContext(patch.object(launcher, "run_checked", side_effect=AssertionError("Запуск")))
        self.commands = {
            "/usr/bin/findmnt": b"ext4\n",
            "/usr/bin/systemctl": b"ActiveState=inactive\nLoadState=loaded\n",
        }
        self.command = self.enterContext(patch.object(
            subprocess, "check_output", side_effect=lambda args, timeout: self.commands[args[0]],
        ))
        self.current = self.store / "1.8.0.json"
        self.current.write_bytes(self.pi.package("1.8.0"))
        launcher.State("1.9.0", "1.8.0").commit(self.store)
        self.path = self.pi.home / "local.json"
        self.path.write_bytes(self.pi.package("1.10.0"))

    def reject(self):
        def snapshot():
            return {p.name: p.read_bytes() for p in self.store.iterdir()}

        before = snapshot()
        with self.assertRaises((ValueError, OSError, subprocess.SubprocessError)):
            install_local.stage(self.path)
        self.assertEqual(snapshot(), before)

    def test_staged_version_and_service_rollback(self):
        install_local.stage(self.path)
        self.assertEqual((self.store / "1.10.0.json").read_bytes(), self.path.read_bytes())
        for name in launcher.STATE_FILES:
            self.assertEqual(launcher.State._read(self.store / name),
                             launcher.State("1.10.0", "1.10.0", "1.8.0"))
        self.assertEqual(self.pi.boot(fail=["1.10.0"]), ("1.8.0", ["1.10.0", "1.8.0"]))
        self.assertEqual(launcher.State.load(self.store), launcher.State("1.10.0", "1.8.0"))

    def test_missing_mount_or_running_service(self):
        self.command.side_effect = [
            subprocess.CalledProcessError(1, "findmnt"), b"overlay",
            b"ext4", b"LoadState=loaded\nActiveState=active",
        ]
        for _ in range(3):
            self.reject()
        self.assertIn("-M", self.command.call_args_list[0].args[0])

    def test_invalid_candidate(self):
        forged = json.loads(self.path.read_bytes())
        forged["signature"] = json.loads(self.current.read_bytes())["signature"]
        for candidate in (self.pi.package("1.8.1"), self.pi.package("1.9.0"),
                          self.pi.package("2.0.0", b"other"), json.dumps(forged).encode()):
            self.path.write_bytes(candidate)
            self.reject()

    def test_unusable_fallback(self):
        for fallback in (self.pi.package("1.7.0"), self.pi.package("1.8.0", b"other"), b"bad"):
            self.current.write_bytes(fallback)
            self.reject()
        self.current.unlink()
        self.reject()
        launcher.State().commit(self.store)
        self.reject()

    def test_failed_write_preserves_state(self):
        with patch.object(launcher, "atomic_write", side_effect=OSError):
            self.reject()
