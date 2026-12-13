type Catalog = typeof import('./catalog')
let ready: Catalog | undefined
let loading: Promise<Catalog | undefined> | undefined

export function readyCourse() {
  return ready
}

// Чат и история могут открыть одну карточку одновременно. При сетевом сбое
// оставляем первую сотню и повторяем загрузку при следующем обращении.
export function loadCourse() {
  loading ??= import('./catalog').then(catalog => {
    ready = catalog
    return catalog
  }).catch(() => {
    loading = undefined
    return undefined
  })
  return loading
}
