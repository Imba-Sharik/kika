"""Подготовить подписанный пакет для следующего запуска остановленного yukai.service."""

import os
import subprocess
import sys
import tempfile
from pathlib import Path

# С тем же загрузчиком и ключом, которые использует systemd на устройстве.
if __name__ == "__main__":
    sys.path.insert(0, "/usr/local/lib/yukai-ota")
import launcher


def package(path, key):
    if not path.is_file():
        raise ValueError(f"Нет файла пакета {path}")
    with path.open("rb") as f:
        data = f.read(launcher.MAX_BYTES + 1)
    return data, launcher.verified_release(data, key)


def stage(path):
    store = launcher.STORE
    fs = subprocess.check_output(["/usr/bin/findmnt", "-nro", "FSTYPE", "-M", store], timeout=3)
    if fs.strip() != b"ext4":
        raise ValueError("Нужен отдельный раздел OTA ext4")
    service = subprocess.check_output(
        ["/usr/bin/systemctl", "show", "-p", "LoadState,ActiveState", "yukai.service"], timeout=5,
    )
    if set(service.splitlines()) != {b"LoadState=loaded", b"ActiveState=inactive"}:
        raise ValueError("Сначала остановите yukai.service")

    key = launcher.KEY.read_bytes()
    data, candidate = package(path, key)
    state = launcher.State.load(store)
    if candidate.number <= launcher.version_number(state.highest):
        raise ValueError(f"Нужна версия новее {state.highest}")
    if state.active is None:
        raise ValueError("Нет активной версии для отката")
    _, fallback = package(store / f"{state.active}.json", key)
    if fallback.version != state.active:
        raise ValueError("Подпись резервного пакета относится к другой версии")
    with tempfile.TemporaryDirectory() as work:
        for release in (fallback, candidate):
            launcher.unpack(release, launcher.HOME, Path(work))

    # Пробный запуск и откат выполнит сервис. Сначала сохраняем сам пакет.
    launcher.atomic_write(store / f"{candidate.version}.json", data)
    launcher.State(candidate.version, candidate.version, state.active).commit(store)
    launcher.log(f"Подготовлена {candidate.version}, версия для отката {state.active}")


def main():
    import fcntl
    import pwd

    if len(sys.argv) != 2:
        sys.exit("python3 -I -B install_local.py пакет.json")
    if os.geteuid() == 0 or pwd.getpwuid(os.geteuid()).pw_name != "igor":
        sys.exit("Запустите от имени igor")
    try:
        # Две одновременные установки не должны перезаписать выбор друг друга.
        fd = os.open(launcher.STORE, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            stage(Path(sys.argv[1]))
        finally:
            os.close(fd)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(f"Ошибка установки. {exc}")


if __name__ == "__main__":
    main()
