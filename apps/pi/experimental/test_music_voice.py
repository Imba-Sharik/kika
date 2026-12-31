import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import fish_voice
from music_auth import SpotifyAPI, SpotifyError
from music_voice import VoiceMusic, run_with_music, speaker_active
from soloist_control import SoloistControl


class SoloistTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        self.profile = root / "profile"
        self.profile.mkdir()
        (self.profile / "ws.addr").write_text("127.0.0.1")
        (self.profile / "ws.port").write_text("23789")
        self.control = SoloistControl(root)
        self.proc = self.enterContext(patch("soloist_control.subprocess.run"))
        self.enterContext(patch("soloist_control.time.sleep"))

    def state(self, status="playing", active=True):
        return SimpleNamespace(stdout=json.dumps(dict(type="playback_state", status=status, is_active=active)))

    def test_confirm_pause(self):
        self.proc.side_effect = [self.state(), None, self.state(), self.state("paused")]
        self.assertTrue(self.control.pause())
        args = [c.args[0] for c in self.proc.call_args_list]
        self.assertEqual([a[2] for a in args], ["now", "pause", "now", "now"])
        self.assertTrue(all("127.0.0.1:23789" in a for a in args))
        self.assertNotIn("YUKAI_PASSWORD", self.proc.call_args.kwargs["env"])

    def test_do_not_claim_unconfirmed_pause(self):
        self.proc.return_value = self.state()
        self.assertFalse(self.control.pause())
        self.proc.side_effect = [self.state(active=False)]
        self.assertFalse(self.control.pause())
        self.assertEqual(self.proc.call_args.args[0][2], "now")

    def test_offline_and_nonlocal(self):
        self.proc.side_effect = OSError()
        self.assertFalse(self.control.activate())
        self.proc.reset_mock()
        (self.profile / "ws.addr").write_text("0.0.0.0")
        self.assertFalse(self.control.activate())
        self.assertFalse(self.control.pause())
        self.proc.assert_not_called()

    def test_activate_idle_device(self):
        self.proc.side_effect = [self.state("idle", False), None]
        self.assertTrue(self.control.activate())
        self.assertEqual(self.proc.call_args.args[0][2], "activate")


class SpeakerTests(unittest.TestCase):
    def test_speaker_by_alsa_name(self):
        with patch("music_voice.Path") as path:
            read = path.return_value.read_text
            read.return_value = "state: RUNNING\nowner_pid: 123"
            self.assertTrue(speaker_active())
            path.assert_called_once_with("/proc/asound/wm8960soundcard/pcm0p/sub0/status")
            read.return_value = "closed"
            self.assertFalse(speaker_active())
            read.side_effect = FileNotFoundError
            self.assertFalse(speaker_active())


class OAuthTests(unittest.TestCase):
    def test_refresh_once_and_keep_latest_token(self):
        with TemporaryDirectory() as work:
            path = Path(work) / "private" / "session"
            api = SpotifyAPI(path)
            api._request = MagicMock(side_effect=[
                {"access_token": "access1", "refresh_token": "one"}, SpotifyError(401),
                {"access_token": "access2", "refresh_token": "two"}, {"ok": True}])
            api.authorize("app", grant_type="authorization_code")
            self.assertTrue(api("GET", "me/player")["ok"])
            self.assertEqual(json.loads(path.read_text()), {"client_id": "app", "refresh_token": "two"})
            self.assertNotIn("access", path.read_text())
            self.assertEqual(api._request.call_count, 4)

    def test_no_other_hosts(self):
        api = SpotifyAPI()
        with self.assertRaises(ValueError):
            api("GET", "https://example.invalid/")


class ActivationTests(unittest.IsolatedAsyncioTestCase):
    async def test_plain_client_without_login(self):
        with TemporaryDirectory() as work, patch("music_voice.run", new_callable=AsyncMock) as run, \
                patch("music_voice.VoiceMusic") as player:
            profile = Path(work) / "session"
            with patch("music_voice.PROFILE", profile):
                await run_with_music("api", handsfree=True)
                run.assert_awaited_once_with("api", handsfree=True)
                profile.touch()
                await run_with_music("api")
                player.assert_not_called()

    async def test_configured_client_closes_monitor(self):
        with TemporaryDirectory() as work, patch("music_voice.run", new_callable=AsyncMock) as run:
            profile = Path(work) / "session"
            profile.write_text("test")
            with patch("music_voice.PROFILE", profile):
                await run_with_music("api")
                actions = run.await_args.kwargs["actions"]
                self.assertIsInstance(actions, VoiceMusic)
                self.assertTrue(actions.monitor.done())


class VoiceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.api = MagicMock()
        self.music = VoiceMusic(self.api)
        self.addAsyncCleanup(self.music.close)
        with patch.object(fish_voice.rtc, "Room"):
            self.session = fish_voice.LiveConversation(MagicMock(), MagicMock(), seed=[], actions=self.music)
        self.local = self.session.room.local_participant
        self.local.identity = "local"
        self.local.publish_data = AsyncMock()
        self.session.active = True

    async def say(self, text, segment="1", identity="local"):
        reader = SimpleNamespace(read_all=AsyncMock(return_value=text), info=SimpleNamespace(
            attributes={"lk.segment_id": segment, "lk.transcription_final": "true"}))
        await self.session.transcript(reader, identity)

    async def test_local_commands_once_and_never_forward_metadata(self):
        song = {"name": "PRIVATE-TITLE", "uri": "spotify:track:" + "a"*22}
        self.api.return_value = {"tracks": {"items": [song]}}
        await self.say("Юкай, найди песню X", identity="fish")
        self.api.assert_not_called()
        await self.say("Юкай, найди песню X")
        await self.say("Юкай, найди песню X")
        self.api.assert_called_once()
        self.session.face.music_card.assert_called_once_with("1. PRIVATE-TITLE", True)
        sent = [json.loads(c.args[0]) for c in self.local.publish_data.await_args_list]
        self.assertEqual([m["type"] for m in sent], ["user.interrupt", "user.message"])
        self.assertNotIn("PRIVATE-TITLE", sent[1]["text"])
        self.assertTrue(sent[1]["audio"])
        self.assertIn("номер", sent[1]["text"])
        self.assertEqual(self.music.parse("первую"), ("play_result", 1))

    async def test_failure_not_announced_as_success(self):
        self.api.return_value = {"devices": []}
        await self.say("Поставь на паузу")
        self.assertFalse(self.session.face.music_card.call_args.args[1])
        result = json.loads(self.local.publish_data.call_args.args[0])
        self.assertIn("выбрать колонку", result["text"])
        self.assertFalse(self.session.done.is_set())

    async def test_dont_speak_stale_result(self):
        started, resume = asyncio.Event(), asyncio.Event()

        async def slow(action):
            started.set()
            await resume.wait()
            return dict(ok=True, status="ok", message="готово")

        self.music.execute = slow
        first = asyncio.create_task(self.say("Сделай тише"))
        await asyncio.wait_for(started.wait(), 1)
        self.assertFalse(self.session.idle(self.session.last_activity + 30))
        await self.say("Который час?", "2")
        resume.set()
        await first
        self.session.face.music_card.assert_not_called()
        self.local.publish_data.assert_awaited_once()
        self.assertEqual(self.session.playback.muted_until, 0)

    async def test_no_caption_crash_on_missing_data_channel(self):
        self.local.publish_data.side_effect = RuntimeError()
        await self.say("Ты умеешь включать музыку?")
        self.session.face.music_card.assert_called_once()
        self.assertIsNone(self.session.pending_turn)
        self.assertFalse(self.session.done.is_set())
        self.api.assert_not_called()

    async def test_timer_survives_voice_pause_and_can_be_cancelled(self):
        await self.music.execute(("sleep_timer", 20))
        task = self.music.timer
        await self.say("Отмени таймер")
        await asyncio.sleep(0)
        self.assertTrue(task.cancelled())
        self.api.assert_not_called()
