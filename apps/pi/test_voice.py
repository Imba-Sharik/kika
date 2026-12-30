import io
import json
import unittest

import fish_voice


class PiTests(unittest.IsolatedAsyncioTestCase):
    async def test_voice(self):
        info = {"transport": "livekit", "livekit_url": "wss://example.org", "token": "test"}
        self.assertEqual(fish_voice.token(lambda *args: io.BytesIO(json.dumps(info).encode())), info)
        source = fish_voice.rtc.AudioSource(16000, 1, queue_size_ms=120)
        await source.capture_frame(fish_voice.rtc.AudioFrame(bytes(1024), 16000, 1, 512))
        await source.aclose()
