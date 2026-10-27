"""Ужимает арт эмоций с десктопа (928x1232 RGBA) под экран Pi (240x320 RGB).

Запуск из корня репо: python apps/pi/prepare_emotions.py
Пропорции 3:4 совпадают — без обрезки. Прозрачность заливаем фоном экрана.
"""
from pathlib import Path

from PIL import Image

SRC = Path("apps/frontend/public/yukai/emotions")
DST = Path("apps/pi/emotions")
SIZE = (240, 320)
BG = (20, 20, 40)

DST.mkdir(exist_ok=True)
for src in sorted(SRC.glob("*.png")):
    img = Image.open(src).convert("RGBA").resize(SIZE, Image.LANCZOS)
    out = Image.new("RGB", SIZE, BG)
    out.paste(img, mask=img.getchannel("A"))
    out.save(DST / src.name, optimize=True)
    print(src.name)
