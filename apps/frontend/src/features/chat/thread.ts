import type { ChatEntry } from '../plugin-system/types'

// В модель отправляем только текущий диалог без локальных событий и ID урока.
export function historyFor(messages: readonly ChatEntry[], thread?: string) {
  return messages
    .filter(m => !m.localOnly && m.thread === thread)
    .map(({ role, content }) => ({ role, content }))
}
