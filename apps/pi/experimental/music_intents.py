"""Локальный разбор финальных реплик Fish. Словарь команд общий по смыслу с voiceCommand.ts."""

import re
from time import monotonic


Intent = tuple[str, object]

_WAKE = re.compile(
    r"^(?:(?:эй|hey)[\s,!.]+)?(?:ю[ -]?ка(?:й(?:ка)?)?|юки|юкаи|yu[ -]?ka[iy]?|ユカイ|유카이|尤凯)"
    r"(?=$|[\s,.:!?—-])[\s,.:!?—-]*", re.I)
_SPOTIFY = r"(?:spotify|spot[ -]ify|сп[ао]т[ие][ -]?фа(?:[йи]е?|е[м]?))"
_POLITE = re.compile(
    r"^(?:(?:пожалуйста|давай|please|(?:ты )?можешь(?:(?: ли)? ты)?|можете|не мог(?:ла)? бы ты|"
    r"можно|а теперь|теперь)[ ,:]+)+|[ ,]+(?:пожалуйста|please)$", re.I)
_PLAY = r"(?:в ?ключи(?:ть)?|включай|по ?ставь|поставить|запусти(?:ть)?|проиграй|проиграть|play)"
_SEARCH = r"(?:найди|найти|поищи|поискать|search(?: for)?)"
_TITLE = r"(?:песн[юи]|трек(?:и)?|композицию|музыку|исполнителя|группу|артиста|song|track|music)"
_ORDINALS = {
    word: index for index, group in enumerate((
        "1 один одну первый первая первую",
        "2 два две второй вторая вторую",
        "3 три третий третья третью",
        "4 четыре четвертый четвертая четвертую",
        "5 пять пятый пятая пятую",
    ), 1) for word in group.split()
}
_NUMBERS = {word: n for n, word in enumerate(
    "ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать "
    "тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать".split())}
_NUMBERS.update(одну=1, одна=1, две=2, двадцать=20, тридцать=30, сорок=40, пятьдесят=50,
                шестьдесят=60, семьдесят=70, восемьдесят=80, девяносто=90, сто=100)


def _numbers(phrase: str) -> str:
    words = [str(_NUMBERS.get(word, word)) for word in phrase.split()]
    return re.sub(r"\b([2-9])0 ([1-9])\b", r"\1\2", " ".join(words))


def _levels_and_time(phrase: str) -> Intent | None:
    s = _numbers(phrase)
    percent = r"(?:\s*%| процент(?:а|ов)?)?"
    level = re.fullmatch(
        r"(?:(?:включи|сделай|поставь|установи|выстави|подними|увеличь|уменьши|снизь|верни) )?"
        r"(?:громкость(?: музыки| spotify)?|звук|volume)(?: на| до)? "
        rf"(\d{{1,3}}{percent}|максимум|полную|максимальную)", s)
    if level:
        amount = re.match(r"\d+", level[1])
        return "set_volume", int(amount[0]) if amount else 100

    small = r"\b(?:чуть(?:[-‑– ]чуть)?|немного|слегка|маленько)\b"
    normal = " ".join(re.sub(small, "", s).split())
    delta = re.fullmatch(
        r"(?:(?:сделай|давай|можно|еще) )*(?:музыку |звук )?"
        r"(потише|тише|погромче|громче|убавь|прибавь|louder|quieter)"
        rf"(?: музыку| звук| громкость)?(?: на (\d{{1,3}}){percent})?", normal)
    if delta:
        step = int(delta[2]) if delta[2] else (5 if normal != s else 10)
        return "adjust_volume", -step if delta[1] in ("потише", "тише", "убавь", "quieter") else step

    seek = re.fullmatch(
        r"(?:перемотай|отмотай|промотай|назад|вперед|rewind|forward)(?: назад| вперед)?(?: на)? "
        r"(?:(\d{1,4}) )?(минут[ауы]?|секунд[ауы]?|seconds?|minutes?)(?: назад| вперед)?", s)
    if seek:
        seconds = int(seek[1] or 1) * (60 if seek[2].startswith(("мин", "min")) else 1)
        return "seek", -seconds if re.search(r"назад|отмотай|rewind", s) else seconds
    if re.fullmatch(r"(?:отмени|выключи) таймер(?: сна)?", s):
        return "sleep_timer", 0
    timer = re.fullmatch(
        r"(?:(?:выключи|останови|поставь на паузу)(?: музыку| плеер)? через|таймер(?: сна)? на|sleep timer) "
        r"(?:полчаса|час|(\d{1,4}) (минут[ауы]?|час(?:а|ов)?|minutes?))", s)
    if timer:
        if not timer[1]:
            return "sleep_timer", 30 if s.endswith("полчаса") else 60
        return "sleep_timer", int(timer[1]) * (60 if timer[2].startswith("час") else 1)
    return None


# Сначала проверяем полную фразу, чтобы «поставь на паузу» не стало поиском песни.
_SIMPLE = {
    "music_help": (
        r"(?:(?:а )?ты )?(?:(?:умеешь|можешь)(?: ли ты)? )?"
        r"(?:управлять (?:музыкой|spotify)|работать с spotify|пользоваться spotify|"
        r"искать (?:песни|музыку|треки)(?: в spotify)?|включать spotify)|"
        r"(?:(?:а )?ты )?умеешь (?:в spotify )?(?:включать|включить|ставить|искать)"
        r"(?: музыку| песни| треки| spotify)?(?: через spotify)?|"
        r"какие (?:у тебя )?(?:есть )?музыкальные команды|"
        r"(?:(?:ты )?умеешь(?: ли ты)? |как (?:мне |тебя попросить )?)"
        r"(?:включать|включить|ставить|слушать|проигрывать) музыку(?: в spotify)?|"
        r"(?:включать|ставить|проигрывать) музыку(?: в spotify)?|"
        r"(?:что (?:ты )?(?:умеешь|можешь)|какие (?:у тебя )?(?:есть )?команды)(?: делать)? "
        r"(?:(?:в )?spotify|с музыкой|для музыки)|как (?:работает|пользоваться) spotify"
    ),
    "pause": (
        r"стоп|пауза|на паузу|включи паузу|(?:останови(?:ть)?|выключи(?:ть)?|прекрати)(?: музыку| песню| трек| spotify)?|"
        r"(?:поставь|поставить) (?:(?:музыку|трек|песню|spotify) )?на паузу|(?:pause|stop)(?: the)?(?: music| spotify)?"
    ),
    "next": (
        rf"(?:{_PLAY} )?следующ(?:ий|ая|ую)(?: трек| песня| песню)?|"
        r"переключи (?:трек|песню)|next(?: track| song)?"
    ),
    "previous": (
        rf"(?:(?:нет )?(?:(?:{_PLAY}|верни) )?|не )"
        r"(?:предыдущ(?:ий|ая|ую)(?: трек| песня| песню)?|прошл(?:ый трек|ая песня|ую песню)|previous(?: track| song)?)"
    ),
    "previous_info": (
        r"(?:а )?(?:что (?:было|играло|звучало) (?:до этого|перед этим|раньше)|"
        r"какая (?:была )?(?:предыдущая|прошлая) песня|как называлась предыдущая песня|"
        r"какой (?:был )?предыдущий трек|what played before)"
    ),
    "history_back": (
        r"(?:(?:не|нет|а) )?(?:до этого другая была|до этого|еще раньше|еще одну назад|"
        r"перед ней|предыдущую тогда|включи ту что была до этого)"
    ),
    "recognize_music": (
        r"(?:распознай|определи|узнай) .*(?:песн|музык|трек|играет).*|зашазамь(?: .*)?|"
        r"(?:что|какая|какой).*(?:музык|песн|трек|играет).*(?:в видео|на видео|в ролике|на ютубе).*|"
        r"recognize (?:song|music)"
    ),
    "now_playing": (
        r"(?:что|какая|какой|кто) (?:за |сейчас |это |эта |тут )*"
        r"(?:играет|песня|музыка|трек|поет|исполняет)(?: сейчас)?(?: играет| звучит)?(?: в spotify)?|"
        r"как называется (?:эта |этот )?(?:песня|трек|музыка)|"
        r"(?:какая|какой) (?:сейчас )?(?:играет|звучит) (?:песня|музыка|трек)|"
        r"назови (?:песню|трек|исполнителя)|what(?:'s| is) playing|now playing"
    ),
    "play": (
        r"продолжи(?: музыку)?|возобнови(?: воспроизведение| музыку)?|сними с паузы|resume|"
        rf"{_PLAY} (?:музыку|музыка|spotify|music)(?: снова| опять| в spotify)?"
    ),
    "like_track": (
        r"добавь (?:трек |песню |это )?в (?:любимые|избранное)|лайкни(?: трек| песню)?|like (?:this )?(?:song|track)"
    ),
    "get_queue": (
        r"что дальше|что (?:там |у нас )?в очереди|покажи очередь|ка(?:кой|кая) следующ\w* (?:трек|песня)|show queue"
    ),
}


def _control(phrase: str) -> Intent | None:
    for name, pattern in _SIMPLE.items():
        if re.fullmatch(pattern, phrase):
            return name, None
    if re.fullmatch(r"включи повтор|поставь (?:трек |песню )?на повтор|повторяй(?: плейлист)?|"
                    r"repeat|выключи повтор|отключи повтор", phrase):
        if phrase.startswith(("выключи", "отключи")):
            return "repeat", "off"
        return "repeat", "context" if phrase.endswith("плейлист") else "track"
    if re.fullmatch(r"перемешай(?: музыку| треки| плейлист)?|shuffle|"
                    r"(?:включи|выключи|отключи) (?:шаффл|перемешивание|случайный порядок)", phrase):
        return "shuffle", not phrase.startswith(("выключи", "отключи"))
    if re.fullmatch(r"что (?:играло|я слушала?)(?: вчера| недавно)?|"
                    r"(?:покажи )?истори[яю] (?:прослушиваний|прослушивания|песен|музыки)|"
                    r"последние (?:песни|треки)|recently played", phrase):
        return "play_history", "yesterday" if "вчера" in phrase else "recent"
    return _levels_and_time(phrase)


_NAMED = (
    ("create_playlist", r"(?:создай (?:новый )?плей[ -]?лист(?: с названием)?|create playlist) (.+)"),
    ("play_playlist", rf"(?:{_PLAY} (?:мой(?: плей[ -]?лист)?|плей[ -]?лист|playlist)) (.+)"),
    ("add_queue", r"(?:добавь в очередь|следующей поставь|поставь следующим|queue) (.+)"),
    ("add_queue", r"добавь (.+) в очередь"),
    ("transfer_playback", r"(?:переключи|перенеси|переведи)(?: музыку| воспроизведение)? на (.+)"),
)
_NOT_MUSIC = re.compile(
    r"^(?:свет|светильник|ламп\w*|фонарик|камеру|экран|телевизор|компьютер|микрофон|"
    r"режим|кондиционер|чайник|обогреватель|таймер|будильник|напоминание|задачу|встречу|"
    r"фильм|сериал|ролик|видео|игру|приложение|погоду|новости|сайт|курс|рецепт|адрес|номер|"
    r"кафе|магазин|ресторан|ближайш\w*|информацию|ответ|решение|перевод|текст|ошибку|диагноз|меня|"
    r"громкость|звук|на|в|все|мне|как|где|что|почему|кто|ты|я|нет|да|спасибо|не|"
    r"привет|отмена|отмени|хватит|пока|потом|ладно|хорошо|расскажи|скажи|помоги|забудь|"
    r"weather|the lights)\b", re.I)


def _unquote(value: str) -> str:
    return value.strip(' ,:«»"“”„')


def _request(raw: str, last: str, question: bool) -> Intent | None:
    spotify = re.search(rf"\b{_SPOTIFY}\b", raw, re.I)
    raw = re.sub(rf"\s+(?:в|на|из|через|on) {_SPOTIFY}\b", "", raw, flags=re.I)
    for name, pattern in _NAMED:
        match = re.fullmatch(pattern, raw, re.I)
        if match and (title := _unquote(match[1])):
            return name, title

    play = re.fullmatch(rf"{_PLAY}(?:[ ,:]+(.*))?", raw, re.I)
    search = re.fullmatch(rf"{_SEARCH}[ ,:]+(.+)", raw, re.I)
    command = play or search
    value = (command[1] or "") if command else raw
    # Номер имеет смысл только после выдачи. За пределами неё «вторую» не ищем как песню.
    choice = re.fullmatch(r"(?:(?:трек|песню|вариант) )?(?:номер )?(\w+)(?: трек| песню| вариант)?",
                          value.lower().replace("ё", "е"))
    if choice and not search:
        number = _ORDINALS.get(choice[1])
        if number and last == "search":
            return "play_result", number
        if number or re.fullmatch(r"(?:шест|седьм|восьм|девят|десят)(?:ой|ая|ую|ый)", choice[1]):
            return None
        if last == "search" and choice[1].isdigit():
            return None

    if command:
        value = re.sub(rf"^{_SPOTIFY}[ ,]+", "", value, flags=re.I)
        prefix = re.match(rf"{_TITLE}(?: под названием)?(?:[ ,:]+|$)", value, re.I)
        if prefix:
            value = value[prefix.end():]
        title = _unquote(value)
        if not title and play:
            return "play_music", ""
        if not title:
            return None
        if prefix and prefix[0].lower().startswith(("группу", "исполнителя", "артиста")):
            return ("search" if search else "play_music"), "artist:" + title
        if not (prefix or spotify) and value == title:
            if re.fullmatch(r"е[её]|его|обратно|снова", title, re.I):
                return ("play", None) if last else None
            if _NOT_MUSIC.match(title):
                return None
            # «Найди» без указания музыки часто относится к обычному поиску.
            if search and not last and not title.istitle() and not re.search(r"[a-z]", title, re.I):
                return None
        return ("search" if search else "play_music"), title

    retry = "search" if last == "search_title" else "play_music"
    if last in ("pause", "play_music", "title", "search_title"):
        if re.search(r"имел[аи]? в виду|я сказал[а]?|по буквам|i meant", raw, re.I):
            letters = re.search(r"\b[a-z](?:\s*[-–—.]\s*[a-z]){2,15}$", raw, re.I)
            if letters:
                return retry, re.sub("[^a-zA-Z]", "", letters[0]).upper()
    if last in ("title", "search_title") and not question and len(raw) <= 100 and not _NOT_MUSIC.match(raw):
        return retry, _unquote(raw)
    return None


class MusicIntents:
    """Один экземпляр на диалог. Храним вид команды, без текста и истории названий."""

    def __init__(self):
        self._last = ""
        self._until = 0.0

    def expect_title(self) -> None:
        """Следующая короткая реплика отвечает на вопрос о названии песни."""
        # Уточнение поискового запроса не даёт команды включить первый результат.
        self._last = "search_title" if self._last == "search" else "title"
        self._until = monotonic() + 60

    def parse(self, text: str) -> Intent | None:
        """None оставляет реплику модели. Пустой play_music просит уточнить название."""
        raw = " ".join(text.split()).strip(" .!?,:—")
        raw = _POLITE.sub("", _WAKE.sub("", raw))
        if not raw:
            return None
        raw = re.sub(rf"^({_PLAY}|{_SEARCH})[ ,:]+(?:(?:мне|нам|пожалуйста)[ ,]+)+",
                     r"\1 ", raw, flags=re.I)
        last = self._last if monotonic() < self._until else ""
        phrase = re.sub(r"[,— ]+", " ", raw.lower().replace("ё", "е"))
        phrase = re.sub(rf"\b{_SPOTIFY}\b", "spotify", phrase)
        result = _control(phrase) or _request(raw, last, "?" in text)
        if result == ("history_back", None):
            # Как в useSpotifyVoice, «ещё раньше» относится к предыдущему вопросу о треке.
            if last in ("previous_info", "history_back", "previous"):
                result = ("history_back", "earlier")
            elif not re.search(r"другая была|одну назад|предыдущую|включи ту", phrase):
                result = None
        self._last = result[0] if result else ""
        self._until = monotonic() + 60
        if result in (("play_music", ""), ("music_help", None)):
            self.expect_title()
        return result
