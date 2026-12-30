import type { User } from 'next-auth'
import type { PostAuthLocalMutationResponse } from '@/shared/api/generated/types/PostAuthLocal'
import type { GetUsersMeQueryResponse } from '@/shared/api/generated/types/GetUsersMe'

type Credentials = Partial<Record<'identifier' | 'password', unknown>>
type LoginFailure = 'credentials' | 'unavailable' | 'rateLimited'
// Strapi не включает role в OpenAPI-схему профиля.
type UserWithRole = GetUsersMeQueryResponse & { role?: { type?: string } }

export async function authorizeWithStrapi(
  api: string,
  { identifier, password }: Credentials,
): Promise<User | LoginFailure> {
  if (typeof identifier !== 'string' || !identifier.trim() ||
      typeof password !== 'string' || !password) return 'credentials'

  try {
    const signal = AbortSignal.timeout(15_000)
    const login = await fetch(`${api}/auth/local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: identifier.trim(), password }),
      cache: 'no-store',
      signal,
    })
    if (login.status === 429) return 'rateLimited'
    if (login.status === 401) return 'credentials'
    // Strapi возвращает 400 и при отключённом провайдере (ApplicationError).
    if (login.status === 400 && (await login.json())?.error?.name === 'ValidationError') {
      return 'credentials'
    }
    if (!login.ok) return 'unavailable'

    const data: PostAuthLocalMutationResponse = await login.json()
    if (typeof data?.jwt !== 'string' || !data.jwt || !data.user?.id) return 'unavailable'

    // После успешного входа ещё нужен профиль с ролью. При отказе сессию не создаём.
    const profile = await fetch(`${api}/users/me?populate=role`, {
      headers: { Authorization: `Bearer ${data.jwt}` },
      cache: 'no-store',
      signal,
    })
    if (profile.status === 429) return 'rateLimited'
    if (!profile.ok) return 'unavailable'
    const me: UserWithRole = await profile.json()
    if (me?.id !== data.user.id) return 'unavailable'

    return {
      id: String(data.user.id),
      name: data.user.username,
      email: data.user.email,
      strapiJwt: data.jwt,
      role: me.role?.type ?? 'authenticated',
    }
  } catch {
    // Сбой связи между сервером Next.js и Strapi не исправить настройками сети на ПК.
    return 'unavailable'
  }
}
