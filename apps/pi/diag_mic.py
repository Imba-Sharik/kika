"""Диагностика микрофона: пишет 5 сек и показывает, что видят модели.

Запуск (Yukai остановить — микрофон занят):
  sudo systemctl stop yukai
  ~/yukai/bin/python ~/yukai/diag_mic.py      # и сразу сказать «Юкай, привет»
  sudo systemctl start yukai
"""
import math
import subprocess
from array import array
from pathlib import Path

import sherpa_onnx

KWS_DIR = Path(__file__).resolve().parent / "kws"
MIC = "plughw:wm8960soundcard"
RATE, FRAME, SEC = 16000, 512, 10

rec = subprocess.Popen(
    ["arecord", "-q", "-D", MIC, "-f", "S16_LE", "-r", str(RATE), "-c", "2", "-t", "raw", "-d", str(SEC + 1)],
    stdout=subprocess.PIPE,
)
# Первая секунда — щелчок старта микрофона и тишина, её выкидываем
rec.stdout.read(RATE * 4)
print(f"Говори: «Юкай» ... пауза ... «Юкай» ... пауза ... «Юкай, привет» ({SEC} сек)")
raw = rec.stdout.read()
rec.wait()
both = array("h", raw)
left, right = both[0::2], both[1::2]

# Для разбора на ПК: scp igor@192.168.0.17:/tmp/diag.wav .
import wave

with wave.open("/tmp/diag.wav", "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(RATE)
    w.writeframes(raw)
clipped = sum(1 for s in both if abs(s) >= 32000)
print(f"Перегруз: {clipped} сэмплов на пределе ({100 * clipped / max(1, len(both)):.2f}%)")


def rms(x):
    return math.sqrt(sum(s * s for s in x) / max(1, len(x)))


print(f"Громкость: левый {rms(left):.0f}, правый {rms(right):.0f} (тишина ~100-300, речь рядом 1000+)")
print("По полсекунды (левый):", " ".join(f"{rms(left[i:i + 8000]):.0f}" for i in range(0, len(left), 8000)))

for name, ch in (("левый", left), ("правый", right)):
    config = sherpa_onnx.VadModelConfig()
    config.silero_vad.model = str(KWS_DIR / "silero_vad.onnx")
    config.silero_vad.threshold = 0.4
    config.sample_rate = RATE
    vad = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=30)
    kws = sherpa_onnx.KeywordSpotter(
        tokens=str(KWS_DIR / "tokens.txt"),
        encoder=str(KWS_DIR / "encoder.onnx"),
        decoder=str(KWS_DIR / "decoder.onnx"),
        joiner=str(KWS_DIR / "joiner.onnx"),
        keywords_file=str(KWS_DIR / "keywords.txt"),
        keywords_threshold=0.15,
        keywords_score=2.0,
        num_threads=1,
    )
    stream = kws.create_stream()
    speech, wake = 0, False
    for i in range(0, len(ch) - FRAME, FRAME):
        floats = [s / 32768 for s in ch[i:i + FRAME]]
        vad.accept_waveform(floats)
        speech += vad.is_speech_detected()
        stream.accept_waveform(RATE, floats)
        while kws.is_ready(stream):
            kws.decode_stream(stream)
            wake = wake or bool(kws.get_result(stream))
    print(f"Канал {name}: речь {speech * FRAME / RATE:.1f} с, «Юкай» {'ДА' if wake else 'нет'}")
