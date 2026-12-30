# Yukai на Raspberry Pi Zero 2WH

Обновление существующей установки Raspberry Pi OS Lite ARM64 с настроенными ReSpeaker, экраном, venv, emotions и kws. На ПК из корня репозитория с Node.js 24 выполните `node apps/pi/build.mjs`. Установка npm-пакетов не нужна. Каталог apps/pi/dist содержит клиент без паролей, моделей и бинарника Soloist.

Для [автообновления при запуске](ota/README.md) проверьте, что в dist/ota есть signing.pub из репозитория. Установите базовый клиент по инструкции ниже один раз, проверьте голос и лишь затем включите загрузчик. Пересобирать ОС не нужно.

## Голос

В Strapi нужны маршрут /fish-voice/session, FISH_AUDIO_API_KEY и FISH_VOICE_AGENT_ID. Не отключайте FISH_VOICE_AGENT_ENABLED. На Pi сохраните ~/yukai/.env с YUKAI_EMAIL и YUKAI_PASSWORD. Если включён Overlay FS, отключите его через raspi-config и перезагрузитесь перед копированием. Питание до возврата Overlay FS отключайте только через shutdown.

Скопируйте содержимое dist в ~/yukai/ без удаления других файлов. Затем на Pi выполните

```sh
cd ~/yukai
sudo systemctl stop yukai
sudo apt install fonts-dejavu-core
bin/python -m pip install --only-binary=:all: -r requirements-voice.txt
sudo systemctl start yukai
journalctl -u yukai -f
```

Режим fish включён по умолчанию. Для отката задайте YUKAI_VOICE_MODE=legacy в .env и перезапустите сервис. Скажите «Юкай» или нажмите кнопку. В активном диалоге можно продолжать без имени. Для прерывания ответа используйте имя или кнопку. Долгое нажатие выключает Pi. Fish получает аудио только в активном сеансе, включая произнесённые команды. На Pi нет аппаратного эхоподавления.

## Spotify

Автономный Spotify Connect можно настроить отдельно. Управляйте музыкой из приложения Spotify на телефоне. [Правила Spotify](https://developer.spotify.com/policy) запрещают голосовое управление.

Для звука через PipeWire установите pipewire-pulse, wireplumber, pulseaudio-utils и libasound2-plugins. Выполняйте от igor

```sh
sudo loginctl enable-linger igor
systemctl --user enable --now pipewire-pulse.socket wireplumber.service
pactl info
pactl list short sinks
pactl list short sources
id -u
```

Выберите ReSpeaker как выход и вход по умолчанию. Добавьте в ~/yukai/.env следующие строки, заменив 1000 на UID igor

```ini
YUKAI_MIC=pulse
YUKAI_OUTPUT=pulse
XDG_RUNTIME_DIR=/run/user/1000
PULSE_SERVER=unix:/run/user/1000/pulse/native
SOLOIST_DEVICE_NAME=Yukai
```

Для личного использования скачайте [Soloist Linux ARM64](https://developer.spotify.com/personal/documentation/soloist/reference/downloads-and-updates) отдельно и установите исполняемый файл в ~/.local/bin/soloist. Следите за сроком действия сборки. Каждый владелец с Premium получает свой ключ. Замените ранее раскрытый ключ. При выключенном Overlay FS остановите старый сервис, если он уже установлен. Введите ключ один раз по запросу [setup-api-key](https://developer.spotify.com/personal/documentation/soloist/reference/command-line). Из старого soloist.env удалите SOLOIST_API_KEY. В этом файле теперь можно указать только имя устройства SOLOIST_DEVICE_NAME.

```sh
mkdir -p ~/.config/systemd/user
install -d -m 0700 ~/.local/share/soloist
~/.local/bin/soloist setup-api-key --data-dir ~/.local/share/soloist
cp ~/yukai/yukai-soloist.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now yukai-soloist
sudo systemctl restart yukai
```

На телефоне в той же сети выберите Yukai в Spotify Connect и проверьте звук вручную. Завершите [привязку](https://developer.spotify.com/personal/documentation/soloist/concepts/authentication) перед возвратом Overlay FS, чтобы сессия сохранилась. При смене аккаунта снова потребуется доступ на запись. Для воспроизведения через Connect QR и SPOTIFY_CLIENT_ID не нужны. Пакеты обновлений Yukai не содержат данные Soloist.
