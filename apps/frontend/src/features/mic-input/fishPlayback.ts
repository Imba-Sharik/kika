// interrupt() у Fish асинхронно останавливает ответ на сервере.
// На клиенте закрываем звук до решения, кто отвечает на новую реплику.
export function fishPlayback(setVolume: (volume: number) => void) {
  let muted = false
  let local = false
  let interimUntil = 0
  let onset: number | undefined
  let quietSince: number | undefined
  let previewUntil = 0
  let armed = false

  function update(now: number) {
    const next = local || now < interimUntil || now < previewUntil
    if (muted === next) return
    muted = next
    setVolume(muted ? 0 : 1)
  }

  return {
    sample(now: number, level: number, mode: string) {
      // В ожидании ответа ловим начало новой фразы до первого текста STT.
      // Уже идущую озвучку по одной громкости не режем: это может быть эхо.
      if (level < 0.012) {
        onset = undefined
        quietSince ??= now
        if (now - quietSince >= 140) armed = true
      } else {
        quietSince = undefined
        if (level >= 0.035 && armed && mode === 'thinking') {
          onset ??= now
          if (now - onset >= 60) {
            previewUntil = now + 450
            armed = false
          }
        } else onset = undefined
      }
      update(now)
    },
    interim(now: number) {
      // Если Fish отменит черновик без финального события, вернём звук.
      interimUntil = now + 2200
      update(now)
    },
    finish(handledLocally: boolean) {
      local = handledLocally
      previewUntil = interimUntil = 0
      onset = quietSince = undefined
      armed = false
      update(0)
    },
  }
}
