#!/bin/bash
# Только вывод. Микрофон ReSpeaker остаётся у штатного arecord.
set -euo pipefail
prefix="$HOME/.local/opt/yukai-spotify/pulse/usr"
libs="$prefix/lib/aarch64-linux-gnu"
modules=("$prefix"/lib/pulse-*/modules)
[[ ${#modules[@]} = 1 && -f ${modules[0]}/module-alsa-sink.so ]]
export LD_LIBRARY_PATH="$libs:$libs/pulseaudio:${modules[0]}"
export PULSE_RUNTIME_PATH=/run/yukai-speaker
export PULSE_STATE_PATH="$PULSE_RUNTIME_PATH"
exec "$prefix/bin/pulseaudio" --daemonize=no --exit-idle-time=-1 \
    --realtime=no --high-priority=no --disallow-module-loading --log-target=stderr \
    -p "${modules[0]}" -n \
    -L "module-native-protocol-unix socket=$PULSE_RUNTIME_PATH/native auth-cookie=$PULSE_COOKIE" \
    -L "module-alsa-sink device=speaker sink_name=yukai rate=48000 channels=2 tsched=0 fragments=4 fragment_size=3840 mmap=0" \
    -L "module-suspend-on-idle timeout=2"
