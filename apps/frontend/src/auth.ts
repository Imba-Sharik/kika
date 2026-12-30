import NextAuth, { CredentialsSignin } from 'next-auth'
import Credentials from 'next-auth/providers/credentials'
import { STRAPI_API_URL } from '@/shared/api/strapi'
import { authorizeWithStrapi } from '@/features/auth/model/authorizeWithStrapi'

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    Credentials({
      name: 'credentials',
      credentials: {
        identifier: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        const result = await authorizeWithStrapi(STRAPI_API_URL, credentials)
        if (typeof result !== 'string') return result

        // Auth.js передаёт code в URL. Не включаем в него ответ Strapi или данные пользователя.
        const error = new CredentialsSignin()
        error.code = result
        throw error
      },
    }),
  ],
  callbacks: {
    // Гейт для protected роутов через proxy.ts. Без этого NextAuth не редиректит
    // анонимов — auth() просто прикрепляется к request но никого не блокирует.
    // Возвращаем false → редирект на pages.signIn (/login).
    authorized({ auth }) {
      return !!auth
    },
    jwt({ token, user }) {
      if (user) {
        token.strapiJwt = user.strapiJwt ?? ''
        token.id = user.id
        token.role = user.role ?? 'authenticated'
      }
      return token
    },
    session({ session, token }) {
      session.user.id = token.id as string
      session.user.role = token.role as string
      session.strapiJwt = token.strapiJwt as string
      return session
    },
  },
  pages: {
    signIn: '/login',
  },
  logger: {
    // Глушим JWTSessionError — он стреляет когда у юзера в браузере осталась
    // сессия с прошлым AUTH_SECRET (после смены секрета или версии next-auth).
    // Сами ловим в RootLayout через try/catch и показываем как logged-out,
    // юзер просто заново логинится.
    error(error) {
      if (error.name === 'JWTSessionError') return
      console.error(error)
    },
  },
})
