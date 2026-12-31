"""Необязательный плеер Pi. Состояние переживает короткие сеансы Fish."""
import asyncio
import time
from contextlib import suppress
from pathlib import Path

from fish_voice import run
from music_auth import PROFILE, SpotifyAPI
from music_controller import MusicController
from music_intents import MusicIntents
from soloist_control import SoloistControl


def speaker_active():
    # После перезапуска HDMI и ReSpeaker могут поменяться номерами.
    try:
        status = Path("/proc/asound/wm8960soundcard/pcm0p/sub0/status").read_text()
        return any(line.strip() == "state: RUNNING" for line in status.splitlines())
    except OSError:
        return False


class VoiceMusic:
    def __init__(self, api=None):
        self.api = api or SpotifyAPI()
        self.controller = MusicController(self.api, local=SoloistControl() if api is None else None)
        self.parser = MusicIntents()
        self.lock = asyncio.Lock()
        self.timer = None
        self.monitor = None

    def parse(self, text):
        return self.parser.parse(text)

    def _work(self, name, value):
        self.api.deadline = time.monotonic() + (6 if name == "_sample" else 18)
        try:
            if name == "_sample":
                return self.controller.remember(self.api("GET", "me/player"))
            return self.controller.execute(name, value)
        finally:
            self.api.deadline = None

    async def _serialized(self, name, value=None):
        # Отмена сессии Fish не отменяет уже принятый Web API запрос.
        # Сериализуем даже такие запросы с таймером и новым сеансом.
        async with self.lock:
            job = asyncio.create_task(asyncio.to_thread(self._work, name, value))
            try:
                return await asyncio.shield(job)
            except asyncio.CancelledError:
                with suppress(Exception):
                    await job
                raise

    async def _pause_after(self, minutes):
        await asyncio.sleep(minutes * 60)
        result = await self._serialized("pause")
        print("Music: таймер", result["status"])

    async def _observe(self):
        while True:
            await asyncio.sleep(20)
            try:
                # В тишине не расходуем квоту на опрос. Сохраняем историю
                # только этой колонки, в памяти процесса.
                if not self.lock.locked() and speaker_active():
                    await self._serialized("_sample")
            except Exception:
                pass

    async def execute(self, action):
        name, value = action
        if name == "music_help":
            return dict(ok=True, status="help", message=(
                "Скажи «Включи» и название песни. Можно искать по исполнителю, выбрать номер, "
                "менять громкость, управлять очередью и плейлистами."))
        if name == "play_music" and not value:
            return dict(ok=False, status="ask", message="Какую песню включить?")
        if name == "sleep_timer":
            if type(value) is not int or not 0 <= value <= 1440:
                return dict(ok=False, status="invalid", message="Таймер до 24 часов.")
            if self.timer:
                self.timer.cancel()
            self.timer = asyncio.create_task(self._pause_after(value)) if value else None
            return dict(ok=True, status="ok",
                        message=f"Пауза через {value} мин." if value else "Таймер отменён.")
        if name == "recognize_music":
            # На Pi нет аудиотракта компьютера. Не подменяем его микрофоном.
            return dict(ok=False, status="desktop", message="Распознавание звука ПК доступно в Yukai на ПК.")
        result = await self._serialized(name, value)
        if result["status"] == "no_match" and name in ("search", "play_music"):
            self.parser.expect_title()
        print("Music:", name, result["status"])
        return result

    @staticmethod
    def show(face, result):
        if hasattr(face, "music_card"):
            face.music_card(result["message"], result["ok"])
        else:
            face.caption(result["message"])

    @staticmethod
    def feedback(action, result):
        # Только статусы и названия действий. Ни ответа Web API, ни истории
        # прослушивания, ни метаданных, ни идентификаторов в Fish.
        name, value = action
        status = result["status"]
        intro = ("Локальный плеер Юкай на Raspberry Pi умеет искать и включать музыку в Spotify, "
                 "менять громкость, управлять очередью, таймером и плейлистами. "
                 "Это результат уже обработанной команды. Ответь одной короткой фразой по-русски. ")
        if status == "help":
            return intro + "Расскажи, что умеешь включать музыку, и попроси назвать песню."
        if not result["ok"]:
            return intro + {
                "no_device": "Попроси выбрать колонку Yukai в Spotify Connect.",
                "no_match": "Скажи, что не нашла, и уточни название.",
                "stalled": "Запуск не подтверждён. Скажи это честно.",
                "muted": "Скажи, что громкость колонки на нуле.",
                "ask": "Спроси название песни или исполнителя.",
                "ambiguous": "Найдено несколько совпадений. Попроси уточнить название.",
                "invalid": "Попроси уточнить команду.",
                "desktop": "Распознавание аудио с компьютера доступно в приложении на ПК.",
            }.get(status, "Действие не удалось. Скажи, что подробности на экране.")
        if name in ("play", "play_music", "play_result", "play_playlist", "history_back"):
            return intro + "Воспроизведение подтверждено на колонке. Скажи, что уже включила. Не придумывай название."
        if name == "search":
            return intro + "Варианты найдены и показаны на экране. Спроси, какой номер включить."
        if name in ("now_playing", "previous_info", "get_queue", "play_history"):
            return intro + "Сообщи, что показала результат на экране Юкай. Не придумывай названий."
        return intro + {
            "sleep_timer": "Таймер установлен." if value else "Таймер отменён.",
            "next": "Переключила на следующую песню.",
            "previous": "Отправила команду вернуться к предыдущей песне.",
            "pause": "Поставила музыку на паузу.",
            "like_track": "Трек добавлен в любимые.",
            "create_playlist": "Приватный плейлист создан.",
            "add_queue": "Трек добавлен в очередь.",
            "transfer_playback": "Воспроизведение перенесено.",
            "adjust_volume": "Громкость изменена.",
            "set_volume": "Громкость установлена.",
            "seek": "Перемотка выполнена.",
        }.get(name, "Подтверди успешное выполнение команды.")

    async def close(self):
        tasks = [t for t in (self.timer, self.monitor) if t]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self.controller.reset()


async def run_with_music(*args, **kwargs):
    # Устройства без авторизации сохраняют поведение обычного голосового клиента.
    try:
        connected = PROFILE.is_file() and not PROFILE.is_symlink() and PROFILE.stat().st_size > 0
    except OSError:
        connected = False
    if not connected:
        return await run(*args, **kwargs)
    actions = VoiceMusic()
    actions.monitor = asyncio.create_task(actions._observe())
    try:
        return await run(*args, actions=actions, **kwargs)
    finally:
        await actions.close()
