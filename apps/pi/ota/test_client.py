"""Граница между загрузчиком, сборкой и реальным кодом клиента без оборудования."""

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from release import verified_release

ROOT = Path(__file__).resolve().parent.parent


class PiClientTests(unittest.TestCase):
    def test_ready_after_audio_before_network(self):
        modules = {k: MagicMock() for k in ("board", "digitalio", "sherpa_onnx", "PIL", "adafruit_rgb_display")}
        with tempfile.TemporaryDirectory() as home, patch.dict(sys.modules, modules), \
                patch.dict(os.environ, YUKAI_EMAIL="test", YUKAI_PASSWORD="test", YUKAI_HOME=home,
                           YUKAI_VOICE_MODE="legacy"):
            spec = importlib.util.spec_from_file_location("yukai_pi", ROOT / "yukai_pi.py")
            client = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(client)
            self.assertEqual(client.KWS_DIR, Path(home) / "kws")
            self.assertEqual(client.EMOTIONS_DIR, Path(home) / "emotions")
            client.Face = MagicMock()
            client.Mic = MagicMock()
            client.Mic.return_value.frame.return_value = (b"frame", [0.0], False)
            client.create_kws = MagicMock()
            client.ensure_login = MagicMock(side_effect=AssertionError("Сеть при старте"))
            with tempfile.TemporaryFile() as pipe:
                os.environ["YUKAI_READY_FD"] = str(os.dup(pipe.fileno()))
                kws = client.create_kws.return_value
                stream = kws.create_stream.return_value
                stream.accept_waveform.side_effect = lambda *_: self.assertEqual(pipe.tell(), 0)
                kws.is_ready.side_effect = StopIteration
                with self.assertRaises(StopIteration):
                    client.main()
                stream.accept_waveform.assert_called_once_with(16000, [0.0])
                self.assertNotIn("YUKAI_READY_FD", os.environ)
                pipe.seek(0)
                self.assertEqual(pipe.read(), b"1")

    @unittest.skipUnless(shutil.which("node") and (ROOT / "dist/fish_voice.py").exists(),
                         "Сначала выполните node apps/pi/build.mjs")
    def test_built_package_verifies_on_pi(self):
        # Подписываем настоящую сборку одноразовым ключом, который не выходит из Node.
        result = subprocess.check_output(["node", "--input-type=module", "-e", """
            import { generateKeyPairSync } from 'node:crypto'
            import { packageRelease } from './ota/package.mjs'
            const pair = generateKeyPairSync('ed25519')
            const key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
            const pub = pair.publicKey.export({ type: 'spki', format: 'pem' })
            const stable = packageRelease('dist', '1.2.3', key, { publicKeyPem: pub })
            process.stdout.write(JSON.stringify({ stable, pub }))
        """], cwd=ROOT, timeout=10)
        data = json.loads(result)
        release = verified_release(data["stable"].encode(), data["pub"].encode())
        self.assertEqual(release.version, "1.2.3")
        for name, content in release.files.items():
            self.assertEqual(content, (ROOT / "dist" / name).read_bytes())
