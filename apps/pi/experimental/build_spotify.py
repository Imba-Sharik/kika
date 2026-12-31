"""Сборка OTA с поддержкой подключённых колонок. Не читает профиль или ключи."""
import ast
from pathlib import Path


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = HERE / "dist/spotify"


def source(path):
    return path.read_text(encoding="utf-8")


def bundle():
    # Пакет OTA разрешает ровно два исходника и неизменяемый список зависимостей.
    # Встраиваем модули в тот же namespace при сборке, без eval и загрузки плагинов.
    combined = [source(ROOT / "fish_voice.py")]
    modules = ("music_auth", "soloist_control", "music_controller", "music_intents", "music_voice")
    names = set(modules)
    for module in modules:
        path = HERE / (module + ".py")
        code = source(path)
        lines = code.splitlines(keepends=True)
        for node in ast.parse(code).body:
            if isinstance(node, ast.ImportFrom) and node.module in names | {"fish_voice", "__future__"}:
                lines[node.lineno-1:node.end_lineno] = ["\n"] * (node.end_lineno - node.lineno + 1)
            if isinstance(node, ast.If) and ast.unparse(node.test) == "__name__ == '__main__'":
                lines[node.lineno-1:] = []
                break
        combined.append("".join(lines))
    code = "\n\n".join(combined)
    compile(code, "fish_voice.py", "exec")
    main = source(ROOT / "yukai_pi.py")
    entry = "from fish_voice import run"
    if main.count(entry) != 1:
        raise ValueError("Изменилась точка входа Fish")
    main = main.replace(entry, "from fish_voice import run_with_music as run")
    compile(main, "yukai_pi.py", "exec")
    return {"fish_voice.py": code, "yukai_pi.py": main,
            "requirements-voice.txt": source(ROOT / "requirements-voice.txt")}


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for name, text in bundle().items():
        (OUT / name).write_text(text, encoding="utf-8", newline="\n")
