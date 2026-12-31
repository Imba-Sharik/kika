"""OAuth PKCE. Постоянное хранилище находится на личной Pi, вне пакета OTA."""
import json
import os
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


PROFILE = Path("/var/lib/yukaiota/private/spotify/session")
REDIRECT = "http://127.0.0.1:43821/callback"
SCOPES = ("user-read-playback-state user-modify-playback-state user-read-recently-played "
          "user-library-modify playlist-read-private playlist-read-collaborative playlist-modify-private")


class SpotifyError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(str(code))


class _Direct(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class SpotifyAPI:
    def __init__(self, path=PROFILE):
        self.path = path
        self.access = None
        self.expires = self.retry_at = 0
        self._lock = threading.RLock()
        self.client = urllib.request.build_opener(_Direct)
        self.deadline = None

    def _request(self, request):
        timeout = min(7, self.deadline - time.monotonic()) if self.deadline else 7
        if timeout <= 0:
            raise TimeoutError()
        try:
            with self.client.open(request, timeout=timeout) as response:
                raw = response.read(3 * 1024 * 1024)
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as exc:
            if exc.code == 429:
                pause = exc.headers.get("Retry-After", "30")
                self.retry_at = time.monotonic() + (max(1, int(pause)) if pause.isdigit() else 30)
            exc.close()
            raise SpotifyError(exc.code) from None

    def _save(self, data):
        directory = self.path.parent
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
        if directory.is_symlink() or (os.name == "posix" and directory.stat().st_mode & 0o077):
            raise PermissionError("Нужен закрытый каталог Spotify")
        fd, name = tempfile.mkstemp(dir=directory)
        try:
            with os.fdopen(fd, "w") as stream:
                json.dump(data, stream)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, self.path)
            if os.name == "posix":
                parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(parent)
                finally:
                    os.close(parent)
        finally:
            Path(name).unlink(missing_ok=True)

    def authorize(self, client_id, **fields):
        data = urllib.parse.urlencode(dict(client_id=client_id, **fields)).encode()
        response = self._request(urllib.request.Request("https://accounts.spotify.com/api/token", data))
        refresh = response.get("refresh_token") or fields.get("refresh_token")
        if not refresh or not response.get("access_token"):
            raise SpotifyError(401)
        if refresh != fields.get("refresh_token"):
            self._save({"client_id": client_id, "refresh_token": refresh})
        self.access = response["access_token"]
        self.expires = time.monotonic() + int(response.get("expires_in", 3600)) - 45

    def _refresh(self):
        if (not self.path.is_file() or self.path.is_symlink()
                or (os.name == "posix" and self.path.stat().st_mode & 0o077)):
            raise SpotifyError(401)
        data = json.loads(self.path.read_bytes())
        try:
            self.authorize(data["client_id"], grant_type="refresh_token", refresh_token=data["refresh_token"])
        except SpotifyError as exc:
            if exc.code == 400:
                raise SpotifyError(401) from None
            raise

    def __call__(self, method, path, body=None):
        if method not in ("GET", "PUT", "POST") or not path.startswith(("me/", "search?", "artists/")):
            raise ValueError("Недопустимый запрос Spotify")
        payload = json.dumps(body).encode() if body is not None else None
        with self._lock:
            if time.monotonic() < self.retry_at:
                raise SpotifyError(429)
            for attempt in range(2):
                if not self.access or time.monotonic() >= self.expires:
                    self._refresh()
                request = urllib.request.Request("https://api.spotify.com/v1/" + path,
                    data=payload, method=method, headers={
                        "Authorization": "Bearer " + self.access, "Content-Type": "application/json"})
                try:
                    return self._request(request)
                except SpotifyError as exc:
                    if exc.code != 401 or attempt:
                        raise
                    self.access = None


def pair_browser(client_id):
    # Вход через SSH -L. Оба конца слушают только loopback.
    import base64
    import hashlib
    import http.server
    import secrets
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(32)
    auth = SpotifyAPI()
    result = []

    class Callback(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            url = urllib.parse.urlsplit(self.path)
            args = urllib.parse.parse_qs(url.query)
            if (self.headers.get("Host") != "127.0.0.1:43821" or url.path != "/callback"
                    or args.get("state") != [state] or result):
                self.send_error(400)
                return
            outcome = "cancelled"
            if len(args.get("code", [])) == 1 and "error" not in args:
                try:
                    auth.authorize(client_id, grant_type="authorization_code", code=args["code"][0],
                                   redirect_uri=REDIRECT, code_verifier=verifier)
                    outcome = "connected"
                except Exception as exc:
                    outcome = "failed-" + str(getattr(exc, "code", "storage-or-network"))
            result.append(outcome)
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(("Spotify подключён к Yukai на Raspberry Pi. Можно закрыть вкладку."
                              if outcome == "connected" else "Подключение не завершено.").encode())

    with http.server.HTTPServer(("127.0.0.1", 43821), Callback) as server:
        server.timeout = 2
        print("https://accounts.spotify.com/authorize?" + urllib.parse.urlencode({
            "response_type": "code", "client_id": client_id, "scope": SCOPES, "redirect_uri": REDIRECT,
            "state": state, "code_challenge_method": "S256", "code_challenge": challenge,
            "show_dialog": "true"}), flush=True)
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline and not result:
            server.handle_request()
    print(result[0] if result else "timeout", flush=True)
    return result == ["connected"]


if __name__ == "__main__":
    import sys
    if not Path("/var/lib/yukaiota").is_mount():
        sys.exit("Нет постоянного хранилища")
    sys.exit(0 if pair_browser(sys.argv[1]) else 1)
