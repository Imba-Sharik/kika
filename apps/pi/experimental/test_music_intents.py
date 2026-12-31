import unittest
from unittest.mock import patch

from music_intents import MusicIntents


class MusicIntentTests(unittest.TestCase):
    def test_desktop_commands(self):
        # Сохраняем форматы аргументов из apps/desktop/music-tools.test.js.
        cases = [
            ("Юкай, что сейчас играет?", "now_playing", None),
            ("Какая эта музыка?", "now_playing", None),
            ("Как называется эта песня?", "now_playing", None),
            ("Какая сейчас играет песня?", "now_playing", None),
            ("Что за песня в видео?", "recognize_music", None),
            ("Распознай музыку", "recognize_music", None),
            ("Громкость 40%", "set_volume", 40),
            ("Громкость на сто?", "set_volume", 100),
            ("Включи громкость на сто.", "set_volume", 100),
            ("Юкай, выстави громкость на 30 процентов.", "set_volume", 30),
            ("Громкость на двадцать пять процентов", "set_volume", 25),
            ("Что играло до этого?", "previous_info", None),
            ("Не, до этого другая была.", "history_back", None),
            ("Потише", "adjust_volume", -10),
            ("Yuka, чуть-чуть потише.", "adjust_volume", -5),
            ("Юка, сделай музыку немного погромче, пожалуйста.", "adjust_volume", 5),
            ("Чуть тише на 15 процентов", "adjust_volume", -15),
            ("Сделай погромче на 20 процентов", "adjust_volume", 20),
            ("Перемотай на минуту", "seek", 60),
            ("Назад на десять секунд", "seek", -10),
            ("Отмотай на две минуты", "seek", -120),
            ("Поставь на повтор", "repeat", "track"),
            ("Повторяй плейлист", "repeat", "context"),
            ("Отключи повтор", "repeat", "off"),
            ("Перемешай", "shuffle", True),
            ("Отключи случайный порядок", "shuffle", False),
            ("Добавь в любимые", "like_track", None),
            ("Включи мой Chill", "play_playlist", "Chill"),
            ("Включи мой плей-лист «Два шага»", "play_playlist", "Два шага"),
            ("Следующей поставь Numb", "add_queue", "Numb"),
            ("Добавь AC/DC в очередь", "add_queue", "AC/DC"),
            ("Что дальше?", "get_queue", None),
            ("Какая следующая песня?", "get_queue", None),
            ("Что играло вчера?", "play_history", "yesterday"),
            ("Покажи историю прослушиваний", "play_history", "recent"),
            ("Переключи на телефон", "transfer_playback", "телефон"),
            ("Выключи через полчаса", "sleep_timer", 30),
            ("Выключи музыку через два часа", "sleep_timer", 120),
            ("Отмени таймер сна", "sleep_timer", 0),
            ("Создай плейлист для тренировок", "create_playlist", "для тренировок"),
            ("Ю кай, поставь на паузу.", "pause", None),
            ("Поставь, пожалуйста, на паузу.", "pause", None),
            ("Hey Yukai, stop music", "pause", None),
            ("Юкай, выключи музыку", "pause", None),
            ("Следующий трек!", "next", None),
            ("Не, предыдущая песня.", "previous", None),
            ("Включи предыдущую", "previous", None),
            ("Нет, включи предыдущую песню", "previous", None),
            ("Включи музыку", "play", None),
            ("Включи мне музыку", "play", None),
            ("Сними с паузы", "play", None),
        ]
        for text, name, value in cases:
            with self.subTest(text=text):
                self.assertEqual(MusicIntents().parse(text), (name, value))

    def test_named_commands(self):
        cases = [
            ("Юкай, включи Linkin Park Numb", "play_music", "Linkin Park Numb"),
            ("Можешь поставить песню X?", "play_music", "X"),
            ("Юкаи, по ставь Numb", "play_music", "Numb"),
            ("Ю-Кай, в ключи, пожалуйста, трек AC/DC!", "play_music", "AC/DC"),
            ("Поставь мне песню U2 One, пожалуйста", "play_music", "U2 One"),
            ("Включи исполнителя Eminem", "play_music", "artist:Eminem"),
            ("Найди XY", "search", "XY"),
            ("Найди Линкин Парк", "search", "Линкин Парк"),
            ("Найди группу Linkin Park", "search", "artist:Linkin Park"),
            ("Найди в Спатифай Кино", "search", "Кино"),
            ("Найди песню «Звезда по имени Солнце»", "search", "Звезда по имени Солнце"),
            ("Найди Queen в Споти Фай", "search", "Queen"),
            ("Please play Queen Don't Stop Me Now", "play_music", "Queen Don't Stop Me Now"),
            ("Включи What a Wonderful World", "play_music", "What a Wonderful World"),
        ]
        for text, name, title in cases:
            with self.subTest(text=text):
                self.assertEqual(MusicIntents().parse(text), (name, title))

    def test_music_help(self):
        for text in ("Ты умеешь включать музыку?", "Что ты умеешь в спотифай?",
                     "Ты умеешь включать спотифай?", "Ты умеешь в Spotify включать?",
                     "Можешь управлять Спотифаем?", "Какие у тебя есть музыкальные команды?",
                     "Ты умеешь искать треки в Spotify?", "Юкай, можешь искать музыку?",
                     "Юкай, как включить музыку?", "Какие команды в Spotify?"):
            with self.subTest(text=text):
                self.assertEqual(MusicIntents().parse(text), ("music_help", None))

    def test_select_result(self):
        parser = MusicIntents()
        for n, text in enumerate(("первую", "включи вторую", "трек номер 3",
                                  "давай четвёртую песню", "поставь пятый вариант"), 1):
            with self.subTest(text=text):
                self.assertIsNone(parser.parse(text))
                self.assertEqual(parser.parse("Найди Numb"), ("search", "Numb"))
                self.assertEqual(parser.parse(text), ("play_result", n))
                self.assertIsNone(parser.parse(text))
        for text in ("включи шестую", "включи седьмую", "включи 9", "0"):
            with self.subTest(text=text):
                parser.parse("Найди Numb")
                self.assertIsNone(parser.parse(text))

    def test_clarification(self):
        parser = MusicIntents()
        self.assertIsNone(parser.parse("Numb"))
        parser.parse("Ты умеешь включать музыку?")
        self.assertEqual(parser.parse("Toxic"), ("play_music", "Toxic"))
        parser.parse("Найди Xy")
        parser.expect_title()
        self.assertEqual(parser.parse("XYZ"), ("search", "XYZ"))
        self.assertEqual(parser.parse("Включи песню"), ("play_music", ""))
        self.assertEqual(parser.parse("Numb."), ("play_music", "Numb"))
        self.assertIsNone(parser.parse("Numb"))
        parser.expect_title()
        self.assertEqual(parser.parse("Пауза"), ("pause", None))
        self.assertEqual(parser.parse("Я имел в виду не [пауза] Aicon, а A-K-O-N."), ("play_music", "AKON"))
        self.assertEqual(parser.parse("Включи её"), ("play", None))

    def test_history_context(self):
        parser = MusicIntents()
        self.assertIsNone(parser.parse("Ещё раньше"))
        self.assertEqual(parser.parse("Что играло до этого?"), ("previous_info", None))
        self.assertEqual(parser.parse("Ещё раньше"), ("history_back", "earlier"))
        self.assertIsNone(parser.parse("Где мы остановились?"))
        self.assertIsNone(parser.parse("До этого"))

    def test_context_cancelled(self):
        parser = MusicIntents()
        for text in ("Нет, спасибо", "Отмена", "Какая погода?", "Расскажи анекдот", "Давай потом"):
            with self.subTest(text=text):
                parser.expect_title()
                self.assertIsNone(parser.parse(text))
                self.assertIsNone(parser.parse("Numb"))
        with patch("music_intents.monotonic", return_value=1):
            parser.expect_title()
        with patch("music_intents.monotonic", return_value=62):
            self.assertIsNone(parser.parse("Numb"))
            parser.parse("Найди XY")
        with patch("music_intents.monotonic", return_value=123):
            self.assertIsNone(parser.parse("Включи вторую"))

    def test_conversation(self):
        for text in ("", "Юкай!", "Как дела?", "В песне Юкай, стоп", "Что происходит в видео?",
                     "Не включай предыдущую песню", "Не добавляй в любимые", "Ты любишь Spotify?",
                     "Как включить свет?", "Включи свет", "Можешь поставить будильник на семь?",
                     "Включи микрофон", "Найди кафе рядом", "Найди рецепт пиццы", "Включи её",
                     "Включи меня в список", "Поставь диагноз", "Найди мне курс Bitcoin",
                     "Я имел в виду A-K-O-N.", "Расскажи про Linkin Park", "Подключи Spotify"):
            with self.subTest(text=text):
                self.assertIsNone(MusicIntents().parse(text))


if __name__ == "__main__":
    unittest.main()
