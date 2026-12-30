import type { SignInResponse } from 'next-auth/react'

// При redirect: false Auth.js может вернуть HTTP 200 с ошибкой в URL.
export function loginErrorKey(result: SignInResponse | undefined) {
  if (result?.ok && !result.error) return null
  if (result?.error === 'CredentialsSignin') {
    if (result.code === 'credentials') return 'error.invalid'
    if (result.code === 'rateLimited') return 'error.rateLimited'
  }
  return 'error.unavailable'
}
