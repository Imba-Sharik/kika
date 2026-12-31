"""Локальные команды Spotify. Только message предназначен для экрана Pi."""

import os
import re
import time
from datetime import date, datetime, timedelta
from urllib.parse import urlencode


class _Failure(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def _ok(message="Готово.", **fields):
    return dict(ok=True, status="ok", message=message, **fields)


def _require(condition):
    if not condition:
        raise _Failure("invalid", "Уточни команду.")


def _found(items):
    if not items:
        raise _Failure("no_match", "Ничего не найдено.")
    return items


def _key(name):
    return re.sub(r"[\W_]+", "", name.casefold())


def _title(item):
    artists = ", ".join(a["name"] for a in item.get("artists") or [] if a and a.get("name"))
    return " — ".join(filter(None, (item.get("name"), artists)))


def _uri(item, kind="track"):
    uri = (item or {}).get("uri")
    if isinstance(uri, str) and re.fullmatch(rf"spotify:{kind}:[a-zA-Z0-9]{{22}}", uri):
        return uri


def _tracks(items):
    # Оставляем только то, что нужно для экрана и повторного запуска.
    return [(uri, _title(t)) for t in items if (uri := _uri(t)) and t.get("is_playable") is not False]


def _list(tracks):
    return _ok("\n".join(f"{i}. {name}" for i, (_, name) in enumerate(_found(tracks)[:10], 1)),
               count=min(len(tracks), 10))


class MusicController:
    def __init__(self, api, *, local=None):
        self.api = api
        self.local = local
        self.device_name = os.getenv("SOLOIST_DEVICE_NAME") or "Yukai"
        self.reset()

    def reset(self):
        self.results = []
        self.heard = []
        self.navigation = None

    def remember(self, player):
        device = (player or {}).get("device") or {}
        if (device.get("name") != self.device_name or device.get("is_private_session")
                or device.get("is_active") is False or device.get("is_restricted")
                or not player.get("is_playing") or device.get("volume_percent") == 0):
            return
        tracks = _tracks([player.get("item")])
        if tracks and tracks[0][1] and (not self.heard or tracks[0][0] != self.heard[0][0]):
            self.heard = tracks + self.heard[:49]

    def _get(self, path, **params):
        return self.api("GET", path + ("?" + urlencode(params) if params else "")) or {}

    def _device(self, mode="active", transfer=None):
        devices = self._get("me/player/devices").get("devices", [])
        # По типу выбираем только при явном переносе и единственном совпадении.
        target = (transfer or "").casefold()
        if target in ("телефон", "phone", "смартфон", "smartphone"):
            matches = [d for d in devices if d.get("type", "").casefold() == "smartphone"]
        elif target in ("компьютер", "пк", "computer", "pc"):
            matches = [d for d in devices if d.get("type", "").casefold() == "computer"]
        elif target and target not in ("юкай", "yukai"):
            matches = [d for d in devices if d.get("name", "").casefold() == target]
        else:
            matches = [d for d in devices if d.get("name") == self.device_name]
            # После загрузки Spotify иногда ещё не показывает колонку.
            # Решение о переносе принимаем только при явном запросе трека.
            if not matches and not transfer and mode == "start" and self.local and self.local.activate():
                for delay in (0.3, 0.85):
                    time.sleep(delay)
                    devices = self._get("me/player/devices").get("devices", [])
                    matches = [d for d in devices if d.get("name") == self.device_name]
                    if matches:
                        break
        if len(matches) > 1:
            raise _Failure("ambiguous", "Несколько устройств с таким именем.")
        if not matches or not matches[0].get("id") or matches[0].get("is_restricted"):
            raise _Failure("no_device", "Устройство недоступно.")
        # Пустой play не должен перехватить сессию телефона.
        inactive = not matches[0].get("is_active")
        if not transfer and inactive and (mode == "active" or
                mode == "resume" and any(d.get("is_active") for d in devices)):
            raise _Failure("no_device", f"Сначала выбери {self.device_name} в Spotify.")
        return matches[0]

    def _player(self, device):
        player = self._get("me/player")
        current = player.get("device") or {}
        if (current.get("id") != device["id"] or current.get("is_restricted")
                or current.get("is_active") is False):
            raise _Failure("no_device", "Нет активного плеера на роботе.")
        self.remember(player)
        return player

    def _play(self, uris=None, context=None, *, mode="start"):
        device = self._device(mode)
        body = {"uris": uris} if uris else {"context_uri": context} if context else None
        self.api("PUT", "me/player/play?" + urlencode(dict(device_id=device["id"])), body)
        # 204 подтверждает приём команды. Ждём две позиции одного трека на нужном устройстве.
        sample = None
        for delay in (0.4, 0.85, 1.2):
            time.sleep(delay)
            player = self._get("me/player")
            current = player.get("device") or {}
            item = player.get("item") or {}
            uri, progress = _uri(item), player.get("progress_ms")
            if (current.get("id") != device["id"] or current.get("is_active") is False
                    or current.get("is_restricted") or not player.get("is_playing")
                    or not uri or type(progress) is not int or progress < 0
                    or (uris and uris[0] not in (uri, _uri(item.get("linked_from"))))
                    or (context and (player.get("context") or {}).get("uri") != context)):
                sample = None
                continue
            if sample and sample[0] == uri and progress > sample[1] and current.get("volume_percent") != 0:
                self.remember(player)
                return _ok("Играет музыка." if current.get("is_private_session") else "▶ " + _title(item))
            sample = uri, progress
        if current.get("id") == device["id"] and current.get("volume_percent") == 0:
            raise _Failure("muted", "На роботе выключен звук.")
        raise _Failure("stalled", "Не удалось подтвердить воспроизведение.")

    def _search(self, query):
        explicit = re.match(r"^(?:artist\s*:|исполнител[ья]\s+|групп[уа]\s+)\s*", query, re.I)
        if explicit:
            query = query[explicit.end():].strip(' «»"')
            _require(_key(query))
        data = self._get("search", q=query, type="artist" if explicit else "track,artist", limit=5)
        tracks = data.get("tracks", {}).get("items", [])
        artists = [a for a in data.get("artists", {}).get("items", [])
                   if a and _key(a["name"]) == _key(query)]
        if not explicit and (not artists or any(t and _key(t.get("name", "")) == _key(query) for t in tracks)):
            return _tracks(tracks), False
        if len(artists) > 1:
            raise _Failure("ambiguous", "Несколько исполнителей с таким именем. Уточни песню.")
        artist = _found(artists)[0]
        artist_id = artist.get("id") or (_uri(artist, "artist") or "").split(":")[-1]
        _found(re.fullmatch(r"[a-zA-Z0-9]{22}", artist_id))
        try:
            top = self._get(f"artists/{artist_id}/top-tracks").get("tracks", [])
        except Exception as exc:
            # В некоторых режимах Web API доступен только поиск.
            if getattr(exc, "code", None) not in (400, 403, 404, 410):
                raise
            top = []
        if not top:
            data = self._get("search", q=f'artist:"{artist["name"]}"', type="track", limit=10)
            top = [t for t in data["tracks"]["items"] if t and
                   any(a.get("id") == artist_id for a in t.get("artists", []))]
        return _tracks(top), True

    def _playlist(self, query):
        match = None
        for offset in range(0, 1000, 50):
            page = self._get("me/playlists", limit=50, offset=offset)
            for playlist in page.get("items", []):
                if playlist and _key(playlist["name"]) == _key(query):
                    if match:
                        raise _Failure("ambiguous", "Нашлось несколько плейлистов с таким названием.")
                    match = playlist
            if not page.get("next"):
                return self._play(context=_found(_uri(match, "playlist")))
        raise _Failure("ambiguous", "Не удалось проверить все плейлисты.")

    def _history(self, yesterday=False):
        params = {"limit": 50}
        if yesterday:
            today = date.today()
            params["before"] = int(datetime.combine(today, datetime.min.time()).timestamp() * 1000)
        items = self._get("me/player/recently-played", **params).get("items", [])
        if yesterday:
            items = [i for i in items if datetime.fromisoformat(i["played_at"]).astimezone().date()
                     == today - timedelta(days=1)]
        return _tracks(i.get("track") for i in items)

    def _back(self, current, report, earlier):
        # Не включаем в маршрут треки, запущенные самой навигацией назад.
        nav = self.navigation
        if report or not nav or nav["uri"] != current or time.monotonic() >= nav["until"]:
            skip = 1 if self.heard and self.heard[0][0] == current else 0
            self.navigation = nav = dict(uri=current, tracks=self.heard[skip:], fetched=False,
                                         reported=False, until=time.monotonic() + 60)
        tracks = nav["tracks"]
        if earlier and nav["reported"]:
            tracks.pop(0)
            nav["reported"] = False
        if not tracks and not nav["fetched"]:
            seen = {current, *(uri for uri, _ in self.heard)}
            for uri, title in self._history():
                if uri not in seen:
                    tracks.append((uri, title))
                    seen.add(uri)
            nav["fetched"] = True
        uri, title = _found(tracks)[0]
        if report:
            nav["reported"] = True
            return _ok(title)
        result = self._play([uri], mode="active")
        tracks.pop(0)
        nav.update(uri=uri, reported=False, until=time.monotonic() + 60)
        return result

    def execute(self, name, value=None):
        try:
            return self._execute(name, value)
        except _Failure as exc:
            return dict(ok=False, status=exc.status, message=str(exc))
        except Exception as exc:
            code = getattr(exc, "code", None)
            # Не печатаем URL, тексты запросов и содержимое исключения.
            print("Music: API", code if type(code) is int else type(exc).__name__)
            if code == 401:
                self.reset()
            message = {401: "Подключи Spotify заново.", 403: "Spotify не разрешил команду.",
                       429: "Попробуй чуть позже."}.get(code, "Не удалось выполнить команду Spotify.")
            return dict(ok=False, status="error", message=message)

    def _execute(self, name, value):
        query = value.strip() if isinstance(value, str) else ""
        if name == "pause" and self.local and self.local.pause():
            return _ok("Музыка на паузе.")
        if name in ("play_music", "search", "add_queue", "play_playlist", "create_playlist", "transfer_playback"):
            _require(_key(query) and len(query) <= 200)
        if name == "create_playlist":
            _require(len(query) <= 100)
            self.api("POST", "me/playlists", {"name": query, "public": False})
            return _ok(f"Создан приватный плейлист «{query}».")
        if name == "transfer_playback":
            device = self._device(transfer=query)
            self.api("PUT", "me/player", {"device_ids": [device["id"]]})
            return _ok("Перенесено на " + device["name"])
        if name == "play_history":
            _require(value in (None, "recent", "yesterday"))
            if value == "yesterday":
                return _list(self._history(True))
            combined = self.heard + self._history()
            return _list(list(dict(combined).items()))
        if name == "play_playlist":
            return self._playlist(query)
        if name == "play":
            return self._play(mode="resume")
        if name == "play_result":
            _require(type(value) is int and 1 <= value <= 5)
            return self._play([_found(self.results[value-1:value])[0][0]])
        if name in ("search", "play_music", "add_queue"):
            if name == "search":
                self.results = []
            tracks, artist = self._search(query)
            uri, title = _found(tracks)[0]
            if name == "search":
                self.results = tracks[:5]
                return _list(self.results)
            if name == "play_music":
                return self._play([u for u, _ in tracks] if artist else [uri])
            device = self._device()
            self.api("POST", "me/player/queue?" + urlencode(dict(uri=uri, device_id=device["id"])))
            return _ok("В очереди — " + title)

        _require(name in ("pause", "next", "previous", "get_queue", "repeat", "shuffle", "now_playing",
                          "like_track", "set_volume", "adjust_volume", "seek", "previous_info", "history_back"))
        device = self._device()

        def control(action, **params):
            path = f"me/player/{action}?" + urlencode(dict(device_id=device["id"], **params))
            self.api("POST" if action in ("next", "previous") else "PUT", path)
            return _ok()

        if name == "pause":
            try:
                return control("pause")
            except Exception as exc:
                # В момент переключения устройств Connect иногда возвращает
                # 404. После таймаута пауза уже могла сработать. Перед повтором
                # проверяем тот же ID, чтобы не остановить плеер на телефоне.
                if not isinstance(exc, TimeoutError) and getattr(exc, "code", None) not in (404, 502, 503, 504):
                    raise
                time.sleep(0.35)
                state = self._player(device)
                if state.get("is_playing") is False:
                    return _ok("Музыка на паузе.")
                if state.get("is_playing") is not True:
                    raise
                return control("pause")
        if name in ("next", "previous"):
            return control(name)
        if name == "get_queue":
            return _list(_tracks(self._get("me/player/queue").get("queue", [])))
        if name == "repeat":
            _require(value in ("track", "context", "off"))
            return control("repeat", state=value)
        if name == "shuffle":
            _require(type(value) is bool)
            return control("shuffle", state=str(value).lower())

        player = self._player(device)
        item, current = player.get("item") or {}, player["device"]
        if name == "now_playing":
            title = "Приватный сеанс" if current.get("is_private_session") else _found(_title(item))
            return _ok(("▶ " if player.get("is_playing") else "Ⅱ ") + title)
        if name == "like_track":
            self.api("PUT", "me/library?" + urlencode(dict(uris=_found(_uri(item)))))
            return _ok("Добавлено в любимые.")
        if name in ("previous_info", "history_back"):
            _require(value in (None, "earlier"))
            return self._back(_uri(item), name == "previous_info", value == "earlier")
        _require(type(value) is int)
        if name == "seek":
            progress, duration = player.get("progress_ms"), item.get("duration_ms")
            _require(type(progress) is int and type(duration) is int and duration > 0)
            position = min(duration - 1, max(0, progress + value * 1000))
            control("seek", position_ms=position)
            return _ok(f"{position // 60000}:{position // 1000 % 60:02}")
        _require((-100 if name == "adjust_volume" else 0) <= value <= 100)
        level = current.get("volume_percent")
        if current.get("supports_volume") is False or type(level) is not int:
            raise _Failure("error", "На этом плеере нельзя изменить громкость.")
        level = min(100, max(0, level + value)) if name == "adjust_volume" else value
        control("volume", volume_percent=level)
        return _ok(f"Громкость {level}%")
