"use client"

import { useState, type FormEvent } from "react"
import { signIn } from "next-auth/react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { Link } from "@/i18n/navigation"

import { cn } from "@/shared/lib/utils"
import { isNetworkError } from "@/shared/api/networkError"
import { loginErrorKey } from "../model/loginErrorKey"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/shared/ui/field"
import { Input } from "@/shared/ui/input"
import { PasswordInput } from "@/shared/ui/password-input"

export function LoginForm({
  className,
  ...props
}: React.ComponentPropsWithoutRef<"form">) {
  const router = useRouter()
  const t = useTranslations('login')
  const tCommon = useTranslations('common')
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError(null)
    setPending(true)
    const fd = new FormData(e.currentTarget)
    try {
      const result = await signIn("credentials", {
        identifier: fd.get("identifier") as string,
        password: fd.get("password") as string,
        redirect: false,
      })
      const key = loginErrorKey(result)
      if (key) {
        setError(t(key))
        return
      }
      router.refresh()
      router.push("/")
    } catch (err) {
      setError(isNetworkError(err) ? tCommon('networkError') : t('error.unavailable'))
    } finally {
      setPending(false)
    }
  }

  return (
    <form
      className={cn("flex flex-col gap-6", className)}
      {...props}
      onSubmit={handleSubmit}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="email" className="text-white/80">
            {t('email')}
          </FieldLabel>
          <Input
            id="email"
            name="identifier"
            type="email"
            placeholder="m@example.com"
            autoComplete="email"
            className="border-white/10 bg-white/5 text-white placeholder:text-white/30 focus-visible:border-pink-400/50 focus-visible:ring-pink-400/30"
            required
          />
        </Field>
        <Field>
          <div className="flex items-center">
            <FieldLabel htmlFor="password" className="text-white/80">
              {t('password')}
            </FieldLabel>
            <a
              href="#"
              className="ml-auto text-sm text-white/50 underline-offset-4 hover:text-white hover:underline"
            >
              {t('forgot')}
            </a>
          </div>
          <PasswordInput
            id="password"
            name="password"
            autoComplete="current-password"
            className="border-white/10 bg-white/5 text-white placeholder:text-white/30 focus-visible:border-pink-400/50 focus-visible:ring-pink-400/30"
            required
          />
        </Field>
        <Field>
          {error && <FieldError className="text-pink-400">{error}</FieldError>}
          <button
            type="submit"
            disabled={pending}
            className="rounded-xl bg-linear-to-r from-pink-500 to-violet-500 px-6 py-3 text-sm font-semibold text-white shadow-lg shadow-pink-500/30 transition hover:shadow-pink-500/50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending ? t('submitting') : t('submit')}
          </button>
        </Field>
        <FieldDescription className="text-center text-white/60">
          {t('noAccount')}{" "}
          <Link
            href="/register"
            className="text-pink-300 underline-offset-4 hover:text-pink-200 hover:underline"
          >
            {t('noAccountCta')}
          </Link>
        </FieldDescription>
      </FieldGroup>
    </form>
  )
}
