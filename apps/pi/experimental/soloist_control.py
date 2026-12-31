"""Локальные операции на самой колонке. Доступны только при включённом --ws."""
import json
import subprocess
import time
from pathlib import Path


class SoloistControl:
    def __init__(self, root=None):
        self.root = root or Path.home() / ".local/opt/yukai-spotify"

    def _call(self, action):
        if action not in ("now", "pause", "activate"):
            return None
        try:
            # Никаких адресов, аргументов команд или окружения из расшифровки Fish.
            profile = self.root / "profile"
            if (profile / "ws.addr").read_text().strip() != "127.0.0.1":
                return None
            port = int((profile / "ws.port").read_text().strip())
            if not 1024 <= port <= 65535:
                return None
            args = [str(self.root / "soloist"), "ctl", action, "--ws", f"127.0.0.1:{port}"]
            if action == "now":
                args.append("--json")
            result = subprocess.run(args, timeout=2, check=True, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    env={"PATH": "/usr/bin:/bin", "HOME": str(Path.home()),
                                         "LANG": "C.UTF-8"})
            if action != "now":
                return True
            state = json.loads(result.stdout)
            if isinstance(state, dict) and state.get("type") == "playback_state":
                return state
        except (OSError, ValueError, subprocess.SubprocessError):
            return None

    def activate(self):
        # Не запускаем трек самостоятельно. После выбора колонки повторно
        # запрашиваем её идентификатор у Web API.
        state = self._call("now")
        return bool(state and (state.get("is_active") is True or
                               (state.get("is_active") is False and self._call("activate"))))

    def pause(self):
        state = self._call("now")
        if not state or state.get("is_active") is not True:
            return False
        if state.get("status") == "paused":
            return True
        if state.get("status") not in ("playing", "buffering") or not self._call("pause"):
            return False
        for delay in (0.12, 0.32):
            time.sleep(delay)
            state = self._call("now")
            if not state or state.get("is_active") is not True:
                return False
            if state.get("status") == "paused":
                return True
        return False
