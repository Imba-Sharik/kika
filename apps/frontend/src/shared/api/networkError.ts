// Чат и микрофон хранят текст ошибки, а формы получают объект из fetch.
// При отказе в доступе, отмене запроса или неверном пароле VPN не предлагаем.
export function isNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error
  return typeof message === 'string' &&
    /^(?:Failed to fetch|fetch failed|Load failed|Network request failed|NetworkError when attempting to fetch resource\.?)$/i.test(message.trim())
}
