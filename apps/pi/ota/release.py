"""Проверка подписанных пакетов клиента Yukai для Raspberry Pi."""

import base64
import http.client
import json
import re
from dataclasses import dataclass

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_pem_public_key


MAX_BYTES = 2 * 1024 * 1024
MAX_FILE_BYTES = 512 * 1024
FILES = frozenset({
    "yukai_pi.py", "fish_voice.py", "requirements-voice.txt",
})
_PART = r"(?:0|[1-9][0-9]{0,5})"
_VERSION = re.compile(rf"{_PART}\.{_PART}\.{_PART}")
_HOST = "raw.githubusercontent.com"


def version_number(version: str) -> tuple[int, int, int]:
    if not isinstance(version, str) or not _VERSION.fullmatch(version):
        raise ValueError("Некорректная версия клиента")
    major, minor, patch = version.split(".")
    return int(major), int(minor), int(patch)


@dataclass(frozen=True)
class Release:
    version: str
    files: dict[str, bytes]

    @property
    def number(self) -> tuple[int, int, int]:
        return version_number(self.version)


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Повторяющееся поле")
    return result


def _object(raw: bytes, keys: set[str]) -> dict:
    data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    if not isinstance(data, dict) or data.keys() != keys:
        raise ValueError("Неверный состав пакета")
    return data


def _decode(value: str) -> bytes:
    if not isinstance(value, str) or not value:
        raise ValueError("Пустое поле")
    decoded = base64.b64decode(value, validate=True)
    if base64.b64encode(decoded).decode("ascii") != value:
        raise ValueError("Некорректное кодирование")
    return decoded


def verified_release(data: bytes, public_key_pem: bytes) -> Release:
    if not isinstance(data, bytes) or not 0 < len(data) <= MAX_BYTES:
        raise ValueError("Недопустимый размер обновления")
    try:
        envelope = _object(data, {"payload", "signature"})
        key = load_pem_public_key(public_key_pem)
        if not isinstance(key, Ed25519PublicKey):
            raise ValueError("Требуется ключ Ed25519")
        payload = _decode(envelope["payload"])
        key.verify(_decode(envelope["signature"]), payload)

        # Разбираем содержимое только после проверки подписи установленным ключом.
        manifest = _object(payload, {"schema", "version", "files"})
        if type(manifest["schema"]) is not int or manifest["schema"] != 1:
            raise ValueError("Неизвестная версия схемы")
        if version_number(manifest["version"]) == (0, 0, 0):
            raise ValueError("Версия зарезервирована для базового клиента")
        files = manifest["files"]
        if not isinstance(files, dict) or files.keys() != FILES:
            raise ValueError("Недопустимый набор файлов")

        # Пакет содержит только содержимое файлов, без ссылок, путей и прав доступа.
        result = {}
        for name, value in files.items():
            source = _decode(value)
            if len(source) > MAX_FILE_BYTES:
                raise ValueError("Слишком большой файл")
            if name.endswith(".py"):
                compile(source.decode("utf-8"), name, "exec", dont_inherit=True)
            result[name] = source
        return Release(manifest["version"], result)
    except InvalidSignature:
        raise ValueError("Недействительная подпись обновления") from None
    except (ValueError, TypeError, UnsupportedAlgorithm, SyntaxError, RecursionError, OverflowError):
        # В журнал не должны попадать фрагменты кода или содержимое ключа.
        raise ValueError("Повреждённый или несовместимый пакет обновления") from None


def fetch_release(url: str) -> bytes:
    # Прямой TLS-запрос без заголовков авторизации, системного прокси и редиректов.
    if not isinstance(url, str):
        raise ValueError("Недопустимый адрес обновления")
    match = re.fullmatch(r"https://" + re.escape(_HOST) + r"(/[A-Za-z0-9_./-]+)", url)
    if not match or ".." in match[1].split("/") or "//" in match[1]:
        raise ValueError("Недопустимый адрес обновления")
    conn = http.client.HTTPSConnection(_HOST, timeout=6)
    try:
        conn.request("GET", match[1])
        with conn.getresponse() as response:
            if response.status != 200:
                raise ValueError(f"Сервер обновлений вернул HTTP {response.status}")
            if response.length is not None and not 0 < response.length <= MAX_BYTES:
                raise ValueError("Недопустимый размер обновления")
            expected = response.length
            data = response.read(MAX_BYTES + 1)
            if not 0 < len(data) <= MAX_BYTES or (expected is not None and len(data) != expected):
                raise ValueError("Некорректная длина пакета")
            return data
    except (OSError, http.client.HTTPException):
        raise ValueError("Не удалось загрузить обновление") from None
    finally:
        conn.close()
