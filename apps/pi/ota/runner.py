"""Пробный запуск клиента. Сигнал готовности приходит после первого кадра микрофона."""

import ctypes
import os
import select
import signal
import subprocess
import sys
import time
from contextlib import contextmanager, suppress
from pathlib import Path


@contextmanager
def _adopt_orphans():
    # На Linux забираем осиротевший arecord, даже если сам клиент уже завершился.
    # Вне пробного запуска не меняем поведение родительского процесса.
    if sys.platform != "linux":
        yield
        return
    prctl = ctypes.CDLL(None, use_errno=True).prctl
    set_reaper, get_reaper = 36, 37  # PR_SET_CHILD_SUBREAPER, PR_GET_CHILD_SUBREAPER
    old = ctypes.c_int()
    if prctl(get_reaper, ctypes.byref(old), 0, 0, 0) or prctl(set_reaper, 1, 0, 0, 0):
        raise OSError(ctypes.get_errno(), "prctl")
    try:
        yield
    finally:
        prctl(set_reaper, old.value, 0, 0, 0)


def _healthy(child, fd, timeout, grace):
    deadline = time.monotonic() + timeout
    while child.poll() is None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        # Потомок мог унаследовать канал. Проверяем и сам процесс.
        if select.select([fd], [], [], min(remaining, 0.25))[0]:
            if os.read(fd, 1) != b"1":
                return False
            try:
                child.wait(timeout=grace)
            except subprocess.TimeoutExpired:
                return child.poll() is None
            return False
    return False


def _discard(child):
    # Освобождаем устройства перед запуском предыдущей версии. У каждой
    # пробы своя группа, которую не покидают arecord и aplay.
    with suppress(ProcessLookupError):
        os.killpg(child.pid, signal.SIGKILL)
    child.wait()
    with suppress(ChildProcessError):
        while True:
            os.waitpid(-child.pid, 0)


def run_checked(python: Path, entry: Path, home: Path, *, timeout=90, grace=10) -> subprocess.Popen | None:
    """Вернуть живой процесс после проверки либо освободить его группу и вернуть None."""
    try:
        with _adopt_orphans():
            read_fd, write_fd = os.pipe()
            with os.fdopen(read_fd, "rb"):
                with os.fdopen(write_fd, "wb"):
                    child = subprocess.Popen(
                        [python, "-u", "-B", entry], cwd=home,
                        env={**os.environ, "YUKAI_HOME": str(home), "YUKAI_READY_FD": str(write_fd)},
                        start_new_session=True, pass_fds=(write_fd,),
                    )
                try:
                    if _healthy(child, read_fd, timeout, grace):
                        return child
                except (OSError, ValueError) as exc:
                    print(f"[ota] Ошибка проверки: {exc}", file=sys.stderr)
                _discard(child)
    except OSError as exc:
        print(f"[ota] Ошибка запуска: {exc}", file=sys.stderr)
    return None
