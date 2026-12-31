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
from unittest.mock import AsyncMock, MagicMock, patch

from release import verified_release

ROOT = Path(__file__).resolve().parent.parent


class PiClientTests(unittest.TestCase):
    def load_client(self):
        modules = {k: MagicMock() for k in ("board", "digitalio", "sherpa_onnx", "PIL", "adafruit_rgb_display")}
        with patch.dict(sys.modules, modules), patch.dict(os.environ, YUKAI_EMAIL="test", YUKAI_PASSWORD="test"):
            spec = importlib.util.spec_from_file_location("yukai_pi", ROOT / "yukai_pi.py")
            client = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(client)
            client.Face = MagicMock()
            client.Mic = MagicMock()
            client.create_kws = MagicMock()
            client.ensure_login = MagicMock(side_effect=AssertionError("Сеть при старте"))
            return client

    def test_fish_skips_kws_only_when_handsfree_enabled(self):
        for flag in (None, "name", "always", "unknown"):
            with self.subTest(flag=flag), patch.dict(os.environ):
                os.environ.pop("YUKAI_VOICE_MODE", None)
                os.environ["YUKAI_FISH_HANDSFREE"] = "1"  # Остался на реальной Pi с 0.1.1.
                os.environ.pop("YUKAI_FISH_ACTIVATION", None)
                if flag is not None:
                    os.environ["YUKAI_FISH_ACTIVATION"] = flag
                client = self.load_client()
                run = AsyncMock(return_value=None)
                with patch.dict(sys.modules, fish_voice=MagicMock(run=run)):
                    client.main()
                handsfree = flag == "always"
                client.Mic.assert_called_once_with(realtime=True)
                face, mic = client.Face.return_value, client.Mic.return_value
                btn = client.digitalio.DigitalInOut.return_value
                if handsfree:
                    client.create_kws.assert_not_called()
                    run.assert_awaited_once_with(client.api, face, mic, None, btn, client.wait_wake, handsfree=True)
                else:
                    client.create_kws.assert_called_once_with()
                    run.assert_awaited_once_with(client.api, face, mic, client.create_kws.return_value, btn,
                                                 client.wait_wake)

    def test_fish_waits_offline_and_keeps_last_half_second_of_wake(self):
        client = self.load_client()
        mic, kws = client.Mic.return_value, client.create_kws.return_value
        mic.frame_sec = 0.020
        mic.frame.side_effect = [(i, [0.0] * 320, False) for i in range(55)]
        kws.is_ready.side_effect = [False] * 54 + [True]
        kws.get_result.return_value = "YUKAI"
        with tempfile.TemporaryFile() as pipe, patch.dict(os.environ, YUKAI_READY_FD=str(os.dup(pipe.fileno()))):
            event, seed = client.wait_wake(mic, kws, MagicMock(value=True))
            self.assertEqual((event, seed), ("wake", list(range(30, 55))))
            pipe.seek(0)
            self.assertEqual(pipe.read(), b"1")
            client.ensure_login.assert_not_called()

    def test_ready_after_audio_before_network(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, YUKAI_HOME=home,
                YUKAI_VOICE_MODE="legacy", YUKAI_FISH_ACTIVATION="always"):
            client = self.load_client()
            self.assertEqual(client.KWS_DIR, Path(home) / "kws")
            self.assertEqual(client.EMOTIONS_DIR, Path(home) / "emotions")
            client.Mic.return_value.frame_sec = 512 / 16000
            client.Mic.return_value.frame.return_value = (b"frame", [0.0], False)
            with tempfile.TemporaryFile() as pipe:
                os.environ["YUKAI_READY_FD"] = str(os.dup(pipe.fileno()))
                kws = client.create_kws.return_value
                stream = kws.create_stream.return_value
                stream.accept_waveform.side_effect = lambda *_: self.assertEqual(pipe.tell(), 0)
                kws.is_ready.side_effect = StopIteration
                with self.assertRaises(StopIteration):
                    client.main()
                client.Mic.assert_called_once_with(realtime=False)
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
