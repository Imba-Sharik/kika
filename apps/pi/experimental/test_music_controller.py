import unittest
from datetime import datetime, timedelta
from urllib.parse import parse_qs
from unittest.mock import Mock, call, patch

from music_controller import MusicController


ROBOT = dict(name="Yukai", id="pi", is_active=True, volume_percent=95)
PHONE = dict(name="Pixel 8", id="phone", type="Smartphone", is_active=True)
DEVICES = {"devices": [ROBOT]}
ARTIST = {"name": "Группа", "id": "a" * 22}
TRACKS = [dict(name=f"Песня {i}", artists=[ARTIST], duration_ms=90000,
               uri="spotify:track:" + str(i) * 22) for i in range(6)]
SEARCH = {"tracks": {"items": TRACKS}}
PLAY = "me/player/play?device_id=pi"


def player(track=0, pos=1500, device=ROBOT, **fields):
    return dict(item=TRACKS[track], device=device, progress_ms=pos, is_playing=True, **fields)


def api_error(code):
    error = RuntimeError("Закрытые данные")
    error.code = code
    return error


class MusicTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch("music_controller.time.sleep"))
        self.api = Mock()
        self.music = MusicController(self.api)
        self.music.device_name = "Yukai"

    def run_command(self, name, value=None, *, responses, status="ok"):
        self.api.reset_mock()
        self.api.side_effect = responses
        result = self.music.execute(name, value)
        self.assertEqual(result["status"], status, result)
        self.assertEqual(result["ok"], status == "ok")
        return result

    def test_explicit_play_targets_robot_even_when_phone_is_active(self):
        devices = {"devices": [dict(ROBOT, is_active=False), PHONE]}
        result = self.run_command("play_music", "А & Б", responses=[
            SEARCH, devices, None, None, player(pos=0), player()])
        self.assertIn("Песня 0 — Группа", result["message"])
        self.assertIn("q=%D0%90+%26+%D0%91", self.api.call_args_list[0].args[1])
        self.assertEqual(self.api.call_args_list[2], call("PUT", PLAY, {"uris": [TRACKS[0]["uri"]]}))
        self.assertEqual(self.api.call_args_list[3:], [call("GET", "me/player")] * 3)

    def test_reconnect_for_named_play_only(self):
        self.music.local = Mock()
        self.music.local.activate.return_value = True
        missing = {"devices": [PHONE]}
        self.run_command("play", responses=[missing], status="no_device")
        self.run_command("now_playing", responses=[missing], status="no_device")
        self.music.local.activate.assert_not_called()
        self.run_command("play_music", "Песня 0", responses=[
            SEARCH, missing, missing, DEVICES, None, player(pos=0), player()])
        self.music.local.activate.assert_called_once_with()
        writes = [c.args[1] for c in self.api.call_args_list if c.args[0] != "GET"]
        self.assertEqual(writes, [PLAY])

    def test_activation_does_not_guess_device(self):
        self.music.local = Mock()
        self.music.local.activate.return_value = True
        missing = {"devices": [PHONE]}
        self.run_command("play_music", "Песня", responses=[SEARCH, missing, missing, missing],
                         status="no_device")
        self.assertTrue(all(c.args[0] == "GET" for c in self.api.call_args_list))

    def test_pause_locally_with_api_fallback(self):
        self.music.local = Mock()
        self.music.local.pause.return_value = True
        self.run_command("pause", responses=[])
        self.api.assert_not_called()
        self.music.local.pause.return_value = False
        self.run_command("pause", responses=[DEVICES, None])
        self.api.assert_called_with("PUT", "me/player/pause?device_id=pi")

    def test_pause_rechecks_the_same_speaker_before_retry(self):
        self.run_command("pause", responses=[DEVICES, api_error(404), player(), None])
        self.assertEqual(self.api.call_args_list[1], self.api.call_args_list[3])
        paused = dict(player(), is_playing=False)
        self.run_command("pause", responses=[DEVICES, TimeoutError(), paused])
        self.assertEqual(self.api.call_count, 3)
        self.run_command("pause", responses=[DEVICES, api_error(503), player(device=PHONE)],
                         status="no_device")
        self.assertEqual(self.api.call_count, 3)
        self.run_command("pause", responses=[DEVICES, api_error(429)], status="error")
        self.assertEqual(self.api.call_count, 2)

    def test_no_confirmation_for_wrong_track_device_context_mute_or_stall(self):
        for status, first, second in [
            ("muted", player(), player(pos=2000, device=dict(ROBOT, volume_percent=0))),
            ("stalled", player(), player(pos=2000, device=PHONE)),
            ("stalled", player(1), player(1, pos=2000)),
            ("stalled", player(), player()),
            ("stalled", player(), dict(player(pos=2000), is_playing=False)),
            ("stalled", player(pos=3000), player(pos=2000)),
        ]:
            with self.subTest(first=first, second=second):
                self.run_command("play_music", "Песня 0", status=status,
                                 responses=[SEARCH, DEVICES, None, first, second, second])
                self.assertFalse(self.music.heard)

    def test_linked_track_confirmation(self):
        linked = dict(TRACKS[1], linked_from={"uri": TRACKS[0]["uri"]})
        self.run_command("play_music", "Песня 0", responses=[
            SEARCH, DEVICES, None, dict(player(pos=0), item=linked), dict(player(), item=linked)])

    def test_artist_top_tracks_and_fallback(self):
        artist = {"artists": {"items": [ARTIST]}}
        top = {"tracks": TRACKS[:3]}
        self.run_command("play_music", "artist:Группа", responses=[
            artist, top, DEVICES, None, player(pos=0), player()])
        self.assertEqual(self.api.call_args_list[1], call("GET", f"artists/{ARTIST['id']}/top-tracks"))
        self.assertEqual(self.api.call_args_list[3].args[2], {"uris": [t["uri"] for t in TRACKS[:3]]})
        mixed = {"tracks": {"items": [dict(TRACKS[0], artists=[]), TRACKS[1]]}}
        self.run_command("play_music", "Группа", responses=[
            artist, api_error(403), mixed, DEVICES, None, player(1, 0), player(1)])
        self.assertEqual(self.api.call_args_list[4].args[2], {"uris": [TRACKS[1]["uri"]]})
        self.run_command("play_music", "artist:Группа", responses=[
            {"artists": {"items": [ARTIST, ARTIST]}}], status="ambiguous")
        self.assertEqual(self.api.call_count, 1)

    def test_search_and_choice_are_local_and_limited(self):
        result = self.run_command("search", "Группа", responses=[SEARCH])
        self.assertEqual(result["count"], 5)
        self.assertIn("5. Песня 4", result["message"])
        self.assertNotIn("Песня 5", result["message"])
        self.run_command("play_result", 2, responses=[DEVICES, None, player(1, 0), player(1)])
        self.assertEqual(self.api.call_args_list[1], call("PUT", PLAY, {"uris": [TRACKS[1]["uri"]]}))
        for value in (0, True, 6, "1"):
            self.run_command("play_result", value, responses=[], status="invalid")
            self.api.assert_not_called()
        bad = {"tracks": {"items": [None, dict(TRACKS[1], uri="spotify:track:bad"),
                                     dict(TRACKS[0], is_playable=False)]}}
        self.run_command("search", "другое", responses=[bad], status="no_match")
        self.run_command("play_result", 1, responses=[], status="no_match")

    def test_no_actions_on_another_or_ambiguous_device(self):
        for devices, status in [
            ([PHONE], "no_device"), ([ROBOT, ROBOT], "ambiguous"),
            ([dict(ROBOT, is_restricted=True)], "no_device"),
            ([dict(ROBOT, is_active=False), PHONE], "no_device"),
        ]:
            for command in ("pause", "next", "play", "like_track", "adjust_volume", "get_queue"):
                self.run_command(command, responses=[dict(devices=devices)], status=status)
                self.api.assert_called_once_with("GET", "me/player/devices")
        self.run_command("set_volume", 20, responses=[DEVICES, player(device=PHONE)], status="no_device")

    def test_transfer_requires_unique_name_or_explicit_type(self):
        computer = dict(name="Рабочий", type="Computer", id="pc")
        for query, devices, status in [("телефон", [ROBOT], "no_device"),
                                      ("пк", [computer, computer], "ambiguous"),
                                      ("телефон", [PHONE, dict(PHONE, name="iPhone")], "ambiguous"),
                                      ("Pixel 8", [PHONE, PHONE], "ambiguous")]:
            self.run_command("transfer_playback", query, responses=[dict(devices=devices)], status=status)
            self.assertEqual(self.api.call_count, 1)
        for query, target in [("pixel 8", "phone"), ("телефон", "phone"), ("компьютер", "pc"),
                              ("Юкай", "pi"), ("Yukai", "pi")]:
            self.run_command("transfer_playback", query, responses=[dict(devices=[ROBOT, PHONE, computer]), None])
            self.assertEqual(self.api.call_args, call("PUT", "me/player", {"device_ids": [target]}))

    def test_resume_when_all_devices_idle(self):
        devices = dict(devices=[dict(ROBOT, is_active=False), dict(PHONE, is_active=False)])
        self.run_command("play", responses=[devices, None, player(pos=0), player()])
        self.assertEqual(self.api.call_args_list[1], call("PUT", PLAY, None))
        self.run_command("pause", status="no_device", responses=[devices])
        self.api.assert_called_once_with("GET", "me/player/devices")

    def test_controls(self):
        self.run_command("play", responses=[DEVICES, None, player(pos=0), player()])
        self.assertEqual(self.api.call_args_list[1], call("PUT", PLAY, None))
        for name, value, method, suffix in [
            ("next", None, "POST", ""), ("previous", None, "POST", ""), ("pause", None, "PUT", ""),
            ("repeat", "track", "PUT", "&state=track"), ("shuffle", False, "PUT", "&state=false"),
        ]:
            self.run_command(name, value, responses=[DEVICES, None])
            self.assertEqual(self.api.call_args, call(method, f"me/player/{name}?device_id=pi{suffix}"))
        for name, value, path in [
            ("set_volume", 30, "volume?device_id=pi&volume_percent=30"),
            ("adjust_volume", 10, "volume?device_id=pi&volume_percent=100"),
            ("adjust_volume", -100, "volume?device_id=pi&volume_percent=0"),
            ("seek", -60, "seek?device_id=pi&position_ms=0"),
            ("seek", 120, "seek?device_id=pi&position_ms=89999"),
        ]:
            self.run_command(name, value, responses=[DEVICES, player(), None])
            self.assertEqual(self.api.call_args, call("PUT", "me/player/" + path))

    def test_invalid_arguments_never_write(self):
        for name, value in [("set_volume", -1), ("adjust_volume", 101), ("seek", True),
                            ("shuffle", 1), ("repeat", "all"), ("transfer_playback", None),
                            ("create_playlist", "x"*101), ("play_music", ""), ("unknown", None)]:
            self.run_command(name, value, status="invalid", responses=[DEVICES, player()])
            self.assertTrue(all(c.args[0] == "GET" for c in self.api.call_args_list))

    def test_library_queue_and_privacy(self):
        private = player(device=dict(ROBOT, is_private_session=True))
        self.music.remember(player(device=PHONE))
        result = self.run_command("now_playing", responses=[DEVICES, private])
        self.assertNotIn("Песня", result["message"])
        self.assertFalse(self.music.heard)
        self.run_command("like_track", responses=[DEVICES, player(), None])
        self.assertEqual(self.api.call_args, call("PUT", "me/library?uris=spotify%3Atrack%3A" + "0"*22))
        self.run_command("add_queue", "песня", responses=[SEARCH, DEVICES, None])
        path, query = self.api.call_args.args[1].split("?")
        self.assertEqual(path, "me/player/queue")
        self.assertEqual(parse_qs(query), {"device_id": ["pi"], "uri": [TRACKS[0]["uri"]]})
        result = self.run_command("get_queue", responses=[DEVICES, dict(queue=TRACKS)])
        self.assertIn("Песня 2", result["message"])

    def test_playlist_pages_and_context(self):
        self.run_command("create_playlist", "Мой микс", responses=[{}])
        self.api.assert_called_once_with("POST", "me/playlists", {"name": "Мой микс", "public": False})
        playlist = {"name": "Мой микс", "uri": "spotify:playlist:" + "p"*22}
        pages = [dict(items=[playlist], next="screen"), dict(items=[playlist])]
        self.run_command("play_playlist", "мой-микс", responses=pages, status="ambiguous")
        self.assertEqual(self.api.call_count, 2)
        self.run_command("play_playlist", "мой микс", responses=[
            pages[0], dict(items=[]), DEVICES, None, player(context=playlist, pos=0), player(context=playlist)])
        self.assertEqual(self.api.call_args_list[3], call("PUT", PLAY, {"context_uri": playlist["uri"]}))
        self.run_command("play_playlist", "мой микс", status="stalled", responses=[
            pages[1], DEVICES, None, player(pos=0), player(pos=1000), player(pos=2000)])

    def test_history_navigation_and_reset(self):
        for i in (0, 1, 2, 2):
            self.music.remember(player(i))
        result = self.run_command("previous_info", responses=[DEVICES, player(2)])
        self.assertIn("Песня 1", result["message"])
        self.run_command("history_back", "earlier", responses=[
            DEVICES, player(2), DEVICES, None, player(pos=0), player()])
        self.assertIn(call("PUT", PLAY, {"uris": [TRACKS[0]["uri"]]}), self.api.call_args_list)
        history = dict(items=[{"track": t} for t in TRACKS[:4]])
        self.run_command("history_back", responses=[
            DEVICES, player(), history, DEVICES, None, player(3, 0), player(3)])
        recent = self.run_command("play_history", "recent", responses=[history])
        self.assertEqual(recent["count"], 4)
        self.music.reset()
        self.assertFalse(self.music.heard)
        self.assertIsNone(self.music.navigation)
        self.run_command("previous_info", responses=[DEVICES, player(), {}], status="no_match")

    def test_local_yesterday(self):
        now = datetime.now().astimezone()
        history = dict(items=[dict(track=TRACKS[i], played_at=(now-timedelta(days=i)).isoformat())
                              for i in range(3)])
        result = self.run_command("play_history", "yesterday", responses=[history])
        self.assertIn("&before=", self.api.call_args.args[1])
        self.assertEqual(result["message"], "1. Песня 1 — Группа")

    def test_errors_are_not_echoed(self):
        for code in (401, 403, 429, 500):
            result = self.run_command("pause", responses=[api_error(code)], status="error")
            self.assertNotIn("Закрытые данные", str(result))
