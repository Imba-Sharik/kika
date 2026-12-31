"""Захват звука и остановка потока микрофона на Pi."""

import io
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
            self.client = runpy.run_path(str(Path(__file__).resolve().parents[1] / "yukai_pi.py"))

    def capture(self, stereo, *, handsfree=False):
        with patch("subprocess.Popen") as popen, patch("threading.Thread"):
            popen.return_value.stdout = io.BytesIO(stereo.tobytes())
            mic = self.client["Mic"](realtime=handsfree)
            mic._read()
            return mic, popen.call_args.args[0]

    def test_handsfree_pcm_keeps_recent_left_frames_without_vad(self):
        stereo = array("h")
        for i in range(6):
            stereo.extend([i, -1000] * 320)
        mic, cmd = self.capture(stereo, handsfree=True)
        self.assertEqual(cmd[cmd.index("-c") + 1], "2")
        self.assertEqual(cmd[cmd.index("-F") + 1], "10000")
        self.assertEqual(cmd[cmd.index("-B") + 1], "80000")
        self.assertEqual(mic.q.qsize(), 5)
        for i in range(1, 6):
            self.assertEqual(mic.read_pcm(), array("h", [i] * 320))
        mic.vad.accept_waveform.assert_not_called()

    def test_wake_frame_runs_silero_on_512_samples(self):
        mic, cmd = self.capture(array("h", [-16384, 1] * 512))
        self.assertNotIn("-F", cmd)
        self.assertNotIn("-B", cmd)
        mic.vad.is_speech_detected.return_value = True
        self.assertEqual(mic.frame(), (array("h", [-16384] * 512), [-0.5] * 512, True))
        mic.vad.accept_waveform.assert_called_once_with([-0.5] * 512)

    def test_fish_wake_word_accumulates_whole_silero_windows(self):
        mic, _ = self.capture(array("h", [8192, 1] * (320 * 5)), handsfree=True)
        for _ in range(5):
            self.assertEqual(len(mic.frame()[1]), 320)
        self.assertEqual(mic.vad.accept_waveform.call_count, 3)
        for call in mic.vad.accept_waveform.call_args_list:
            self.assertEqual(call.args[0], [0.25] * 512)
        self.assertEqual(len(mic.vad_pending), 64)
        mic.drain()
        self.assertEqual(mic.vad_pending, [])

    def test_wait_wake_keeps_audio_during_model_warmup_then_restores_live_limit(self):
        mic, _ = self.capture(array("h", [0, 0] * 320), handsfree=True)
        mic.frame()
        samples = array("h")
        for i in range(50):
            samples.extend([i, 0] * 320)
        mic.proc.stdout = io.BytesIO(samples.tobytes())
        mic._read()
        self.assertEqual(mic.q.qsize(), 50)
        self.assertEqual(mic.read_pcm()[0], 0)
        self.assertEqual(mic.queue_limit, 5)

    def test_kws_searches_six_paths_with_guard_for_the_old_threshold(self):
        create = self.client["create_kws"]
        create()
        args = create.__globals__["sherpa_onnx"].KeywordSpotter.call_args.kwargs
        self.assertEqual(args["max_active_paths"], 6)
        self.assertGreaterEqual(args["keywords_threshold"], 0.18)

    def test_arecord_exited_or_stalled_after_first_frame(self):
        timeout = self.client["MIC_FRAME_TIMEOUT"]
        self.assertTrue(0 < timeout <= 5)
        for handsfree in (False, True):
            with self.subTest(handsfree=handsfree):
                # Тишина всё равно даёт нормальные кадры от arecord.
                size = 320 if handsfree else 512
                mic, _ = self.capture(array("h", [0, 0] * size), handsfree=handsfree)
                read = mic.read_pcm if handsfree else mic.frame
                read()
                with patch.object(mic.q, "get", side_effect=queue.Empty) as get:
                    mic.proc.poll.return_value = 1
                    with self.assertRaisesRegex(RuntimeError, "arecord.*1"):
                        read()
                    get.assert_called_once_with(timeout=timeout)
                    mic.proc.poll.return_value = None
                    with self.assertRaisesRegex(TimeoutError, "Микрофон"):
                        read()
