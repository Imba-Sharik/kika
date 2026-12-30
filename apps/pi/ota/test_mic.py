"""Остановка потока микрофона во время пробного запуска на Pi."""

import os
import queue
import runpy
import sys
import unittest
from array import array
from pathlib import Path
from unittest.mock import MagicMock, patch


class MicrophoneTests(unittest.TestCase):
    def setUp(self):
        modules = {k: MagicMock() for k in ("board", "digitalio", "sherpa_onnx", "PIL", "adafruit_rgb_display")}
        with patch.dict(sys.modules, modules), patch.dict(os.environ, YUKAI_EMAIL="test", YUKAI_PASSWORD="test"):
            client = runpy.run_path(str(Path(__file__).resolve().parents[1] / "yukai_pi.py"))
        self.assertTrue(0 < client["MIC_FRAME_TIMEOUT"] <= 5)
        self.mic = object.__new__(client["Mic"])
        self.mic.vad = MagicMock()
        self.mic.vad.is_speech_detected.return_value = False
        self.mic.proc = MagicMock()
        self.mic.q = MagicMock()
        self.mic.q.get.side_effect = [array("h", [0] * client["MIC_FRAME"]), queue.Empty]
        # Тишина всё равно даёт нормальные кадры от arecord.
        self.assertFalse(self.mic.frame()[2])
        self.mic.q.get.assert_called_once_with(timeout=client["MIC_FRAME_TIMEOUT"])

    def test_arecord_exited_after_first_frame(self):
        self.mic.proc.poll.return_value = 1
        with self.assertRaisesRegex(RuntimeError, "arecord.*1"):
            self.mic.frame()

    def test_arecord_stalled_after_first_frame(self):
        self.mic.proc.poll.return_value = None
        with self.assertRaisesRegex(TimeoutError, "Микрофон"):
            self.mic.frame()
