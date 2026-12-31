import asyncio
import io
import json
import os
import tempfile
import unittest
from array import array
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import fish_voice


class PiTests(unittest.IsolatedAsyncioTestCase):
    async def test_voice(self):
        info = {"transport": "livekit", "livekit_url": "wss://example.org", "token": "test"}
        self.assertEqual(fish_voice.token(lambda *args: io.BytesIO(json.dumps(info).encode())), info)
        source = fish_voice.rtc.AudioSource(16000, 1, queue_size_ms=120)
        await source.capture_frame(fish_voice.rtc.AudioFrame(bytes(1024), 16000, 1, 512))
        await source.aclose()

    def test_echo_blocks(self):
        echo = fish_voice.EchoFilter()
        self.assertEqual(len(echo.clean(bytes(640), bytes(960))), 640)
        with self.assertRaises(ValueError):
            echo.clean(bytes(640), bytes(480))

    def test_interrupt_stops_old_audio_and_expires(self):
        speaker = fish_voice.Playback(MagicMock(), MagicMock())
        pcm = array("h", [3200] * 480).tobytes()
        speaker.enqueue(pcm * 2, 10)
        self.assertEqual(speaker.render(10), pcm)
        self.assertTrue(speaker.interrupt(10.1))
        self.assertFalse(speaker.interrupt(10.2))
        self.assertEqual(speaker.render(10.2), fish_voice.SILENCE)
        speaker.enqueue(pcm, 10.3)
        self.assertEqual(speaker.render(10.4), fish_voice.SILENCE)
        speaker.enqueue(pcm, 12.4)
        self.assertEqual(speaker.render(12.4), pcm)

    async def test_transcripts_cut_off_once_and_allow_next_response(self):
        with patch.object(fish_voice.rtc, "Room") as room:
            session = fish_voice.LiveConversation(MagicMock(), MagicMock())
            local = room.return_value.local_participant
            local.identity = "me"
            local.publish_data = AsyncMock()
            session.active = True
            reader = SimpleNamespace(info=SimpleNamespace(attributes={"lk.segment_id": "42"}),
                                     read_all=AsyncMock(return_value="ok"))
            session.playback.last_audio = fish_voice.time.monotonic()
            await session.transcript(reader, "agent")
            await session.transcript(reader, "me")
            await session.transcript(reader, "me")
            await asyncio.sleep(0)
            local.publish_data.assert_awaited_once()
            self.assertEqual(json.loads(local.publish_data.call_args.args[0]), {"type": "user.interrupt"})
            self.assertGreater(session.playback.muted_until, 0)
            reader.info.attributes["lk.transcription_final"] = "true"
            await session.transcript(reader, "me")
            self.assertEqual(session.playback.muted_until, 0)

    async def test_interrupted_transcript_does_not_close_conversation(self):
        with patch.object(fish_voice.rtc, "Room"):
            session = fish_voice.LiveConversation(MagicMock(), MagicMock(), seed=[])
        session.active = True
        reader = SimpleNamespace(info=SimpleNamespace(attributes={}),
                                 read_all=AsyncMock(side_effect=RuntimeError("stream interrupted")))
        session.spawn(session.transcript(reader, "fish"))
        await asyncio.gather(*session.tasks, return_exceptions=True)
        self.assertFalse(session.done.is_set())

    def mock_wake_connection(self, seed):
        room = self.enterContext(patch.object(fish_voice.rtc, "Room")).return_value
        room.handlers = {}
        room.on.side_effect = lambda event: lambda callback: room.handlers.setdefault(event, callback)
        room.connect, room.disconnect = AsyncMock(), AsyncMock()
        room.remote_participants = {"fish": SimpleNamespace(attributes={"fish.agent.ready": "true"})}
        publication = SimpleNamespace(wait_for_subscription=AsyncMock())
        room.local_participant.publish_track = AsyncMock(return_value=publication)
        room.local_participant.publish_data = AsyncMock()
        room.local_participant.set_attributes = AsyncMock()
        source = self.enterContext(patch.object(fish_voice.rtc, "AudioSource")).return_value
        source.aclose, source.capture_frame = AsyncMock(), AsyncMock()
        self.enterContext(patch.object(fish_voice.rtc, "LocalAudioTrack"))
        self.enterContext(patch.object(fish_voice, "token", return_value={
            "livekit_url": "wss://example.org", "token": "test",
        }))
        vad = MagicMock()
        vad.empty.return_value = True
        vad.is_speech_detected.return_value = True
        session = fish_voice.LiveConversation(MagicMock(), vad, seed=seed)
        return session, publication, source

    async def test_first_question_waits_for_microphone_subscriber(self):
        frames = [array("h", [1000 + i] * 320) for i in range(9)]
        session, publication, source = self.mock_wake_connection(frames[:2])
        local = session.room.local_participant
        local.publish_data.side_effect = RuntimeError("data channel unavailable")
        waiting, subscribed, sent = asyncio.Event(), asyncio.Event(), asyncio.Event()
        speech = []

        async def subscribe():
            waiting.set()
            await subscribed.wait()

        async def capture(frame):
            pcm = bytes(frame.data)
            if any(pcm):
                speech.append((subscribed.is_set(), pcm))
                if len(speech) == len(frames):
                    sent.set()

        publication.wait_for_subscription.side_effect = subscribe
        source.capture_frame.side_effect = capture
        task = asyncio.create_task(session.connect(None))
        try:
            await asyncio.wait_for(waiting.wait(), 2)
            self.assertFalse(session.active)
            session.face.set.assert_not_called()
            for frame in frames[2:]:
                session.push(frame.tobytes())
            # До подписки допустима только служебная тишина.
            await asyncio.sleep(0)
            self.assertEqual(speech, [])
            subscribed.set()
            await asyncio.wait_for(sent.wait(), 3)
            session.face.set.assert_called_with("ready")
            self.assertEqual(speech, [(True, frame.tobytes()) for frame in frames])
            local.publish_data.assert_awaited()
            self.assertFalse(session.done.is_set())
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self.assertFalse(session.active)
        session.room.disconnect.assert_awaited_once()
        source.aclose.assert_awaited_once()

    async def test_late_agent_and_unlabelled_audio_reply(self):
        session, publication, source = self.mock_wake_connection([array("h", [1600] * 320)])
        room = session.room
        room.remote_participants = {}
        subscribed, sent = asyncio.Event(), asyncio.Event()
        publication.wait_for_subscription.side_effect = subscribed.set

        async def capture(frame):
            if any(bytes(frame.data)):
                sent.set()

        source.capture_frame.side_effect = capture
        reply = array("h", [1500] * 480).tobytes()
        audio = MagicMock()
        audio.__aiter__.return_value = [SimpleNamespace(frame=SimpleNamespace(data=reply))]
        audio.aclose = AsyncMock()
        self.enterContext(patch.object(fish_voice.rtc, "AudioStream", return_value=audio))
        task = asyncio.create_task(session.connect(None))
        try:
            await asyncio.wait_for(subscribed.wait(), 2)
            await asyncio.sleep(0.04)
            self.assertFalse(sent.is_set())
            agent = SimpleNamespace(attributes={"lk.agent.state": "listening"})
            room.handlers["participant_attributes_changed"](agent.attributes, agent)
            await asyncio.wait_for(sent.wait(), 0.6)
            track = SimpleNamespace(kind=fish_voice.rtc.TrackKind.KIND_AUDIO)
            room.handlers["track_subscribed"](
                track, SimpleNamespace(source=fish_voice.rtc.TrackSource.SOURCE_UNKNOWN), agent)
            await asyncio.sleep(0)
            self.assertEqual(session.playback.render(10), reply)
            audio.aclose.assert_awaited_once()
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_timeout_never_opens_microphone_or_claims_ready(self):
        session, publication, source = self.mock_wake_connection([array("h", [1300] * 320)])
        publication.wait_for_subscription.side_effect = TimeoutError()
        with self.assertRaises(fish_voice.AgentTimeout) as error:
            await asyncio.wait_for(session.connect(None), 2)
        self.assertEqual(fish_voice.connection_error(error.exception), "Fish не готов")
        session.face.set.assert_not_called()
        self.assertFalse(session.active)
        for call in source.capture_frame.await_args_list:
            self.assertFalse(any(bytes(call.args[0].data)))

    async def test_failure_is_visible_and_next_wake_is_local(self):
        face = MagicMock()
        wake = MagicMock(side_effect=[("wake", []), ("shutdown", None)])
        denied = RuntimeError("private details")
        denied.code = 402
        with patch.object(fish_voice, "live_run", AsyncMock(side_effect=denied)):
            self.assertEqual(await fish_voice.run(None, face, MagicMock(), None, None, wake), "shutdown")
        face.notice.assert_called_once_with("Подписка · 402")
        face.set.assert_any_call("connecting")
        self.assertEqual(face.set.call_args.args, ("wake",))
        self.assertEqual(wake.call_count, 2)

    def test_slow_join_does_not_lose_the_first_question(self):
        seed = array("h", [2100] * 320)
        session, _, _ = self.mock_wake_connection([seed])
        for _ in range(12 * 50):
            session.push(bytes(640))
        self.assertEqual(session.frames.get_nowait(), seed.tobytes())

    async def test_wake_preserves_next_word_after_background_noise(self):
        session, _, source = self.mock_wake_connection([])
        session.playback.vad.is_speech_detected.return_value = False
        session.last_speech -= 4
        # Фоновый шум выше прежнего порога 0.005. Перед следующим
        # распознанным словом нужно сохранить начало согласной.
        noise = array("h", [240] * 320).tobytes()
        onset = array("h", [340] * 320).tobytes()
        voice = array("h", [3000] * 320).tobytes()
        for _ in range(180):
            session.push(noise)
        for _ in range(6):
            session.push(onset)
        session.playback.vad.is_speech_detected.return_value = True
        session.push(voice)
        sent = []

        async def capture(frame):
            sent.append(bytes(frame.data))
            if sent[-1] == voice:
                session.done.set()

        source.capture_frame.side_effect = capture
        await asyncio.wait_for(session.send(source), 2)
        self.assertEqual(sent, [noise] * 4 + [onset] * 6 + [voice])

    async def test_cancellation_before_subscription_closes_source(self):
        session, publication, source = self.mock_wake_connection([array("h", [1500] * 320)])
        waiting = asyncio.Event()

        async def subscribe():
            waiting.set()
            await asyncio.Event().wait()

        publication.wait_for_subscription.side_effect = subscribe
        task = asyncio.create_task(session.connect(None))
        try:
            await asyncio.wait_for(waiting.wait(), 2)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        self.assertFalse(session.active)
        session.room.disconnect.assert_awaited_once()
        source.aclose.assert_awaited_once()
        for call in source.capture_frame.await_args_list:
            self.assertFalse(any(bytes(call.args[0].data)))

    def test_clean_mic_forwarded_while_playing_without_stale_frames(self):
        with patch.object(fish_voice.rtc, "Room"):
            session = fish_voice.LiveConversation(MagicMock(), MagicMock())
        session.playback.vad.empty.return_value = True
        session.playback.vad.is_speech_detected.return_value = False
        session.push(bytes(640))
        self.assertTrue(session.frames.empty())
        session.active = True
        session.playback.last_audio = fish_voice.time.monotonic()
        for n in range(10):
            session.push(bytes([n]) * 640)
        self.assertEqual(session.frames.qsize(), 5)
        self.assertEqual(session.frames.get_nowait(), bytes([5]) * 640)

    def test_wake_keeps_first_question_while_connecting(self):
        vad = MagicMock()
        vad.empty.return_value = True
        vad.is_speech_detected.return_value = True
        frames = [array("h", [1000 + i] * 320) for i in range(30)]
        with patch.object(fish_voice.rtc, "Room"):
            session = fish_voice.LiveConversation(MagicMock(), vad, seed=frames[:3])
        for pcm in frames[3:]:
            session.push(pcm.tobytes())
        session.active = True
        session.push(bytes(640))
        self.assertEqual([session.frames.get_nowait() for _ in frames], [f.tobytes() for f in frames])
        self.assertEqual(session.frames.get_nowait(), bytes(640))
        session.done.set()
        session.push(frames[0].tobytes())
        self.assertTrue(session.frames.empty())

    def test_wake_timeout_tracks_speech_and_played_audio(self):
        vad = MagicMock()
        vad.empty.return_value = True
        vad.is_speech_detected.return_value = True
        with patch.object(fish_voice.rtc, "Room"), patch.object(fish_voice, "time") as clock:
            clock.monotonic.return_value = 0
            session = fish_voice.LiveConversation(MagicMock(), vad, seed=[])
            self.assertFalse(session.idle(12))  # ещё идёт подключение
            session.active = True
            self.assertFalse(session.idle(9.99))
            self.assertTrue(session.idle(10))
            self.assertFalse(fish_voice.LiveConversation(MagicMock(), vad).idle(100))
            voice = array("h", [2000] * 320).tobytes()
            for second in (8, 16):
                clock.monotonic.return_value = second
                for _ in range(8):
                    session.push(voice)
                self.assertFalse(session.idle(second + 9.99))
                self.assertTrue(session.idle(second + 10))
            session.playback.enqueue(array("h", [1800] * 480).tobytes(), 23)
            session.playback.render(24)
            session.playback.enqueue(fish_voice.SILENCE, 30)
            session.playback.render(30)
            self.assertFalse(session.idle(33.99))
            self.assertTrue(session.idle(34))

    async def test_wake_disconnects_and_waits_locally_after_ten_seconds(self):
        events = []
        mic, output = MagicMock(), MagicMock()
        mic.vad.empty.return_value = True
        mic.vad.is_speech_detected.return_value = False
        mic.read_pcm.return_value = array("h", [0] * 320)
        output.wait = AsyncMock()
        output.returncode = None
        button = SimpleNamespace(value=True)
        clock = MagicMock()
        clock.monotonic.return_value = 0

        def wake(*_):
            events.append("wait")
            return ("wake", []) if len(events) == 1 else ("shutdown", None)

        async def connect(session, api):
            events.append("connect")
            session.started = 0
            session.active = True
            try:
                await session.done.wait()
            finally:
                events.append(("disconnect", clock.monotonic()))

        async def tick():
            # У фальшивого микрофона нет такта ALSA. Даём LiveKit получить управление.
            await asyncio.sleep(0)
            clock.monotonic.return_value += 1

        output.stdin.drain = tick
        face = MagicMock()
        with patch.object(fish_voice, "time", clock), patch.object(fish_voice.rtc, "Room") as room, \
                patch.object(fish_voice.asyncio, "create_subprocess_exec", AsyncMock(return_value=output)), \
                patch.object(fish_voice.LiveConversation, "connect", connect):
            result = await asyncio.wait_for(
                fish_voice.run(None, face, mic, MagicMock(), button, wake), 3)
        self.assertEqual(result, "shutdown")
        self.assertEqual(events, ["wait", "connect", ("disconnect", 10), "wait"])
        self.assertEqual(face.set.call_args.args, ("wake",))
        room.assert_called_once()
        output.wait.assert_awaited_once()

    async def test_handsfree_without_wake_and_pause(self):
        mic = MagicMock()
        mic.read_pcm.return_value = array("h", [0] * 320)
        button = MagicMock()
        output = MagicMock()
        output.returncode = None
        async def drain():
            await asyncio.sleep(0.005)
        output.stdin.drain = drain
        output.wait = AsyncMock()
        ready = asyncio.Event()
        async def connected(*args):
            ready.set()
            await asyncio.Event().wait()
        with tempfile.TemporaryFile() as pipe, patch.dict(os.environ, YUKAI_READY_FD=str(os.dup(pipe.fileno()))), \
                patch.object(fish_voice.asyncio, "create_subprocess_exec", AsyncMock(return_value=output)), \
                patch.object(fish_voice, "LiveConversation") as conversation:
            conversation.return_value.connect = connected
            conversation.return_value.active = False
            wake = MagicMock(side_effect=AssertionError("Нельзя ждать ключевое слово"))
            button.value = True
            face = MagicMock()
            task = asyncio.create_task(fish_voice.run(None, face, mic, None, button, wake, handsfree=True))
            try:
                await asyncio.wait_for(ready.wait(), 3)
                self.assertEqual(pipe.tell(), 1)
                button.value = False
                await asyncio.sleep(0.08)
                button.value = True
                await asyncio.sleep(0.08)
                face.set.assert_any_call("sleeping")
                wake.assert_not_called()
                self.assertEqual(conversation.call_count, 1)
            finally:
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task

    def test_backoff(self):
        self.assertEqual(fish_voice.reconnect_delay(2, None), 4)
        self.assertEqual(fish_voice.reconnect_delay(20, None), 60)
        self.assertEqual(fish_voice.reconnect_delay(1, 402), 300)
