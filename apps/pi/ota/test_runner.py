import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import runner


class HealthCheck(unittest.TestCase):
    def test_only_ready_byte_and_live_child_pass(self):
        for byte, exited, expected in [(b"", False, False), (b"0", False, False),
                                        (b"1", True, False), (b"1", False, True)]:
            with self.subTest(byte=byte, exited=exited):
                child = Mock()
                child.poll.return_value = None
                if not exited:
                    child.wait.side_effect = subprocess.TimeoutExpired("test", 1)
                with patch.object(runner.select, "select", return_value=([7], [], [])), \
                        patch.object(runner.os, "read", return_value=byte):
                    self.assertEqual(runner._healthy(child, 7, 3, 1), expected)


@unittest.skipUnless(os.name == "posix", "Группы процессов и pass_fds требуют POSIX")
class TrialLaunch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.entry = self.home / "slot" / "client.py"
        self.entry.parent.mkdir()

    def launch(self, program, timeout=3):
        self.entry.write_text(
            "import os, sys, time, subprocess\n"
            "fd = int(os.environ['YUKAI_READY_FD'])\n"
            "assert os.getcwd() == os.environ['YUKAI_HOME']\n"
            "assert sys.dont_write_bytecode\n"
            "open('pid', 'w').write(str(os.getpid()))\n" + program, encoding="utf-8")
        child = runner.run_checked(Path(sys.executable), self.entry, self.home,
                                   timeout=timeout, grace=0.15)
        if child is not None:
            self.addCleanup(runner._discard, child)
        return child

    def test_ready(self):
        child = self.launch("os.write(fd, b'1'); os.close(fd); time.sleep(30)")
        self.assertIsNotNone(child)
        self.assertIsNone(child.poll())
        self.assertEqual(os.getpgid(child.pid), child.pid)

    def test_early_exit_and_missing_readiness(self):
        for program in ["sys.exit(1)", "os.write(fd, b'1'); sys.exit(2)",
                        "os.close(fd); time.sleep(30)", "os.write(fd, b'0'); time.sleep(30)"]:
            with self.subTest(program=program):
                self.assertIsNone(self.launch(program))
                with self.assertRaises(ChildProcessError):
                    os.waitpid(int((self.home / "pid").read_text()), os.WNOHANG)

    def test_timeout(self):
        start = time.monotonic()
        self.assertIsNone(self.launch("time.sleep(30)", timeout=0.15))
        self.assertLess(time.monotonic() - start, 4)

    @unittest.skipUnless(sys.platform == "linux", "Linux PR_SET_CHILD_SUBREAPER")
    def test_orphan_reaped_before_rollback(self):
        self.assertIsNone(self.launch(
            "worker = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
            "open('worker', 'w').write(str(worker.pid))\n"
            "os._exit(1)"))
        with self.assertRaises(ProcessLookupError):
            os.kill(int((self.home / "worker").read_text()), 0)

    def test_service_stop_does_not_report_failed_release(self):
        # Подобно KillMode=control-group посылаем SIGTERM и супервизору, и пробе.
        self.entry.write_text(
            "import os,time\nfrom pathlib import Path\n"
            "Path('trial-pid').write_text(str(os.getpid()))\n"
            "Path('started').touch()\ntime.sleep(10)\n")
        program = (
            "import runner, sys\nfrom pathlib import Path\n"
            "home = Path(sys.argv[1])\n"
            "p = runner.run_checked(Path(sys.executable), Path(sys.argv[2]), home)\n"
            "if not p: (home / 'rollback').touch()\n"
        )
        with subprocess.Popen([sys.executable, "-B", "-c", program, self.home, self.entry],
                              cwd=Path(__file__).parent) as supervisor:
            try:
                deadline = time.monotonic() + 3
                while not (self.home / "started").exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue((self.home / "started").exists())
            finally:
                supervisor.terminate()
                supervisor.wait(timeout=3)
                if (self.home / "started").exists():
                    os.kill(int((self.home / "trial-pid").read_text()), signal.SIGTERM)
        self.assertEqual(supervisor.returncode, -signal.SIGTERM)
        self.assertFalse((self.home / "rollback").exists())


if __name__ == "__main__":
    unittest.main()
