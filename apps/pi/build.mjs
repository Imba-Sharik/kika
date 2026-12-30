import { createPublicKey } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const here = name => fileURLToPath(new URL(name, import.meta.url))
await mkdir(here('dist/ota/'), { recursive: true })
// Не переносим из предыдущей сборки устаревший пакет или ключ.
for (const name of ['stable.json', 'ota/signing.pub', 'pi_music.py', 'music-worker.cjs']) {
  await rm(here('dist/' + name), { force: true })
}
// Копируем только исходники и конфигурацию без персональных данных.
for (const name of ['yukai_pi.py', 'fish_voice.py', 'requirements-voice.txt',
  'yukai.service', 'yukai-soloist.service', 'README.md',
  'ota/launcher.py', 'ota/release.py', 'ota/runner.py', 'ota/install.sh', 'ota/README.md']) {
  const content = await readFile(here(name), 'utf8')
  await writeFile(here('dist/' + name), content.replaceAll('\r\n', '\n'))
}
const pem = await readFile(here('ota/signing.pub'), 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error
  console.warn('OTA пока не настроено. Отсутствует apps/pi/ota/signing.pub')
})
if (pem !== undefined) {
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw Error('Ожидается публичный ключ OTA')
  const key = createPublicKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Нужен публичный ключ Ed25519')
  await writeFile(here('dist/ota/signing.pub'), key.export({ type: 'spki', format: 'pem' }))
}
