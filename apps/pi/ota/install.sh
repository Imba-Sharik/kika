#!/bin/bash
# Однократная установка из доверенной копии загрузчика с отключённым Overlay FS.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

die() { echo "Yukai OTA: $*" >&2; exit 1; }
exists() { [[ -e $1 || -L $1 ]]; }
writable() { [[ ,$(findmnt -nro OPTIONS -T "$1"), == *,rw,* ]]; }
root_only() {
    local mode
    mode=$(stat -c %a "$1")
    [[ $(stat -c %u "$1") == 0 && $(realpath -e "$1") == "$1" ]] &&
        (( (8#$mode & 022) == 0 )) || die "Небезопасные права или ссылка $1"
}
root_dir() {
    exists "$1" || install -d -m 0755 "$1"
    [[ -d $1 ]] || die "Нужен каталог $1"
    root_only "$1"
}

[[ $# == 1 && ( $1 == --data || $1 == --boot-cache ) ]] || die "Укажите --boot-cache или --data"
[[ $EUID == 0 ]] || die "Запустите через sudo bash"
[[ $(findmnt -nro FSTYPE -T /) != overlay ]] && writable / || die "Отключите Overlay FS и перезагрузите Pi"
[[ $(systemctl show -p User --value yukai.service) == igor ]] || die "Нужен yukai.service с User=igor"
uid=$(id -u igor)
base=/home/igor/yukai
[[ -f $base/bin/python && -x $base/bin/python && -f $base/yukai_pi.py && -f $base/requirements-voice.txt ]] ||
    die "Не установлен базовый клиент в $base"

lib=/usr/local/lib/yukai-ota
keys=/etc/yukai-ota
units=/etc/systemd/system
drop=$units/yukai.service.d
mount_unit=var-lib-yukaiota.mount
store=/var/lib/yukaiota
boot=/boot/firmware
image=$boot/yukai-ota.img
src=$(cd -- "$(dirname -- "$0")" && pwd -P)
tmp=$(mktemp -d /run/yukai-ota-install.XXXXXXXX)
part=
cleanup() {
    if [[ -n $part ]]; then rm -f -- "$part"; fi
    rm -f -- "$tmp"/*
    rmdir "$tmp"
}
trap cleanup EXIT
for file in launcher.py runner.py release.py signing.pub; do
    [[ -f $src/$file && ! -L $src/$file ]] || die "Нужен файл $src/$file"
    install -m 0644 "$src/$file" "$tmp/$file"
done
/usr/bin/python3 -I -B - "$tmp" <<'PY'
from pathlib import Path
import sys
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat, load_pem_public_key

if sys.version_info < (3, 11):
    sys.exit("Нужен системный Python 3.11 или новее")
root = Path(sys.argv[1])
for script in root.glob("*.py"):
    compile(script.read_bytes(), str(script), "exec")
data = (root / "signing.pub").read_bytes().replace(b"\r\n", b"\n").strip()
key = load_pem_public_key(data)
if not isinstance(key, Ed25519PublicKey) or data != key.public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).strip():
    sys.exit("Нужен публичный ключ Ed25519 в формате SPKI PEM")
PY

cat > "$tmp/$mount_unit" <<'MOUNT'
[Unit]
Description=Yukai OTA cache
RequiresMountsFor=/boot/firmware
ConditionPathIsMountPoint=/boot/firmware
ConditionPathIsReadWrite=/boot/firmware

[Mount]
What=/boot/firmware/yukai-ota.img
Where=/var/lib/yukaiota
Type=ext4
Options=loop,nosuid,nodev,noexec,noatime
TimeoutSec=20s
MOUNT
cat > "$tmp/50-ota.conf" <<'SERVICE'
[Unit]
Wants=var-lib-yukaiota.mount
After=var-lib-yukaiota.mount

[Service]
Environment=YUKAI_OTA_MOUNT=1
RuntimeDirectory=yukai-ota
RuntimeDirectoryMode=0700
UMask=0077
ExecStart=
ExecStart=/usr/bin/python3 -I -B /usr/local/lib/yukai-ota/launcher.py
SERVICE

[[ $(realpath -m "$store") == "$store" ]] || die "Ссылка вместо хранилища $store"
if [[ $1 == --data ]] && ! mountpoint -q "$store"; then
    sed -i '/^Wants=/d; /^After=/d; /^Environment=/d' "$tmp/50-ota.conf"
fi

# Повторный запуск допускает только ту же конфигурацию и тот же ключ.
check_file() {
    if exists "$1"; then
        root_only "$1"
        [[ -f $1 ]] && cmp -s "$tmp/${1##*/}" "$1" || die "Уже существует другой $1"
    fi
}
put_file() { exists "$1" || install -m 0644 "$tmp/${1##*/}" "$1"; }
for dir in "$lib" "$keys" "$units" "$drop"; do root_dir "$dir"; done
files=("$keys/signing.pub" "$lib/launcher.py" "$lib/runner.py" "$lib/release.py" "$drop/50-ota.conf")
for file in "${files[@]}"; do check_file "$file"; done

if [[ $1 == --boot-cache ]]; then
    [[ $(findmnt -nro FSTYPE -M "$boot") == vfat ]] && writable "$boot" || die "Нужен отдельный rw vfat $boot"
    root_only "$boot"
    check_file "$units/$mount_unit"
    if ! mountpoint -q "$store"; then
        root_dir "$store"
        [[ $(stat -c %a "$store") == 755 && -z $(ls -A "$store") ]] || die "Нужен пустой $store с правами 0755"
    fi
    if exists "$image"; then
        root_only "$image"
        [[ -f $units/$mount_unit && -f $image && $(stat -c %s "$image") == 33554432 &&
           $(blkid -p -s TYPE -o value "$image") == ext4 &&
           $(blkid -p -s LABEL -o value "$image") == YUKAI_OTA ]] || die "Неизвестный образ $image"
    else
        mountpoint -q "$store" && die "Уже подключён другой $store"
        # Оставляем ещё 64 МиБ для обновлений ОС. Форматируем только новый обычный файл.
        (( $(df -B1 --output=avail "$boot" | tail -1) >= 96*1024*1024 )) || die "Нужно 96 МиБ свободного места в $boot"
        part=$(mktemp "$boot/.yukai-ota.XXXXXXXX")
        [[ -f $part && ! -L $part ]] || die "Нужен обычный файл"
        root_only "$part"
        dd if=/dev/zero of="$part" bs=1M count=32 conv=fsync,nocreat status=none
        mkfs.ext4 -q -F -L YUKAI_OTA -m 0 "$part"
        sync -f "$part"
        mv -nT -- "$part" "$image"
        [[ ! -e $part ]] || die "Образ уже существует"
        part=
    fi
    put_file "$units/$mount_unit"
    systemctl daemon-reload
    systemctl start "$mount_unit"
    losetup -j "$image" -nO NAME | grep -Fxq "$(findmnt -nro SOURCE -M "$store")" ||
        die "К $store подключён другой диск"
elif ! exists "$store"; then
    install -d -m 0755 "$store"
fi

[[ -d $store ]] && writable "$store" || die "Нужен доступный для записи каталог $store"
if mountpoint -q "$store"; then
    [[ $(findmnt -nro FSTYPE -M "$store") == ext4 ]] || die "Нужен отдельный ext4 $store"
else
    [[ $1 == --data && $(findmnt -nro TARGET -T "$store") == / &&
       $(findmnt -nro FSTYPE -T "$store") == ext4 ]] || die "Ожидался постоянный каталог на корневой ext4"
fi
if [[ ! -f $drop/50-ota.conf || $(stat -c %u "$store") != "$uid" ]]; then
    owner=$(stat -c %u "$store")
    [[ $owner == 0 || $owner == "$uid" ]] || die "Другой владелец $store"
    entry=$(find "$store" -mindepth 1 -maxdepth 1 ! -name lost+found -print -quit)
    [[ -z $entry ]] || die "Каталог $store занят"
    chown igor: "$store"
    chmod 0700 "$store"
fi
[[ $(stat -c %a "$store") == 700 ]] || die "Ожидались права 0700 для $store"
for file in "${files[@]}"; do put_file "$file"; done
systemctl daemon-reload
echo "Установлено. Для запуска выполните sudo systemctl restart yukai"
