"""Голосовой клиент Fish через LiveKit. Микрофон публикуется только после пробуждения."""
import asyncio
import json
import math
import os
import re
import time
from array import array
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


async def conversation(api, face, mic, kws, button, seed):
    room = rtc.Room()
    source = rtc.AudioSource(RATE, 1, queue_size_ms=120)
    tasks = set()
    frames = asyncio.Queue(maxsize=320)
    for frame in seed:
        frames.put_nowait(frame.tobytes())
    done = asyncio.Event()
    reason = "wake"
    deadline = float("inf")
    blocked = False
    last_sound = 0.0
    output = None
    connected = False
    seen = set()

    def spawn(coro):
        task = asyncio.create_task(coro)
        tasks.add(task)

        def finished(t):
            tasks.discard(t)
            if not t.cancelled() and t.exception():
                print("Fish:", type(t.exception()).__name__)
                done.set()
        task.add_done_callback(finished)

    async def event(kind, **fields):
        await room.local_participant.publish_data(
            json.dumps({"type": kind, **fields}), reliable=True, topic="client-event")

    async def capture():
        nonlocal deadline, reason, blocked, last_sound
        stream = kws.create_stream()
        pressed = None
        while not done.is_set():
            samples, floats, speech = await asyncio.to_thread(mic.frame)
            now = time.monotonic()
            if not button.value:
                if pressed is None:
                    pressed = now
                    if connected:
                        blocked = True
                        last_sound = 0
                        face.amplitude = 0
                        face.set("listening")
                        deadline = now + 6
                        spawn(event("user.interrupt"))
                if now - pressed >= 3:
                    reason = "shutdown"
                    done.set()
                    return
            else:
                pressed = None
            # У ReSpeaker нет аппаратного AEC. Пока звучит ответ, оставляем
            # локальную активацию, в LiveKit отправляем тишину.
            echo = now < last_sound + 0.35
            if echo:
                stream.accept_waveform(RATE, floats)
                while kws.is_ready(stream):
                    kws.decode_stream(stream)
                    if kws.get_result(stream):
                        blocked = True
                        last_sound = 0
                        face.amplitude = 0
                        face.set("listening")
                        deadline = now + 6
                        spawn(event("user.interrupt"))
                        stream = kws.create_stream()
                        break
            elif speech and connected:
                deadline = now + 12
            if frames.full():
                frames.get_nowait()
            frames.put_nowait(bytes(len(samples) * 2) if echo else samples.tobytes())
            if now > deadline:
                done.set()

    async def play(track):
        nonlocal last_sound, deadline
        audio = rtc.AudioStream(track, sample_rate=24000, num_channels=1, capacity=16, frame_size_ms=20)
        try:
            async for chunk in audio:
                if blocked or output is None:
                    continue
                pcm = bytes(chunk.frame.data)
                samples = array("h", pcm)
                level = math.sqrt(sum(x*x for x in samples) / max(1, len(samples))) / 32768
                if level > 0.006:
                    last_sound = time.monotonic()
                    deadline = last_sound + 5.5
                    face.amplitude = min(1, level * 4)
                elif time.monotonic() > last_sound + 0.08:
                    face.amplitude = 0
                output.stdin.write(pcm)
                await output.stdin.drain()
        finally:
            await audio.aclose()

    async def transcript(reader, identity):
        nonlocal blocked, deadline
        attrs = reader.info.attributes
        text = (await reader.read_all()).strip()
        if not text:
            return
        if identity != room.local_participant.identity:
            if not blocked:
                face.set(emotion(text))
            return
        if attrs.get("lk.transcription_final") != "true":
            return
        segment = attrs.get("lk.segment_id")
        if segment and segment in seen:
            return
        seen.add(segment)
        deadline = time.monotonic() + 15
        face.set("thinking")
        blocked = False

    @room.on("track_subscribed")
    def subscribed(track, publication, participant):
        if track.kind == rtc.TrackKind.KIND_AUDIO and publication.source == rtc.TrackSource.SOURCE_MICROPHONE:
            spawn(play(track))

    @room.on("disconnected")
    def disconnected(*_):
        done.set()

    room.register_text_stream_handler("lk.transcription", lambda reader, identity: spawn(transcript(reader, identity)))
    spawn(capture())
    try:
        info = await asyncio.to_thread(token, api)
        if done.is_set():
            return reason
        output = await asyncio.create_subprocess_exec(*speaker_command(), stdin=asyncio.subprocess.PIPE)
        await asyncio.wait_for(room.connect(info["livekit_url"], info["token"]), 15)
        local = room.local_participant
        track = rtc.LocalAudioTrack.create_audio_track("microphone", source)
        options = rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE)
        await local.publish_track(track, options)
        stamp = int(time.time() * 1000)
        await event("client.audio_ready", at=stamp)
        with suppress(Exception):
            await asyncio.wait_for(local.set_attributes({"fish.client.audio_ready": str(stamp)}), 2)
        connected = True
        deadline = time.monotonic() + 9
        limit = time.monotonic() + min(120, info.get("max_duration_seconds") or 120)
        while not done.is_set() and time.monotonic() < limit:
            pcm = await asyncio.wait_for(frames.get(), 3)
            await source.capture_frame(rtc.AudioFrame(pcm, RATE, 1, len(pcm) // 2))
        return reason
    finally:
        done.set()
        for task in list(tasks):
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if output:
            output.stdin.close()
            if output.returncode is None:
                with suppress(ProcessLookupError):
                    output.terminate()
            await output.wait()
        face.amplitude = 0
        await room.disconnect()
        await source.aclose()


async def run(api, face, mic, kws, button, wait_wake):
    while True:
        face.set("neutral")
        mic.drain()
        event, seed = await asyncio.to_thread(wait_wake, mic, kws, button)
        if event == "shutdown":
            return event
        try:
            face.set("listening")
            result = await conversation(api, face, mic, kws, button, seed)
            if result == "shutdown":
                return result
        except Exception as exc:
            print("Fish session failed:", type(exc).__name__, getattr(exc, "code", ""))
            face.set("confused")
            await asyncio.sleep(1)
