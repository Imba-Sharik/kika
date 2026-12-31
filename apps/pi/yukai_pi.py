"""Yukai на Pi Zero 2W: тонкий клиент к api.yukai.app, как Electron-десктоп.

Fish Voice Agent через LiveKit после «Юкай». После 10 секунд тишины ждёт имя.
Режим legacy использует /stt, /chat и /tts.
После ответа FOLLOWUP_WINDOW сек слушает без «Юкай» — можно продолжать диалог.
Кнопка ReSpeaker: короткое нажатие = «Юкай», держать SHUTDOWN_HOLD сек = выключение.
На экране Waveshare 2.8" (ST7789) — арт Yukai по [emotion]-тегу из ответа,
рот открывается по громкости её голоса.

Настройки в ~/yukai/.env: YUKAI_EMAIL, YUKAI_PASSWORD.
JWT кешируется в ~/.yukai_jwt и обновляется сам на 401.
Рядом со скриптом: emotions/ (prepare_emotions.py), kws/ (silero_vad + KWS gigaspeech-3.3M int8,
«Юкай» задан BPE-токенами в kws/keywords.txt — обучать не надо).
Зависимости: venv ~/yukai + `pip install sherpa-onnx` + `apt install mpg123`.
"""
import json
import math
import os
import queue
import re
import subprocess
import threading
import time
import asyncio
import urllib.error
import urllib.request
import uuid
import wave
from array import array
from collections import deque
from pathlib import Path

import board
import digitalio
import sherpa_onnx
from PIL import Image, ImageChops, ImageDraw, ImageFont
from adafruit_rgb_display import st7789

# Код OTA запускается из /run, модели и картинки остаются на SD-карте.
HERE = Path(os.environ.get("YUKAI_HOME") or Path(__file__).resolve().parent)

API = os.environ.get("YUKAI_API", "https://api.yukai.app/api")
EMAIL = os.environ["YUKAI_EMAIL"]
PASSWORD = os.environ["YUKAI_PASSWORD"]
VOICE_ID = os.environ.get("YUKAI_VOICE", "6dc11f3f67a543f6ad4537a4a347e224")  # Fish — Mita
LANG = os.environ.get("YUKAI_LANG", "ru")
# Имя карты смотреть в `arecord -l`
MIC = os.environ.get("YUKAI_MIC", "plughw:wm8960soundcard")

KWS_DIR = HERE / "kws"
# С шестью гипотезами старый порог 0.15 чаще принимал похожие слова за имя.
WAKE_PATHS = 6
WAKE_THRESHOLD = max(0.18, float(os.getenv("YUKAI_WAKE_THRESHOLD", "0.18")))
WAKE_SCORE = float(os.getenv("YUKAI_WAKE_SCORE", "2.0"))

JWT_FILE = os.path.expanduser("~/.yukai_jwt")
WAV_FILE = "/tmp/yukai_in.wav"
EMOTIONS_DIR = HERE / "emotions"
HISTORY_LIMIT = 20  # чётное — история всегда начинается с user
SHUTDOWN_HOLD = 3.0

# Микрофон и границы фразы
MIC_RATE = 16000
MIC_FRAME = 512  # 32 мс для Silero VAD
HANDSFREE_FRAME = 320  # 20 мс для LiveKit
MIC_FRAME_TIMEOUT = 3.0  # За время проверки OTA успеваем заметить остановку arecord.
WAKE_SEED_SEC = 0.5  # KWS ловит слово с задержкой ~0.4 с — сохраняем начало вопроса
# На Pi поток KWS через минуты работы перестаёт срабатывать (на ПК — нет):
# «Юкай» ловился только в первые секунды после старта службы. Пересоздаём
# поток в тишине и «разгоняем» последними 2 с — свежий без разгона пропускает слово
KWS_RESET_SEC = 10.0
KWS_WARMUP_SEC = 2
LISTEN_TIMEOUT = 5.0  # после «Юкай» ждём начала фразы
FOLLOWUP_WINDOW = 5.0  # после ответа слушаем без «Юкай»
SILENCE_END = 0.6  # пауза = конец фразы (+0.25 с сглаживания внутри Silero)
MAX_UTTERANCE = 15.0
# Речь/не речь — Silero VAD, а не порог громкости: на максимальном Boost
# фоновый гул по громкости как голос с 2 м, и запись не заканчивалась до лимита
VAD_THRESHOLD = float(os.environ.get("YUKAI_VAD_THRESHOLD", "0.4"))
SPEECH_START_FRAMES = 2
DEBUG = os.environ.get("YUKAI_DEBUG") == "1"

W, H = 240, 320
BGR = False  # если красный и синий перепутаны — True
# Рот на арте 240x320 (одинаковый для всех эмоций)
MOUTH_X, MOUTH_Y = 119, 126
MOUTH_BOX = (MOUTH_X - 8, MOUTH_Y - 6, MOUTH_X + 8, MOUTH_Y + 6)
MOUTH_COLOR = (190, 18, 60)  # как rose-700 на десктопе

PCM_RATE = 24000
PCM_CHUNK = PCM_RATE * 2 // 20  # 50 мс моно s16

# ─── API ──────────────────────────────────────────────────────────────

_jwt = None


def login():
    global _jwt
    body = json.dumps({"identifier": EMAIL, "password": PASSWORD}).encode()
    req = urllib.request.Request(
        f"{API}/auth/local", body, {"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        _jwt = json.load(r)["jwt"]
    with open(JWT_FILE, "w") as f:
        f.write(_jwt)
    os.chmod(JWT_FILE, 0o600)
    print("Вошла как", EMAIL)


def ensure_login():
    global _jwt
    try:
        with open(JWT_FILE) as f:
            _jwt = f.read().strip() or None
    except FileNotFoundError:
        pass
    if _jwt is None:
        login()


def api(path, data, content_type, retry=True):
    """POST с JWT. Протухший токен → перелогин и один повтор."""
    # Инициализация микрофона и проверка OTA работают даже без сети.
    if _jwt is None:
        ensure_login()
    req = urllib.request.Request(
        f"{API}{path}",
        data,
        {"Content-Type": content_type, "Authorization": f"Bearer {_jwt}"},
    )
    try:
        return urllib.request.urlopen(req, timeout=60)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403) and retry:
            login()
            return api(path, data, content_type, retry=False)
        raise


def stt(wav_path):
    b = uuid.uuid4().hex
    with open(wav_path, "rb") as f:
        audio = f.read()
    body = b"".join([
        f'--{b}\r\nContent-Disposition: form-data; name="language"\r\n\r\n{LANG}\r\n'.encode(),
        f'--{b}\r\nContent-Disposition: form-data; name="audio"; filename="speech.wav"\r\n'
        f"Content-Type: audio/wav\r\n\r\n".encode(),
        audio,
        f"\r\n--{b}--\r\n".encode(),
    ])
    with api("/stt", body, f"multipart/form-data; boundary={b}") as r:
        return json.load(r)["text"].strip()


def chat(history):
    body = json.dumps({"messages": history}).encode()
    with api("/chat", body, "application/json") as r:
        return r.read().decode("utf-8").strip()


def rms(samples):
    return math.sqrt(sum(s * s for s in samples) / len(samples))


def speak(text, face, mic, kws, btn):
    """mp3 из /tts → mpg123 декодирует в PCM → считаем громкость для рта → aplay.

    Небольшой буфер aplay (300 мс) держит рот почти в синхроне со звуком.
    Пока говорит — слушает «Юкай» и кнопку. Перебить любым голосом, как на ПК,
    нельзя: на Pi нет эхоподавления, она перебивала бы сама себя.
    Возвращает True, если её перебили.
    """
    body = json.dumps({"text": text, "voiceId": VOICE_ID, "provider": "fish"}).encode()
    dec = subprocess.Popen(
        ["mpg123", "-q", "-s", "-m", "-r", str(PCM_RATE), "-"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    )
    play = subprocess.Popen(
        # 300 мс: со 100 мс был underrun, пока параллельно крутятся KWS и VAD
        ["aplay", "-q", "-f", "S16_LE", "-r", str(PCM_RATE), "-c", "1", "-B", "300000"],
        stdin=subprocess.PIPE,
    )
    stop = threading.Event()
    errors = []

    def feed():
        try:
            with api("/tts", body, "application/json") as r:
                while not stop.is_set() and (chunk := r.read(4096)):
                    dec.stdin.write(chunk)
        except Exception as e:
            if not stop.is_set():  # после kill — ожидаемый BrokenPipe
                errors.append(e)
        finally:
            try:
                dec.stdin.close()
            except OSError:
                pass

    def pump():
        carry = b""
        try:
            while pcm := dec.stdout.read(PCM_CHUNK):
                pcm = carry + pcm
                even = len(pcm) - len(pcm) % 2
                pcm, carry = pcm[:even], pcm[even:]
                if not pcm:
                    continue
                face.amplitude = min(1.0, rms(array("h", pcm)) / 32768 * 4)
                play.stdin.write(pcm)
            play.stdin.close()
            play.wait()  # доиграть хвост буфера
        except OSError:
            pass  # перебили — aplay убит

    feeder = threading.Thread(target=feed, daemon=True)
    pumper = threading.Thread(target=pump, daemon=True)
    feeder.start()
    pumper.start()

    # Пока ждали /stt и /chat, накопилось ~3 с старого звука — иначе «Юкай»
    # для перебивания ловится с этой задержкой
    mic.drain()
    stream = kws.create_stream()
    interrupted = False
    while pumper.is_alive() and not interrupted:
        _, floats, _ = mic.frame()
        stream.accept_waveform(MIC_RATE, floats)
        while kws.is_ready(stream):
            kws.decode_stream(stream)
            if kws.get_result(stream):
                interrupted = True
        if not btn.value:
            interrupted = True

    if interrupted:
        stop.set()
        play.kill()
        dec.kill()
    feeder.join(timeout=2)
    pumper.join(timeout=2)
    dec.wait()
    play.wait()
    face.amplitude = 0.0
    if errors:
        raise errors[0]
    return interrupted


EMOTION_RE = re.compile(r"\[(\w+)\]")
TAG_RE = re.compile(r"\[[^\]]*\]")  # [happy], [img: apple], [tr: x=y]


THINKING_RE = re.compile(r"<thinking>.*?</thinking>", re.S)


def parse_reply(raw):
    m = EMOTION_RE.search(raw)
    emotion = m.group(1) if m else "neutral"
    # После web_search Haiku иногда пишет рассуждения текстом, бывает без
    # открывающего тега — озвучиваем только то, что после </thinking>
    text = THINKING_RE.sub(" ", raw).rsplit("</thinking>", 1)[-1]
    return emotion, " ".join(TAG_RE.sub(" ", text).split())


# ─── Микрофон ─────────────────────────────────────────────────────────


class Mic:
    """Непрерывный arecord → очередь фреймов.

    Отдельный поток читает всегда, иначе пока main ждёт API и говорит,
    буфер ALSA переполняется и потом приходит протухшее аудио.
    Во время разговора Fish подаёт очищенный звук на Silero VAD.
    """

    def __init__(self, *, realtime=False):
        frame_length = HANDSFREE_FRAME if realtime else MIC_FRAME
        self.vad_pending = []
        self.frame_bytes = frame_length * 2 * 2  # стерео s16
        self.frame_sec = frame_length / MIC_RATE
        config = sherpa_onnx.VadModelConfig()
        config.silero_vad.model = str(KWS_DIR / "silero_vad.onnx")
        config.silero_vad.threshold = VAD_THRESHOLD
        config.silero_vad.min_silence_duration = 0.25
        config.silero_vad.min_speech_duration = 0.1
        config.sample_rate = MIC_RATE
        self.vad = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=30)
        self.q = queue.Queue(maxsize=100)
        self.live_limit = 5 if realtime else 100
        self.queue_limit = self.live_limit
        # Пишем стерео и берём левый мик: с `-c 1` plughw давал звук, в котором
        # Silero не находил речь, а KWS — «Юкай» (diag_mic.py со стерео — находил)
        cmd = ["arecord", "-q", "-D", MIC, "-f", "S16_LE", "-r", str(MIC_RATE), "-c", "2", "-t", "raw"]
        if realtime:
            cmd.extend(["-F", "10000", "-B", "80000"])  # период 10 мс, буфер 80 мс
        self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        while (data := self.proc.stdout.read(self.frame_bytes)) and len(data) == self.frame_bytes:
            if self.q.qsize() >= self.queue_limit:
                try:
                    self.q.get_nowait()  # выкидываем самое старое
                except queue.Empty:
                    pass
            self.q.put(array("h", data)[0::2])

    def read_pcm(self, *, waiting=False):
        """Левый канал в int16 без обработки моделями."""
        # На Zero 2 W прогрев нового потока KWS раз в 10 секунд занимает
        # больше 100 мс. Сохраняем эти кадры до распознавания имени.
        self.queue_limit = self.q.maxsize if waiting else self.live_limit
        try:
            return self.q.get(timeout=MIC_FRAME_TIMEOUT)
        except queue.Empty:
            code = self.proc.poll()
            if code is not None:
                raise RuntimeError(f"Захват микрофона остановлен, arecord завершился с кодом {code}") from None
            raise TimeoutError(f"Микрофон не передаёт аудио уже {MIC_FRAME_TIMEOUT:g} с") from None

    def frame(self):
        """Следующий фрейм: (int16 для wav, float для моделей, идёт ли речь)."""
        f = self.read_pcm(waiting=True)
        floats = [s / 32768 for s in f]
        # В ожидании имени микрофон Fish тоже даёт по 320 отсчётов.
        # Распознаватель имени принимает любой размер, Silero нужны 512.
        self.vad_pending.extend(floats)
        if len(self.vad_pending) >= MIC_FRAME:
            self.vad.accept_waveform(self.vad_pending[:MIC_FRAME])
            del self.vad_pending[:MIC_FRAME]
        while not self.vad.empty():
            self.vad.pop()  # сегменты не нужны, только флаг — не копим буфер
        speech = self.vad.is_speech_detected()
        if DEBUG:
            self._debug(f, speech)
        return f, floats, speech

    def _debug(self, f, speech):
        """Раз в секунду: громкость, доля речи по Silero, отставание очереди."""
        d = self.__dict__.setdefault("_dbg", {"n": 0, "peak": 0.0, "speech": 0})
        d["n"] += 1
        d["peak"] = max(d["peak"], rms(f))
        d["speech"] += speech
        if d["n"] * self.frame_sec >= 1.0:
            print(f"[mic] громкость {d['peak']:.0f}, речь {d['speech']}/{d['n']}, очередь {self.q.qsize()}")
            d.update(n=0, peak=0.0, speech=0)

    def drain(self):
        """Выкинуть накопленное — например эхо голоса Yukai из динамика."""
        while not self.q.empty():
            try:
                self.q.get_nowait()
            except queue.Empty:
                break
        self.vad_pending.clear()
        self.vad.reset()


def create_kws():
    return sherpa_onnx.KeywordSpotter(
        tokens=str(KWS_DIR / "tokens.txt"),
        encoder=str(KWS_DIR / "encoder.onnx"),
        decoder=str(KWS_DIR / "decoder.onnx"),
        joiner=str(KWS_DIR / "joiner.onnx"),
        keywords_file=str(KWS_DIR / "keywords.txt"),
        keywords_threshold=WAKE_THRESHOLD,
        keywords_score=WAKE_SCORE,
        max_active_paths=WAKE_PATHS,
        num_threads=1,
    )


def wait_wake(mic, kws, btn):
    """Ждёт «Юкай» или кнопку.

    Возвращает ("wake", последние фреймы) или ("shutdown", None). Фреймы нужны,
    потому что пока KWS решал, юзер уже начал фразу («Юкай, какая погода»).
    """
    recent = deque(maxlen=math.ceil(KWS_WARMUP_SEC / mic.frame_sec))
    seed_frames = math.ceil(WAKE_SEED_SEC / mic.frame_sec)
    stream, age = None, 0
    pressed_at = None
    ready_fd = os.environ.pop("YUKAI_READY_FD", None)
    while True:
        f, floats, speech = mic.frame()
        recent.append((f, floats))
        if stream is None or (age * mic.frame_sec > KWS_RESET_SEC and not speech):
            stream = kws.create_stream()
            for _, fl in recent:
                stream.accept_waveform(MIC_RATE, fl)
            age = 0
        else:
            stream.accept_waveform(MIC_RATE, floats)
        age += 1
        if ready_fd is not None:
            # Микрофон уже дал звук, распознаватель принял первый кадр.
            with os.fdopen(int(ready_fd), "wb") as ready:
                ready.write(b"1")
            ready_fd = None
        while kws.is_ready(stream):
            kws.decode_stream(stream)
            if kws.get_result(stream):
                return "wake", [x[0] for x in list(recent)[-seed_frames:]]
        if not btn.value:
            pressed_at = pressed_at or time.monotonic()
            if time.monotonic() - pressed_at > SHUTDOWN_HOLD:
                return "shutdown", None
        elif pressed_at:
            return "wake", []  # короткое нажатие = «Юкай»


def record_utterance(mic, wait_for, seed=()):
    """Ждёт начала речи до wait_for сек и пишет до паузы. None — так и не заговорили."""
    preroll = deque(seed, maxlen=max(10, len(seed)))  # не съесть первый слог
    frames, run, silence, waited = [], 0, 0, 0.0
    while not frames:
        f, _, speech = mic.frame()
        preroll.append(f)
        run = run + 1 if speech else 0
        if run >= SPEECH_START_FRAMES:
            frames = list(preroll)
        else:
            waited += mic.frame_sec
            if waited > wait_for:
                print("Не услышала фразу")
                return None

    while silence * mic.frame_sec < SILENCE_END and len(frames) * mic.frame_sec < MAX_UTTERANCE:
        f, _, speech = mic.frame()
        frames.append(f)
        silence = 0 if speech else silence + 1
    print(f"Фраза {len(frames) * mic.frame_sec:.1f} с")

    with wave.open(WAV_FILE, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(MIC_RATE)
        for f in frames:
            w.writeframes(f.tobytes())
    return WAV_FILE


# ─── Лицо ─────────────────────────────────────────────────────────────


class Face:
    """Поток экрана: смена эмоции — полный кадр, речь — перерисовка только зоны рта.

    Полный кадр по SPI ~100+ мс, зона рта 16x12 — единицы мс, поэтому рот
    анимируется плавно даже на Pi Zero.
    """

    def __init__(self):
        self.disp = st7789.ST7789(
            board.SPI(),
            cs=digitalio.DigitalInOut(board.CE0),
            dc=digitalio.DigitalInOut(board.D25),
            rst=digitalio.DigitalInOut(board.D27),
            baudrate=24_000_000,
            width=W,
            height=H,
        )
        self.frames = {p.stem: Image.open(p).convert("RGB") for p in EMOTIONS_DIR.glob("*.png")}
        try:
            self.status_font = ImageFont.truetype("DejaVuSans-Bold.ttf", 16)
        except OSError:
            self.status_font = None  # На ранних платах без шрифтов остаётся обычное лицо.
        if "neutral" in self.frames:
            self.frames["wake"] = self._badge("neutral", "Скажи «Юкай»", "#FFE8AE")
            self.frames["connecting"] = self._badge("neutral", "Подключаюсь…", "#B7DAFF")
            self.frames["ready"] = self._badge("listening", "Слушаю", "#89F6C0")
        self.emotion = "happy"
        self.amplitude = 0.0  # 0..1, пишет speak()
        self.overlay = None
        threading.Thread(target=self._loop, daemon=True).start()

    def set(self, emotion):
        if emotion == "connecting":
            self.overlay = None
        if emotion in self.frames:
            self.emotion = emotion

    def _badge(self, emotion, text, color):
        image = self.frames.get(emotion, self.frames["neutral"]).copy()
        if self.status_font is not None:
            draw = ImageDraw.Draw(image)
            half_width = min(116, max(72, math.ceil(draw.textlength(text, font=self.status_font) / 2) + 14))
            draw.rounded_rectangle((120 - half_width, 277, 120 + half_width, 311),
                                   radius=17, fill="#10131C", outline="#555C70")
            draw.text((120, 294), text, font=self.status_font, fill=color, anchor="mm")
        return image

    def notice(self, text):
        # Пока видна ошибка, кнопка и детектор имени продолжают работать.
        self.overlay = (self._badge("confused", text, "#FFA9AC"), time.monotonic() + 4)

    def music_card(self, text, ok):
        """Показываем варианты поиска целиком по номерам на дисплее 240×320."""
        if not self.status_font:
            return
        image = self.frames.get("neutral" if ok else "confused", self.frames["neutral"]).copy()
        draw = ImageDraw.Draw(image)
        try:
            font = ImageFont.truetype("DejaVuSans.ttf", 14)
        except OSError:
            font = self.status_font
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        rows = []
        for line in lines[:10]:
            if len(lines) == 1:
                import textwrap
                rows.extend(textwrap.wrap(line, 25)[:6])
            else:
                rows.append(line)
        top = 260 - 22 * len(rows)
        color = "#72EBA2" if ok else "#FFA9AC"
        draw.rounded_rectangle((6, top, 234, 312), radius=14, fill="#0D1518", outline="#38514C")
        draw.text((18, top + 10), "Spotify", font=self.status_font, fill=color)
        for i, row in enumerate(rows):
            # На Zero 2 W измерение длинных названий по одной букве тормозит звук.
            if len(row) > 70 or draw.textlength(row, font=font) > 204:
                lo, hi = 0, min(70, len(row))
                while lo < hi:
                    mid = (lo + hi + 1) // 2
                    if draw.textlength(row[:mid] + "…", font=font) <= 204:
                        lo = mid
                    else:
                        hi = mid - 1
                row = row[:lo] + "…"
            draw.text((18, top + 37 + 22 * i), row, font=font, fill="#F6FBFF")
        self.overlay = (image, time.monotonic() + (14 if len(lines) > 1 else 6))

    def _show(self, img, x=0, y=0):
        # ST7789 в adafruit_rgb_display не умеет bgr — меняем каналы сами
        if BGR:
            r, g, b = img.split()
            img = Image.merge("RGB", (b, g, r))
        self.disp.image(img, x=x, y=y)

    def _mouth(self, frame, level):
        """Патч зоны рта: овал с multiply-блендом, как на десктопе."""
        patch = frame.crop(MOUTH_BOX)
        if level == 0:
            return patch
        layer = Image.new("RGB", patch.size, (255, 255, 255))
        cx, cy = MOUTH_X - MOUTH_BOX[0], MOUTH_Y - MOUTH_BOX[1]
        w, h = 3 + level * 0.5, 1 + level * 1.2
        ImageDraw.Draw(layer).ellipse((cx - w, cy - h, cx + w, cy + h), fill=MOUTH_COLOR)
        return Image.blend(patch, ImageChops.multiply(patch, layer), 0.7)

    def caption(self, text):
        import textwrap
        image = Image.new("RGB", (W, H), "black")
        font = ImageFont.truetype("DejaVuSans.ttf", 15)
        lines = textwrap.wrap(text, width=22)[:13]
        ImageDraw.Draw(image).multiline_text((8, 16), "\n".join(lines), font=font, fill="white")
        self.overlay = (image, time.monotonic() + 5)

    def _loop(self):
        shown, mouth_level = None, 0
        while True:
            overlay = self.overlay
            if overlay and time.monotonic() < overlay[1]:
                if shown is not overlay:
                    self._show(overlay[0])
                    shown = overlay
                time.sleep(0.05)
                continue
            if self.emotion != shown:
                shown, mouth_level = self.emotion, 0
                self._show(self.frames[shown])
            # 5 ступеней открытия рта
            level = round(self.amplitude * 4)
            if level != mouth_level:
                mouth_level = level
                self._show(self._mouth(self.frames[shown], level), MOUTH_BOX[0], MOUTH_BOX[1])
            time.sleep(0.03)


# ─── Диалог ───────────────────────────────────────────────────────────


def turn(face, history, wav, mic, kws, btn):
    """Один обмен репликами. "done" | "interrupted" | "empty"."""
    face.set("thinking")
    text = stt(wav)
    if not text:
        face.set("neutral")
        return "empty"
    print("Ты:", text)

    history.append({"role": "user", "content": text})
    try:
        raw = chat(history)
    except Exception:
        history.pop()  # не оставлять два user подряд
        raise
    history.append({"role": "assistant", "content": raw})
    del history[:-HISTORY_LIMIT]

    emotion, reply = parse_reply(raw)
    print(f"Yukai [{emotion}]:", reply)
    face.set(emotion)
    if reply and speak(reply, face, mic, kws, btn):
        print("Перебили")
        return "interrupted"
    return "done"


def main():
    face = Face()

    fish = os.getenv("YUKAI_VOICE_MODE", "fish") == "fish"
    # Старый флаг HANDSFREE=1 мог остаться в systemd после тестовой сборки.
    # Постоянная передача микрофона требует явного выбора нового режима.
    handsfree = fish and os.getenv("YUKAI_FISH_ACTIVATION") == "always"
    kws = None if handsfree else create_kws()
    mic = Mic(realtime=fish)

    # Кнопка ReSpeaker 2-Mic — GPIO17, нажата = 0
    btn = digitalio.DigitalInOut(board.D17)
    btn.switch_to_input(pull=digitalio.Pull.UP)

    if fish:
        from fish_voice import run
        if handsfree:
            session = run(api, face, mic, None, btn, wait_wake, handsfree=True)
        else:
            session = run(api, face, mic, kws, btn, wait_wake)
        if asyncio.run(session) == "shutdown":
            face.set("sleeping")
            time.sleep(1)
            subprocess.run(["sudo", "shutdown", "-h", "now"])
        return

    history = []
    # wake — ждём «Юкай»; followup — после ответа слушаем без «Юкай»;
    # command — её перебили «Юкай»/кнопкой, сразу слушаем
    mode = "wake"
    print("Готова. Скажи «Юкай».")
    while True:
        if mode == "followup":
            wav = record_utterance(mic, FOLLOWUP_WINDOW)
        else:
            seed = []
            if mode == "wake":
                event, seed = wait_wake(mic, kws, btn)
                if event == "shutdown":
                    face.set("sleeping")
                    time.sleep(1)
                    subprocess.run(["sudo", "shutdown", "-h", "now"])
                    return
            print("Слушаю")
            face.set("listening")
            wav = record_utterance(mic, LISTEN_TIMEOUT, seed)
        mode = "wake"

        if wav is None:
            face.set("neutral")
            continue

        try:
            result = turn(face, history, wav, mic, kws, btn)
            mode = {"done": "followup", "interrupted": "command"}.get(result, "wake")
        except urllib.error.HTTPError as e:
            # 402 — trial/подписка кончилась, 429 — дневная квота
            print("API", e.code, e.read().decode("utf-8", "replace")[:200])
            face.set("sad")
        except Exception as e:
            print("Ошибка:", e)
            face.set("confused")
        # Пока ждали API, в очереди накопился звук комнаты и хвост её голоса
        mic.drain()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass  # Ctrl+C — штатная остановка
