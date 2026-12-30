"""Загрузчик Yukai. systemd запускает его от igor один раз при старте сервиса."""

import json
import os
import subprocess
import sys
import tempfile
from contextlib import suppress
from dataclasses import asdict, dataclass
from pathlib import Path

HOME = Path("/home/igor/yukai")
STORE = Path("/var/lib/yukaiota")
RUNTIME = Path("/run/yukai-ota")
KEY = Path("/etc/yukai-ota/signing.pub")
CHANNEL = "https://raw.githubusercontent.com/Imba-Sharik/kika/pi-updates/stable.json"
SCRIPT = Path(__file__).resolve()
STATE_FILES = ("state.json", "state.backup.json")


def log(message):
    print("[ota]", message, file=sys.stderr, flush=True)


def factory():
    log("Запускаю базовую версию")
    python = str(HOME / "bin/python")
    os.execv(python, [python, "-B", "-u", str(HOME / "yukai_pi.py")])


# В изолированном режиме Python не добавляет даже каталог самого загрузчика.
sys.path.insert(0, str(SCRIPT.parent))
try:
    from release import MAX_BYTES, fetch_release, verified_release, version_number
    from runner import run_checked
except ImportError:
    if __name__ == "__main__" and len(sys.argv) == 1:
        factory()
    raise


def download():
    # Ограничиваем и ожидание DNS. Процесс загрузки не получает настройки робота.
    return subprocess.run(
        [sys.executable, "-I", "-B", SCRIPT, "--fetch"],
        env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=12, check=True,
    ).stdout


def atomic_write(target, data):
    # В том же разделе. Сначала сохраняем пакет, затем указатель на него.
    fd, temp = tempfile.mkstemp(dir=target.parent, prefix=".ota-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, target)
        if os.name == "posix":
            directory = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        Path(temp).unlink(missing_ok=True)


@dataclass(frozen=True)
class State:
    highest: str = "0.0.0"
    active: str | None = None
    previous: str | None = None

    @classmethod
    def _read(cls, path):
        with path.open("rb") as f:
            data = f.read(1025)
        if len(data) > 1024:
            raise ValueError("Слишком большой файл состояния")
        obj = json.loads(data)
        if not isinstance(obj, dict) or obj.keys() != {"highest", "active", "previous"}:
            raise ValueError("Повреждено состояние")
        state = cls(**obj)
        high = version_number(state.highest)
        active = version_number(state.active) if state.active is not None else (0, 0, 0)
        if high < active or (state.previous is not None and version_number(state.previous) >= active):
            raise ValueError("Неверный порядок версий")
        return state

    @classmethod
    def load(cls, store):
        copies = []
        for name in STATE_FILES:
            try:
                copies.append(cls._read(store / name))
            except (OSError, ValueError, RecursionError):
                continue
        if not copies:
            # По наличию пакета нельзя узнать, прошёл ли он пробный запуск.
            if any(path.suffix == ".json" for path in store.iterdir()):
                raise ValueError("Состояние OTA утеряно, кэш сохранён")
            return cls()
        # При одинаковом highest решение об откате из основной записи новее.
        state = max(copies, key=lambda item: version_number(item.highest))
        if copies != [state, state]:
            log("Восстанавливаю копии состояния OTA")
            state.save(store)
        else:
            prune(store, state)
        return state

    def commit(self, store):
        data = json.dumps(asdict(self)).encode()
        for name in STATE_FILES:
            atomic_write(store / name, data)

    def save(self, store):
        # Ошибка записи после успешного старта не должна запустить второй клиент.
        try:
            self.commit(store)
        except OSError:
            log("Не удалось сохранить выбранную версию")
            return
        prune(store, self)


def prune(store, state):
    # Удаляем лишь старые пакеты и оборванные записи этого загрузчика.
    with suppress(OSError):
        for path in store.iterdir():
            if path.name.startswith(".ota-"):
                path.unlink()
            elif path.suffix == ".json" and path.stem not in (state.active, state.previous):
                with suppress(ValueError):
                    version_number(path.stem)
                    path.unlink()


def unpack(release, home, runtime):
    # Не меняем venv, ключи и модели устройства. Новые системные зависимости
    # требуют отдельного обслуживания и не должны ломать возможность отката.
    requirements = "requirements-voice.txt"
    if release.files[requirements].splitlines() != (home / requirements).read_bytes().splitlines():
        raise ValueError("Изменились зависимости клиента")
    directory = runtime / release.version
    directory.mkdir(mode=0o700)
    for name, data in release.files.items():
        (directory / name).write_bytes(data)
    return directory / "yukai_pi.py"


def select_and_start(home, store, runtime, key):
    state = State.load(store)
    python = home / "bin/python"
    try:
        data = download()
        candidate = verified_release(data, key)
        if candidate.number > version_number(state.highest):
            entry = unpack(candidate, home, runtime)
            # При обрыве первой пробы обе записи уже указывают на базовый клиент.
            if state == State():
                state.commit(store)
            atomic_write(store / f"{candidate.version}.json", data)
            log(f"Проверяю запуск {candidate.version}")
            child = run_checked(python, entry, home)
            if child is not None:
                State(candidate.version, candidate.version, state.active).save(store)
                log(f"Запущена {candidate.version}")
                return child
            # При штатном выключении посреди проверки процесс завершается
            # раньше этой точки. Повторим пробу при следующем включении.
            log(f"Версия {candidate.version} не запустилась, откат")
            state = State(candidate.version, state.active, state.previous)
            state.save(store)
    except subprocess.TimeoutExpired:
        log("Канал обновлений не ответил за 12 секунд")
    except subprocess.SubprocessError:
        log("Канал обновлений недоступен")
    except (OSError, ValueError) as exc:
        log(f"Обновление пропущено. {exc}")

    for version in (state.active, state.previous):
        if version is None:
            continue
        try:
            with (store / f"{version}.json").open("rb") as f:
                release = verified_release(f.read(MAX_BYTES + 1), key)
            if release.version != version:
                raise ValueError("Имя пакета не соответствует подписи")
            entry = unpack(release, home, runtime)
        except (OSError, ValueError):
            log(f"Не удалось загрузить сохранённую версию {version}")
            continue
        child = run_checked(python, entry, home)
        if child is not None:
            if version != state.active:
                State(state.highest, version).save(store)
                log(f"Откат на {version}")
            log(f"Запущена {version}")
            return child
        log(f"Не удалось запустить {version}")
    return None


def main():
    if sys.argv[1:] == ["--fetch"]:
        sys.stdout.buffer.write(fetch_release(CHANNEL))
        return 0
    try:
        if os.getenv("YUKAI_OTA_MOUNT") == "1" and not STORE.is_mount():
            raise OSError("Хранилище не подключено")
        fs = subprocess.check_output(
            ["/usr/bin/findmnt", "-n", "-o", "FSTYPE", "-T", STORE], timeout=3,
        ).strip()
        if not fs or fs in (b"overlay", b"tmpfs", b"ramfs"):
            raise OSError("Нет постоянного хранилища")
        with tempfile.TemporaryDirectory(dir=RUNTIME, ignore_cleanup_errors=True) as work:
            child = select_and_start(HOME, STORE, Path(work), KEY.read_bytes())
            if child is not None:
                return 0 if child.wait() == 0 else 1
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        log(f"Загрузчик недоступен. {exc}")
    factory()


if __name__ == "__main__":
    sys.exit(main())
