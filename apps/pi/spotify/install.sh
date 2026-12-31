#!/bin/bash
# Первая установка на личной Zero 2 W. В /run лежат только проверенные
# сценарии и unit-файлы. Закрытый профиль передаётся между tar от имени igor.
set -euo pipefail
umask 022
cd "$(dirname "$0")"
[[ $EUID == 0 && $(uname -m) == aarch64 && $(id -u igor) == 1000 ]]
grep -aq '^Raspberry Pi Zero 2 W ' /proc/device-tree/model
units=/etc/systemd/system
dest=/home/igor/.local/opt/yukai-spotify
audio=/etc/yukai-spotify
as_igor=(/usr/bin/setpriv --reuid=igor --regid=igor --init-groups --no-new-privs)
files=("$units/yukai-speaker.service" "$units/yukai-soloist.service"
       "$units/yukai.service.d/90-spotify.conf" "$audio/audio.env" "$audio/alsa.conf")
link="$units/multi-user.target.wants/yukai-soloist.service"

check_empty() {
    for file in "${files[@]}" "$link" "$dest"; do
        [[ ! -e "$file" && ! -L "$file" ]] || { echo "Уже установлен $file"; exit 1; }
    done
}

install_services() {
    for file in "${files[@]}"; do
        install -D -m 0644 "${file##*/}" "$file"
    done
    ln -s ../yukai-soloist.service "$link"
}

if [[ $1 == --persist ]]; then
    check_empty
    "${as_igor[@]}" mkdir -m 0700 -p "$dest"
    "${as_igor[@]}" tar --no-same-owner -C "$dest" -xf -
    [[ -x "$dest/soloist" && -x "$dest/pulse/usr/bin/pacat" && -s "$dest/speaker.sh" ]]
    [[ -n $(find "$dest/profile" -name api_key -user igor -type f -perm 0600 -print -quit) ]]
    install_services
    sync
    exit 0
fi

src=${1:?Нужен временный каталог}
[[ $src =~ ^/tmp/yukai-soloist\.[a-zA-Z0-9]+$ && ! -L $src && -f $src/pair-success ]]
[[ $(stat -c %U:%a "$src") == igor:700 && -x "$src/soloist" ]]
[[ -x /usr/sbin/overlayroot-chroot && $(findmnt -nro FSTYPE -T /) == overlay ]]
findmnt -nro OPTIONS -M /media/root-ro | grep -qw ro
! pgrep -u igor -x soloist >/dev/null || exit 1
systemctl is-active --quiet yukai
check_empty
for file in "${files[@]}" "$link" "$dest"; do
    [[ ! -e /media/root-ro$file && ! -L /media/root-ro$file ]]
done
rollback() {
    echo 'Возвращаю прежнее подключение звука Yukai'
    systemctl stop yukai-soloist.service yukai-speaker.service || true
    rm -f -- "${files[@]}" "$link"
    if [[ $(readlink "$dest") == "$src" ]]; then "${as_igor[@]}" unlink "$dest"; fi
    systemctl daemon-reload
    systemctl restart yukai
}
trap rollback EXIT
"${as_igor[@]}" mkdir -p /home/igor/.local/opt
"${as_igor[@]}" ln -s "$src" "$dest"
install_services
systemctl daemon-reload
echo 'Проверка совместного звука Spotify и Yukai'
systemctl stop yukai
systemctl start yukai-speaker
systemctl start yukai
for i in {1..65}; do
    if grep -q 'rate: 48000' /proc/asound/wm8960soundcard/pcm0c/sub0/hw_params; then break; fi
    sleep 1
done
grep -q 'rate: 48000' /proc/asound/wm8960soundcard/pcm0c/sub0/hw_params
sound=("${as_igor[@]}" env HOME=/home/igor PULSE_SERVER=unix:/run/yukai-speaker/native
    PULSE_COOKIE=/run/yukai-speaker/cookie)
# Только тишина. Не включаем трек и не записываем микрофон при установке.
head -c 96000 /dev/zero | "${sound[@]}" "$dest/pulse/usr/bin/pacat" --playback --raw \
    --format=s16le --rate=24000 --channels=1 --latency-msec=100 &
out=$!
sleep 1
grep -q 'rate: 48000' /proc/asound/wm8960soundcard/pcm0p/sub0/hw_params
wait "$out"
systemctl is-active --quiet yukai
systemctl is-active --quiet yukai-speaker
echo 'Сохранение авторизации и автозапуска Spotify на карте'
"${as_igor[@]}" tar -C "$src" -cf - soloist profile speaker.sh pulse/usr/bin/pacat \
    pulse/usr/bin/pactl pulse/usr/bin/pulseaudio pulse/usr/lib pulse/usr/share/doc \
    | /usr/sbin/overlayroot-chroot /bin/bash "$PWD/install.sh" --persist
findmnt -nro OPTIONS -M /media/root-ro | grep -qw ro
for file in "${files[@]}"; do cmp -s "$file" "/media/root-ro$file"; done
cmp -s "$dest/soloist" "/media/root-ro$dest/soloist"
[[ $(readlink "/media/root-ro$link") == ../yukai-soloist.service ]]
trap - EXIT
echo 'Защита карты включена. Запускаю Spotify Connect'
systemctl start yukai-soloist
sleep 4
systemctl is-active yukai-speaker yukai-soloist yukai
systemctl is-active --quiet yukai-soloist
echo 'Yukai Spotify Connect OK'
