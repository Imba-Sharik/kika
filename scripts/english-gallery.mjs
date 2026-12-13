// node scripts/english-gallery.mjs [--course | словарь.json] → english-3000.html или english-100.html
// Словарь встраивается, картинки остаются в public/english, поэтому просмотр работает через file://.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readCourse } from './english-prompts.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
const full = process.argv[2] === '--course'
const first = resolve(root, 'apps/frontend/src/features/english/first100.json')
const entries = full ? readCourse().filter(card => card.rank) : readCourse(process.argv[2] || first)
if (full) {
  // Вводный блок сохраняет порядок уроков. Затем остальные слова по частотности.
  const intro = new Set(read(first).map(c => c.word))
  entries.sort((a,b) => Number(intro.has(b.word)) - Number(intro.has(a.word)) || a.rank - b.rank)
  if (entries.length !== 3000 || new Set(entries.map(c => c.word)).size !== 3000) throw Error('Нужны 3000 уникальных слов')
}
const { version, words } = read(resolve(root, 'apps/frontend/public/english/manifest.json'))
if (version !== 1 || !words || !Array.isArray(entries) || !entries.length) throw Error('Проверьте словарь и версию манифеста')

function imagePath(url) {
  if (!url) return
  if (!/^\/english\/[a-z0-9_-]+\/(context|direct)(?:-[a-f0-9]{16})?\.webp$/.test(url)) throw Error('Недопустимый путь ' + url)
  const path = 'apps/frontend/public' + url
  if (existsSync(resolve(root, path))) return path
  console.warn('Файл отсутствует', path)
}

const cards = entries.map(({ id, word, translation, sense, question, text, visual, kind }) => {
  if (!word || typeof word !== 'string') throw Error('Пропущено слово')
  const key = id ?? word.trim().toLowerCase()
  const pics = text || visual === 'text' ? {} : words[key] || {}
  return {
    key, word, translation, sense: kind ? undefined : sense, text: text || (!pics.context && !pics.direct ? question : undefined), question,
    images: [imagePath(pics.context), imagePath(pics.direct)].filter(Boolean),
  }
})

const data = JSON.stringify(cards).replaceAll('<', '\\u003c')
const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Yukai English · Карточки</title>
<style>
:root{--ink:#222933;--soft:#706c69;--paper:#fffcf7;--line:#e6ded3;--accent:#a83145;--sage:#177168;--rounded:20px}
*{box-sizing:border-box}
body{margin:0;background:#f6f1e9;color:var(--ink);font:16px/1.45 'Segoe UI',system-ui,sans-serif}
button{font:inherit;color:inherit;cursor:pointer;background:none;padding:0;border:none;transition:background-color .14s,color .14s}
button:focus-visible,input:focus-visible{outline:3px solid #338e95;outline-offset:3px}
button:disabled{opacity:.36;cursor:default}
button:not(:disabled):active{transform:translateY(1px)}
[hidden]{display:none!important}
header,.line,.modes,.counts,.row,.actions,.pager,.brand,.stats,footer,.toolbar{display:flex;align-items:center;gap:12px}
header,.line,footer,.toolbar,.pager{justify-content:space-between}
header{padding:20px 0;border-bottom:1px solid var(--line)}
main{width:min(1120px,93%);margin:0 auto}
.brand{font-size:24px;letter-spacing:-1px;font-weight:750;gap:9px}
.brand svg{width:32px;fill:var(--accent)}
.brand small{font-size:14px;font-weight:500;letter-spacing:.3px;color:var(--soft);padding-top:6px}
.modes{padding:4px;border:1px solid var(--line);background:#ebe5dc;border-radius:15px;gap:2px}
.modes button,.variant,.tag{font-weight:600;font-size:14px;border-radius:11px;padding:9px 18px;white-space:nowrap}
.modes button[aria-pressed=true]{background:var(--paper);box-shadow:0 1px 4px #3a261421}
.modes button:not([aria-pressed=true]):hover,.tag:hover,.actions button:hover,.arrows button:not(:disabled):hover{background:#efe7dd}
section{padding:clamp(18px,4vh,45px) 0 0}
#learn{max-width:968px;margin:0 auto}
.stats{justify-content:space-between;margin-bottom:20px}
.row{gap:18px;font-variant-numeric:tabular-nums;font-size:14px}
.row b{white-space:nowrap}
.counts{color:var(--soft);white-space:nowrap;font-size:14px}
.counts b{color:var(--sage)} .counts span:last-child b{color:var(--accent)}
progress{width:clamp(72px,21vw,285px);height:7px;border:none;border-radius:7px;overflow:hidden;accent-color:var(--sage);background:#e6ded4}
progress::-webkit-progress-bar{background:#e6ded4}progress::-webkit-progress-value{background:var(--sage);border-radius:7px}
.card{background:var(--paper);border:1px solid #e8dfd3;display:grid;grid-template-columns:1.1fr 1fr;box-shadow:0 10px 33px #4d33200b;border-radius:28px;padding:14px}
.art{border-radius:var(--rounded);position:relative;aspect-ratio:1;align-self:center;overflow:hidden;background:#e0e8e2;display:grid;place-items:center}
.art img,.tile img{display:block;aspect-ratio:1;width:100%;height:auto;object-fit:contain}
.variant{position:absolute;bottom:14px;left:14px;background:#fffdf4ef;box-shadow:0 2px 9px #0001}
.variant:hover{background:white}
#phrase{font:500 clamp(24px,3vw,37px)/1.4 Georgia,serif;color:#21554b;text-align:center;padding:24px}
.study{padding:clamp(14px,3vw,36px);display:flex;flex-direction:column;justify-content:space-between;gap:20px}
.eyebrow{font-size:12px;letter-spacing:2px;text-transform:uppercase;font-weight:700;color:var(--accent)}
h1,h2,p{margin:0}
h1,h2{line-height:1.13;letter-spacing:-1px}
h1{font-size:clamp(28px,3vw,39px);margin:12px 0 16px;font-weight:650;overflow-wrap:anywhere}
h2{font-size:28px}
#sub{font-size:17px;white-space:pre-wrap;color:var(--soft);overflow-wrap:anywhere}
#meaning{font-family:Georgia,serif;font-style:italic;color:#706759;margin-top:10px}
.actions{flex-wrap:wrap;gap:10px}
.actions button,.arrows button,.tag{border:1px solid var(--line)}
.actions button{background:#fff;border-radius:13px;flex:1;padding:14px 10px;font-size:15px;font-weight:600}
.actions .primary{background:var(--ink);color:white;border-color:var(--ink)}
.actions .primary:hover{background:#384453}
.actions #know{background:var(--sage);color:white;border-color:var(--sage)}
.actions #know:hover{background:#105750}
.actions #again{color:var(--accent)}
.note,footer,.pager{font-size:13px;color:var(--soft)}
.pager{margin:18px 0 10px}
.arrows{display:flex;gap:9px}
.arrows button{font-size:21px;border-radius:12px;width:48px;height:39px;background:var(--paper);color:var(--ink)}
.toolbar{flex-wrap:wrap;margin:18px 0}
.toolbar input{border:1px solid var(--line);background:var(--paper);border-radius:12px;font:inherit;font-size:15px;padding:11px 14px;width:min(330px,100%)}
.tag[aria-pressed=true]{background:var(--ink);color:white}
#tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(190px,100%),1fr));gap:16px}
.tile{background:var(--paper);border:1px solid var(--line);border-radius:18px;overflow:hidden;text-align:left;transition:box-shadow .16s}
.tile:hover{box-shadow:0 4px 16px #29201917}
.tile .copy{padding:12px 14px 15px;display:grid;gap:4px;overflow-wrap:anywhere}
.tile strong{font-size:18px;line-height:1.15}
.tile small{font-size:13px;color:var(--soft)}
.tile .placeholder{background:#e2e9dd;display:grid;place-items:center;text-align:center;aspect-ratio:1;padding:16px;font:20px Georgia,serif;color:#2b554e}
.tile[data-mark=again]{border-color:#c2767e}
.tile[data-mark=know]{border-color:#54978c}
footer{margin:24px 0;padding:18px 0;border-top:1px solid var(--line)}
footer button{color:var(--accent)}
@media(max-width:720px){
  header{padding:13px 0}.brand{font-size:21px}.brand small{display:none}.brand svg{width:24px}
  .card{display:block;padding:10px;border-radius:22px}.art{max-width:min(100%,47vh);margin:auto}
  .stats{margin-bottom:13px}.counts,.row{gap:9px;font-size:12px}
  .study{gap:15px;padding:18px 9px 9px}h1{font-size:26px;margin:4px 0 7px}
  #sub{font-size:15px}.note{display:none}
  .modes button,.variant,.tag{font-size:13px;padding:8px 12px}
  #tiles{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  .toolbar input{width:100%}footer{margin-top:16px}
  .pager{margin-top:11px}.pager .note{display:block}
}
@media(max-width:385px){progress{display:none}.counts{font-size:11px}.brand{gap:4px}}
</style>
</head>
<body>
<main>
<header>
  <div class="brand"><svg viewBox="0 0 40 40" aria-hidden="true"><path d="M20 1Q22 17 39 20Q22 23 20 39Q18 23 1 20Q18 17 20 1Z"/><circle cx="32" cy="7" r="3"/></svg>Yukai <small>English</small></div>
  <nav class="modes" aria-label="Режим просмотра"><button id="train" aria-pressed="true">Тренировка</button><button id="browse" aria-pressed="false">Обзор</button></nav>
</header>
<section id="learn" aria-label="Карточки">
  <div class="stats">
    <div class="row"><b id="counter"></b><progress aria-label="Позиция в колоде"></progress></div>
    <div class="counts"><span>Знаю <b id="known">0</b></span><span>Повторить <b id="repeat">0</b></span></div>
  </div>
  <article class="card">
    <div class="art"><img id="art" alt=""><div id="phrase" hidden></div><button class="variant" id="variant" hidden>Крупный план</button></div>
    <div class="study">
      <div aria-live="polite"><p class="eyebrow" id="kind"></p><h1 id="question"></h1><p id="sub"></p><p id="meaning" hidden></p></div>
      <div class="actions"><button id="hint">Подсказка</button><button class="primary" id="answer">Показать ответ</button><button id="again" hidden>Повторить</button><button id="know" hidden>Знаю ✓</button></div>
    </div>
  </article>
  <div class="pager"><span class="note">Вспоминай вслух или про себя</span><div class="arrows"><button id="prev" aria-label="Предыдущая карточка">←</button><button id="next" aria-label="Следующая карточка">→</button></div></div>
</section>
<section id="gallery" hidden>
  <div class="line"><h2>Словарь</h2><span class="note" id="result"></span></div>
  <div class="toolbar">
    <input type="search" placeholder="Найти слово или перевод" aria-label="Найти слово или перевод">
    <div class="line"><button class="tag" id="all" aria-pressed="true">Все</button><button class="tag" id="pictured" aria-pressed="false">С картинками</button><button class="tag" id="flagged" aria-pressed="false">Повторить</button></div>
  </div>
  <div id="tiles"></div>
  <button id="more" class="tag" hidden>Показать ещё</button>
  <p id="empty" hidden>Подходящих карточек пока нет.</p>
</section>
<footer><span>Yukai English · <span id="size"></span></span><button id="restart">Начать заново</button></footer>
<p class="note"><a href="scripts/english-frequency/NOTICE.txt">Источник частотности · Google Books / gwordlist · CC BY 3.0</a></p>
</main>
<script>
const cards = ${data}
const get = selector => document.querySelector(selector)
let index = 0, variant = 0, shown = false, filter = 'all'
const marks = new Map()
const progressKey = 'yukai:cards:' + cards.length
try {
  const saved = JSON.parse(localStorage.getItem(progressKey))
  if (saved) {
    const last = cards.findIndex(card => card.key === saved.word)
    if (last >= 0) index = last
    cards.forEach((card,i) => {
      const value = saved.marks?.[card.key]
      if (value === 'again' || value === 'know') marks.set(i, value)
    })
  }
} catch {}
function saveProgress() {
  try {
    localStorage.setItem(progressKey, JSON.stringify({
      word: cards[index].key, marks: Object.fromEntries([...marks].map(([i, value]) => [cards[i].key, value]))
    }))
  } catch {}
}
const answer = word => /^(i|english|january|february|march|april|june|july|august|september|october|november|december|sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.test(word) ? word[0].toUpperCase() + word.slice(1) : word
const put = (selector, text) => { get(selector).textContent = text ?? '' }
const toggle = (selector, yes) => get(selector).setAttribute('aria-pressed', String(yes))
const counts = key => [...marks.values()].filter(v => v === key).length
const mask = (text, card) => {
  if (!text) return ''
  return text.replace(new RegExp('\\\\b' + card.word.replace(/[^a-z -]/gi,'') + '\\\\b', 'gi'), '___')
}
put('#size', 'Карточек ' + cards.length)
get('progress').max = cards.length

function paintArt() {
  const card = cards[index]
  const picture = card.images[variant]
  get('#art').hidden = !picture
  get('#phrase').hidden = !!picture
  get('#variant').hidden = card.images.length < 2
  put('#variant', variant ? 'Показать сцену' : 'Крупный план')
  if (picture) get('#art').src = picture
  else put('#phrase', mask(card.text || card.translation || card.sense, card))
}

function render() {
  const card = cards[index]
  const prompt = mask(card.question || card.text, card)
  put('#counter', (index + 1) + ' / ' + cards.length)
  get('progress').value = index + 1
  put('#known', counts('know'))
  put('#repeat', counts('again'))
  get('#prev').disabled = index === 0
  get('#next').disabled = index === cards.length - 1
  paintArt()
  put('#kind', shown ? 'Ответ' : card.text ? 'Заполни пропуск' : card.images.length ? 'По картинке' : 'По смыслу')
  put('#question', shown ? answer(card.word) : card.text ? 'Какое слово пропущено?' : mask(card.question, card) || 'Как это по-английски?')
  put('#sub', shown ? card.translation || card.sense : card.images.length && !card.question ? 'Назови одно английское слово.' : '')
  const example = prompt.includes('___') ? prompt.replace('___', (_, offset) =>
    /(^|[.!?])$/.test(prompt.slice(0, offset).trimEnd()) ? card.word[0].toUpperCase() + card.word.slice(1) : answer(card.word)
  ) : card.translation ? card.sense : ''
  put('#meaning', shown ? example : '')
  get('#meaning').hidden = !shown || !example
  get('#answer').hidden = shown
  get('#hint').hidden = shown || !card.translation
  get('#again').hidden = get('#know').hidden = !shown
}

function go(i) {
  if (i < 0 || i >= cards.length) return
  index = i
  saveProgress()
  shown = false
  variant = 0
  render()
}
function grade(key) {
  if (!shown) return
  marks.set(index,key)
  if (index === cards.length - 1) {
    saveProgress()
    render()
    mode(true)
  } else go(index + 1)
}

function child(parent, tag, text, cls) {
  const el = document.createElement(tag)
  if (cls) el.className = cls
  if (text) el.textContent = text
  parent.append(el)
  return el
}
function grid(limit = 120) {
  const query = get('input').value.trim().toLowerCase()
  const tiles = get('#tiles')
  tiles.replaceChildren()
  for (const id of ['all','flagged','pictured']) toggle('#' + id, filter === id)
  put('#flagged', 'Повторить · ' + counts('again'))
  let total = 0
  cards.forEach((card, i) => {
    const mark = marks.get(i)
    if (filter === 'flagged' && mark !== 'again') return
    if (filter === 'pictured' && !card.images.length) return
    if (![card.word, card.translation, card.sense].some(v => v?.toLowerCase().includes(query))) return
    if (++total > limit) return
    const tile = child(tiles, 'button', '', 'tile')
    tile.dataset.mark = mark || ''
    if (card.images.length) {
      const img = child(tile, 'img')
      img.alt = ''
      img.loading = 'lazy'
      img.src = card.images[0]
    } else child(tile, 'span', card.text || card.translation || card.sense, 'placeholder')
    const copy = child(tile, 'span', '', 'copy')
    child(copy, 'strong', answer(card.word))
    child(copy, 'small', card.translation || card.sense)
    child(copy, 'small', (i+1) + (mark === 'again' ? ' · Повторить' : mark === 'know' ? ' · Знаю' : ''))
    tile.onclick = () => { mode(false); go(i); window.scrollTo(0,0) }
  })
  put('#result', 'Найдено ' + total + ' из ' + cards.length)
  get('#more').hidden = total <= limit
  get('#more').onclick = () => grid(limit + 120)
  get('#empty').hidden = tiles.childElementCount > 0
}

function mode(browse) {
  get('#learn').hidden = browse
  get('#gallery').hidden = !browse
  toggle('#train', !browse)
  toggle('#browse', browse)
  if (browse) grid()
  else go(index)
}
get('#variant').onclick = () => { variant = 1 - variant; paintArt() }
get('#answer').onclick = () => { shown = true; render() }
get('#hint').onclick = () => {
  const card = cards[index]
  const first = card.word.length > 1 ? ' · ' + answer(card.word)[0] + '…' : ''
  put('#sub', card.translation + first)
  get('#hint').hidden = true
}
get('#again').onclick = () => grade('again')
get('#know').onclick = () => grade('know')
get('#prev').onclick = () => go(index - 1)
get('#next').onclick = () => go(index + 1)
get('#train').onclick = () => mode(false)
get('#browse').onclick = () => mode(true)
get('input').oninput = () => grid()
for (const id of ['all','flagged','pictured']) get('#' + id).onclick = () => { filter = id; grid() }
get('#restart').onclick = () => {
  if (marks.size && !confirm('Сбросить отметки и вернуться к первой карточке?')) return
  marks.clear()
  get('input').value = ''
  filter = 'all'
  index = 0
  mode(false)
  window.scrollTo(0,0)
}
document.addEventListener('keydown', event => {
  if (!get('#gallery').hidden || event.altKey || event.metaKey || event.ctrlKey) return
  if (event.key === 'ArrowRight') go(index + 1)
  if (event.key === 'ArrowLeft') go(index - 1)
  if (event.code === 'Space' && !event.target.closest('button, input')) {
    event.preventDefault()
    if (!shown) get('#answer').click()
  }
})
render()
</script>
</body>
</html>
`
writeFileSync(resolve(root, full ? 'english-3000.html' : 'english-100.html'), html)
console.log('Карточек ' + cards.length + ', с иллюстрациями ' + cards.filter(c => c.images.length).length + ', всего изображений ' + cards.reduce((n,c) => n + c.images.length,0))
