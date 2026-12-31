"""Fish через LiveKit. По умолчанию ждём «Юкай», hands-free включается на конкретной Pi."""
import asyncio
import json
import math
import os
import re
import time
from array import array
from collections import deque
from contextlib import suppress

from livekit import rtc

RATE = 16000


def token(api):
    with api("/fish-voice/session", b"{}", "application/json") as response:
        data = json.load(response)
    if data["transport"] != "livekit" or not data["livekit_url"].startswith("wss://"):
        raise ValueError("Expected Fish LiveKit session")
    return data


def speaker_command():
    if os.getenv("YUKAI_OUTPUT") == "pulse":
        return ["pacat", "--playback", "--raw", "--format=s16le", "--channels=1",
                "--rate=24000", "--latency-msec=100", "--client-name=Yukai"]
    return ["aplay", "-q", "-t", "raw", "-f", "S16_LE", "-r", "24000", "-c", "1", "-B", "150000"]


def emotion(text):
    tags = re.findall(r"\[(\w+)\]", text)
    if tags:
        return tags[-1]
    if text.endswith("?"):
        return "thinking"
    if text.endswith("!"):
        return "happy"
    return "neutral"


# Два десятимиллисекундных блока WebRTC за один такт микрофона.
MIC_SAMPLES = RATE // 50
PLAY_RATE = 24000
PLAY_BYTES = PLAY_RATE // 50 * 2
SILENCE = bytes(PLAY_BYTES)
IDLE_SECONDS = 10
CONNECT_TIMEOUT = 20
LIVE_FRAMES = 5  # не более 100 мс очереди в разговоре


def level(pcm):
    samples = memoryview(pcm).cast("h")
    return math.sqrt(sum(x * x for x in samples) / max(len(samples), 1)) / 32768


class EchoFilter:
    """Сравниваем захват с тем, что реально отдали динамику, включая паузы."""

    def __init__(self):
        self.apm = rtc.AudioProcessingModule(
            echo_cancellation=True, noise_suppression=True, high_pass_filter=True,
        )
        self.delay = int(os.getenv("YUKAI_ECHO_DELAY_MS", "60"))

    def clean(self, mic, rendered):
        if len(mic) != MIC_SAMPLES * 2 or len(rendered) != PLAY_BYTES:
            raise ValueError("Нужен кадр PCM 20 мс")
        clean = bytearray()
        for n in range(2):
            p = n * (PLAY_BYTES // 2)
            ref = rtc.AudioFrame(bytearray(rendered[p:p + PLAY_BYTES // 2]), PLAY_RATE, 1, PLAY_RATE // 100)
            self.apm.process_reverse_stream(ref)
            self.apm.set_stream_delay_ms(self.delay)
            m = n * MIC_SAMPLES
            frame = rtc.AudioFrame(bytearray(mic[m:m + MIC_SAMPLES]), RATE, 1, RATE // 100)
            self.apm.process_stream(frame)
            clean.extend(frame.data.cast("B"))
        return clean


class Playback:
    """Сбрасываем старый ответ сразу на плате, не ждём подтверждения сервера."""

    def __init__(self, face, vad):
        self.face = face
        self.vad = vad
        self.pending = bytearray()
        self.buffer = bytearray()
        self.last_audio = -math.inf
        self.muted_until = 0
        self.speech_frames = 0
        self.vad.reset()

    def enqueue(self, pcm, now):
        if now < self.muted_until:
            return
        self.buffer.extend(pcm)
        # Не воспроизводим старые фразы после задержки в сети.
        del self.buffer[:-PLAY_BYTES * 10]

    def render(self, now):
        if now < self.muted_until or len(self.buffer) < PLAY_BYTES:
            self.face.amplitude = 0
            return SILENCE
        pcm = bytes(self.buffer[:PLAY_BYTES])
        del self.buffer[:PLAY_BYTES]
        volume = level(pcm)
        if volume > 0.006:
            self.last_audio = now
        self.face.amplitude = min(1, volume * 4)
        return pcm

    def interrupt(self, now, *, force=False):
        if not force and now - self.last_audio > 0.35:
            return False
        self.buffer.clear()
        self.face.amplitude = 0
        self.face.set("listening")
        self.last_audio = -math.inf
        self.muted_until = now + 2.2
        return True

    def final(self):
        self.muted_until = 0
        self.face.set("thinking")

    def speech_started(self, clean):
        # Silero принимает ровно 512 отсчётов. Фильтруем уже очищенный
        # микрофон, иначе на близком динамике срабатывает собственный голос.
        self.pending.extend(clean)
        if len(self.pending) < 1024:
            return False
        samples = array("h", self.pending[:1024])
        del self.pending[:1024]
        self.vad.accept_waveform([x / 32768 for x in samples])
        while not self.vad.empty():
            self.vad.pop()
        speech = self.vad.is_speech_detected() and level(samples.tobytes()) > 0.009
        self.speech_frames = self.speech_frames + 1 if speech else 0
        return self.speech_frames == 3


async def publish_ready(room):
    stamp = int(time.time() * 1000)
    # Как на ПК, два независимых сигнала. Запрет записи атрибутов или
    # недоступный DataChannel не должны закрывать рабочий аудиоканал.
    participant = room.local_participant
    results = await asyncio.gather(
        asyncio.wait_for(participant.publish_data(
            json.dumps({"type": "client.audio_ready", "at": stamp}),
            reliable=True, topic="client-event"), 2),
        asyncio.wait_for(participant.set_attributes({"fish.client.audio_ready": str(stamp)}), 2),
        return_exceptions=True,
    )
    if all(isinstance(result, Exception) for result in results):
        print("Fish: не удалось подтвердить готовность звука")


async def wait_for_agent(publication, source, ready):
    """Прогреваем WebRTC тишиной. Голос ждёт подписки на микрофон в памяти Pi."""
    async def handshake():
        await publication.wait_for_subscription()
        # Старые агенты могут не публиковать атрибут готовности.
        with suppress(TimeoutError):
            await asyncio.wait_for(ready.wait(), 1)

    waiting = asyncio.create_task(handshake())
    try:
        while not waiting.done():
            await source.capture_frame(rtc.AudioFrame(bytes(MIC_SAMPLES * 2), RATE, 1, MIC_SAMPLES))
            await asyncio.sleep(0.02)
        await waiting
    finally:
        waiting.cancel()
        await asyncio.gather(waiting, return_exceptions=True)


class LiveConversation:
    """Одна сессия. seed=None — постоянная связь, иначе ждём тишину после вызова."""

    def __init__(self, face, vad, *, seed=None, actions=None):
        self.face = face
        self.room = rtc.Room()
        self.playback = Playback(face, vad)
        self.on_demand = seed is not None
        self.last_activity = time.monotonic()
        self.last_speech = self.last_activity
        self.starting = self.on_demand
        # Во время рукопожатия сохраняем начало вопроса только после вызова.
        # Медленное подключение не должно вытеснить первый вопрос из очереди.
        capacity = CONNECT_TIMEOUT * 50 + len(seed or ())
        self.frames = asyncio.Queue(maxsize=capacity if self.on_demand else LIVE_FRAMES)
        self.quiet = deque()
        for samples in seed or ():
            self.frames.put_nowait(samples.tobytes())
            self.quiet.append(False)
        self.done = asyncio.Event()
        self.active = False
        self.tasks = set()
        self.seen = set()
        self.started = None
        self.stage = "token"
        self.heard_speech = False
        self.played_reply = False
        self.actions = actions
        self.turn = 0
        self.pending_turn = None
        self.last_action = None

    def spawn(self, coro):
        task = asyncio.create_task(coro)
        self.tasks.add(task)

        def finished(t):
            self.tasks.discard(t)
            if not t.cancelled() and t.exception():
                print("Fish: ошибка потока", type(t.exception()).__name__)
                self.done.set()
        task.add_done_callback(finished)

    async def cancel_reply(self):
        with suppress(Exception):
            await asyncio.wait_for(self.room.local_participant.publish_data(
                json.dumps({"type": "user.interrupt"}), reliable=True, topic="client-event"), 2)

    def interrupt(self, *, force=False):
        now = time.monotonic()
        if self.active and self.playback.interrupt(now, force=force):
            self.last_activity = now
            self.spawn(self.cancel_reply())
            print("Fish: прерывание")

    async def local_turn(self, action):
        turn = self.turn
        self.pending_turn = turn
        self.playback.interrupt(time.monotonic(), force=True)
        self.playback.muted_until = math.inf
        self.face.set("thinking")
        try:
            # Сначала отменяем предположительный ответ, затем сообщаем
            # агенту проверенный итог локальной команды отдельным событием.
            await self.cancel_reply()
            if not self.active or turn != self.turn:
                return
            try:
                result = await self.actions.execute(action)
            except Exception as exc:
                print("Yukai: ошибка локальной команды", type(exc).__name__)
                result = dict(ok=False, status="error", message="Команда не выполнена")
            if not self.active or self.done.is_set() or turn != self.turn:
                return
            self.actions.show(self.face, result)
            self.played_reply = True  # Результат на экране тоже считается ответом.
            self.playback.buffer.clear()
            message = self.actions.feedback(action, result)
            await asyncio.wait_for(self.room.local_participant.publish_data(
                json.dumps({"type": "user.message", "text": message, "audio": True}, ensure_ascii=False),
                reliable=True, topic="client-event"), 2)
        except Exception as exc:
            print("Yukai: ошибка подтверждения", type(exc).__name__)
        finally:
            if self.pending_turn == turn:
                self.pending_turn = None
                self.last_activity = time.monotonic()
                self.playback.muted_until = self.last_activity + 0.08

    async def transcript(self, reader, identity):
        try:
            attrs = reader.info.attributes or {}
            text = (await reader.read_all()).strip()
        except Exception as exc:
            print("Fish: расшифровка прервана", type(exc).__name__)
            return
        if not text or not self.active:
            return
        if identity != self.room.local_participant.identity:
            if time.monotonic() >= self.playback.muted_until:
                self.face.set(emotion(text))
            return
        segment = attrs.get("lk.segment_id")
        if segment and segment in self.seen:
            return
        if attrs.get("lk.transcription_final") != "true":
            # Промежуточный результат, как в клиенте ПК. Не глушим навсегда,
            # если Fish отменит распознавание без финального события.
            self.interrupt()
            return
        if segment:
            self.seen.add(segment)
        self.heard_speech = True
        if self.actions:
            action = self.actions.parse(text)
            if action and not segment and self.last_action and self.last_action[0] == action \
                    and time.monotonic() - self.last_action[1] < 1.5:
                return
            self.turn += 1
            self.pending_turn = None
            if action:
                self.last_action = (action, time.monotonic())
                await self.local_turn(action)
                return
            self.face.overlay = None
        self.playback.final()
        print("Fish: фраза распознана")

    async def receive(self, track):
        stream = rtc.AudioStream(track, sample_rate=PLAY_RATE, num_channels=1, capacity=8, frame_size_ms=20)
        first = True
        try:
            async for chunk in stream:
                pcm = bytes(chunk.frame.data)
                if first and level(pcm) > 0.006:
                    print("Fish: получен звук ответа")
                    first = False
                self.playback.enqueue(pcm, time.monotonic())
        finally:
            await stream.aclose()

    async def send(self, source):
        while not self.done.is_set():
            pcm = await self.frames.get()
            # Сокращаем только середину накопленной паузы. Для слышимого
            # звука оставляем запас 200 мс до речи на задержку Silero.
            if self.quiet and self.quiet.popleft():
                ahead = LIVE_FRAMES - 1 if level(pcm) < 0.005 else 10
                if len(self.quiet) >= ahead and all(self.quiet[i] for i in range(ahead)):
                    continue
            frame = rtc.AudioFrame(pcm, RATE, 1, MIC_SAMPLES)
            await asyncio.wait_for(source.capture_frame(frame), 2)

    def idle(self, now):
        return (self.on_demand and self.pending_turn is None and (self.active or self.started is not None)
                and now - max(self.last_activity, self.playback.last_audio) >= IDLE_SECONDS)

    def push(self, clean):
        if self.done.is_set() or not (self.active or (self.starting and self.started is None)):
            return
        if self.playback.speech_started(clean):
            if not self.heard_speech:
                print("Fish: обнаружена речь")
                self.heard_speech = True
            self.interrupt()
        now = time.monotonic()
        if self.playback.speech_frames:
            self.last_activity = now
        if self.starting and self.playback.vad.is_speech_detected():
            self.last_speech = now
        if self.starting and self.active and self.frames.qsize() < LIVE_FRAMES:
            self.starting = False
            self.quiet.clear()
        if self.frames.full() or (not self.starting and self.frames.qsize() >= LIVE_FRAMES):
            self.frames.get_nowait()
            if self.quiet:
                self.quiet.popleft()
        if self.starting:
            self.quiet.append(now - self.last_speech > 0.4)
        self.frames.put_nowait(clean)

    async def connect(self, api):
        room = self.room
        source = None
        began = time.monotonic()
        agent_ready = asyncio.Event()

        @room.on("participant_connected")
        def check_agent(participant):
            attrs = participant.attributes or {}
            if (attrs.get("fish.agent.ready") not in (None, "", "false", "0")
                    or attrs.get("lk.agent.state") in ("listening", "speaking")):
                agent_ready.set()

        @room.on("participant_attributes_changed")
        def attributes_changed(changed, participant):
            if participant is not room.local_participant:
                check_agent(participant)

        @room.on("track_subscribed")
        def subscribed(track, publication, participant):
            if track.kind == rtc.TrackKind.KIND_AUDIO and publication.source in (
                    rtc.TrackSource.SOURCE_MICROPHONE, rtc.TrackSource.SOURCE_UNKNOWN):
                print("Fish: аудиоканал ответа открыт")
                self.spawn(self.receive(track))

        @room.on("disconnected")
        def disconnected(*_):
            self.done.set()

        @room.on("reconnecting")
        def reconnecting(*_):
            self.active = False
            self.turn += 1
            self.pending_turn = None
            self.playback.muted_until = 0
            self.playback.buffer.clear()
            while not self.frames.empty():
                self.frames.get_nowait()
            self.quiet.clear()
            self.face.set("connecting" if self.on_demand else "neutral")

        @room.on("reconnected")
        def reconnected(*_):
            if self.started is not None:
                self.active = True
                self.face.set("ready" if self.on_demand else "listening")
                self.spawn(publish_ready(room))

        room.register_text_stream_handler(
            "lk.transcription", lambda reader, identity: self.spawn(self.transcript(reader, identity)))
        try:
            async with asyncio.timeout(CONNECT_TIMEOUT):
                info = await asyncio.to_thread(token, api)
                self.stage = "room"
                await asyncio.wait_for(room.connect(info["livekit_url"], info["token"]), 15)
                for participant in room.remote_participants.values():
                    check_agent(participant)
                self.stage = "microphone"
                source = rtc.AudioSource(RATE, 1, queue_size_ms=60)
                track = rtc.LocalAudioTrack.create_audio_track("microphone", source)
                options = rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE)
                publication = await asyncio.wait_for(room.local_participant.publish_track(track, options), 10)
                self.spawn(publish_ready(room))
                if self.on_demand:
                    self.stage = "subscription"
                    await asyncio.wait_for(wait_for_agent(publication, source, agent_ready), 7)
            if self.done.is_set():
                raise ConnectionError()
            self.stage = "audio"
            self.active = True
            self.started = time.monotonic()
            self.last_activity = self.started
            self.face.set("ready" if self.on_demand else "listening")
            self.spawn(self.send(source))
            mode = "по вызову" if self.on_demand else "без обращения"
            print(f"Fish: подключено {mode} за {self.started - began:.1f} с")
            await self.done.wait()
            if self.on_demand:
                raise ConnectionError()
        except Exception as exc:
            print("Fish: сбой подключения", self.stage, type(exc).__name__, getattr(exc, "code", ""))
            if self.stage == "subscription" and isinstance(exc, TimeoutError):
                raise AgentTimeout() from exc
            raise
        finally:
            self.active = False
            room.unregister_text_stream_handler("lk.transcription")
            for task in list(self.tasks):
                task.cancel()
            await asyncio.gather(*self.tasks, return_exceptions=True)
            with suppress(Exception):
                await asyncio.wait_for(room.disconnect(), 4)
            if source is not None:
                await source.aclose()


class AgentTimeout(TimeoutError):
    """Fish не подписался на микрофон."""


def connection_error(exc):
    code = getattr(exc, "code", None)
    if isinstance(code, int):
        label = {401: "Ошибка входа", 402: "Подписка", 403: "Нет доступа",
                 429: "Лимит", 502: "Ошибка Fish"}.get(code, "Ошибка API")
        return f"{label} · {code}"
    if isinstance(exc, AgentTimeout):
        return "Fish не готов"
    if isinstance(exc, (BrokenPipeError, FileNotFoundError)):
        return "Ошибка звука"
    if isinstance(exc, TimeoutError):
        return "Время ожидания"
    return "Нет связи с Fish"


def reconnect_delay(failures, code):
    if code in (400, 401, 402, 403, 404, 429):
        return 300
    return min(60, 2 ** min(6, failures))


async def live_run(api, face, mic, button, *, seed=None, actions=None):
    on_demand = seed is not None
    echo = EchoFilter()
    # Поддерживаем такт вывода даже в паузах, чтобы ALSA не опустошала буфер.
    command = speaker_command()
    if command[0] == "aplay":
        command = command[:-2] + ["-B", "80000", "-F", "10000", "-R", "30000"]
    output = await asyncio.create_subprocess_exec(*command, stdin=asyncio.subprocess.PIPE)
    ready_fd = os.environ.pop("YUKAI_READY_FD", None)
    if not on_demand:
        face.set("neutral")
    task = session = None
    paused = False
    pressed_at = None
    failures = 0
    retry_at = 0
    if not on_demand:
        mic.drain()
    try:
        if on_demand:
            session = LiveConversation(face, mic.vad, seed=seed, actions=actions)
            task = asyncio.create_task(session.connect(api))
        while True:
            samples = await asyncio.to_thread(mic.read_pcm)
            now = time.monotonic()
            if not button.value:
                if pressed_at is None:
                    pressed_at = now
                elif now - pressed_at >= 3:
                    return "shutdown"
            elif pressed_at is not None:
                pressed_at = None
                if session and session.active and now - session.playback.last_audio < 0.35:
                    session.interrupt(force=True)
                elif on_demand:
                    return "wake"
                else:
                    paused = not paused
                    if paused and task:
                        session.active = False
                        task.cancel()
                    face.set("sleeping" if paused else "neutral")
                    print("Fish: пауза" if paused else "Fish: возобновление")
                    retry_at = 0

            if task and task.done():
                if on_demand:
                    task.result()
                    return "wake"
                code = None
                try:
                    task.result()
                except asyncio.CancelledError:
                    pass
                except Exception as exc:
                    code = getattr(exc, "code", None)
                    print("Fish: сбой подключения", type(exc).__name__, code or "")
                if not paused:
                    healthy = session.started is not None and now - session.started > 30
                    failures = 0 if healthy else failures + 1
                    retry_at = now + reconnect_delay(failures, code)
                    face.set("confused" if failures else "neutral")
                task = session = None

            live = session and session.active and not paused
            pcm = session.playback.render(now) if live else SILENCE
            if not live:
                face.amplitude = 0
            clean = echo.clean(samples.tobytes(), pcm)
            if output.returncode is not None:
                raise BrokenPipeError()
            output.stdin.write(pcm)
            await asyncio.wait_for(output.stdin.drain(), 1)
            if live and session.playback.last_audio == now and not session.played_reply:
                session.played_reply = True
                print("Fish: ответ передан на аудиовыход")
            if ready_fd is not None:
                # Готовность OTA зависит от рабочего локального тракта, не от сети.
                with os.fdopen(int(ready_fd), "wb") as ready:
                    ready.write(b"1")
                ready_fd = None
            if live or on_demand:
                session.push(clean)
            if on_demand and session.idle(time.monotonic()):
                print(f"Fish: {IDLE_SECONDS} с тишины, отключаюсь")
                if session.heard_speech and not session.played_reply:
                    face.notice("Нет ответа Fish")
                return "wake"
            if not on_demand and task is None and not paused and now >= retry_at:
                session = LiveConversation(face, mic.vad, actions=actions)
                task = asyncio.create_task(session.connect(api))
    finally:
        if task:
            session.active = False
            session.done.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        face.amplitude = 0
        output.stdin.close()
        if output.returncode is None:
            with suppress(ProcessLookupError):
                output.terminate()
        await output.wait()


async def run(api, face, mic, kws, button, wait_wake, *, handsfree=False, actions=None):
    if handsfree:
        return await live_run(api, face, mic, button, actions=actions)
    while True:
        face.set("wake")
        mic.drain()
        print("Fish: локально жду «Юкай»")
        event, seed = await asyncio.to_thread(wait_wake, mic, kws, button)
        if event == "shutdown":
            return event
        try:
            face.set("connecting")
            print("Fish: подключаюсь")
            result = await live_run(api, face, mic, button, seed=seed, actions=actions)
            if result == "shutdown":
                return result
        except Exception as exc:
            print("Fish session failed:", type(exc).__name__, getattr(exc, "code", ""))
            face.notice(connection_error(exc))
