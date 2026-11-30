'use client';

import { MailCheck } from 'lucide-react';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { GoogleSignIn } from '@/components/auth/google-sign-in';
import { humanCheckHeaders, useHumanCheck } from '@/components/auth/human-check';
import { PasswordInput } from '@/components/auth/password-input';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { authClient } from '@/lib/auth-client';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BAD_EMAIL = 'Enter your work email, for example asha@company.com';

type Mode = 'password' | 'link';

const GOOGLE_FAILED =
  'Google sign-in did not finish. Try again, or use your password or a sign-in link.';

export function SignInForm({
  next,
  googleClientId = null,
  failed,
  googleFailed = false,
  notice,
  humanCheckKey = null,
}: {
  next: string;
  /** The Google OAuth client ID when Google sign-in is on; nothing about Google loads without it. */
  googleClientId?: string | null;
  failed: boolean;
  /** Google sign-in just failed or was cancelled, so say that instead of the link message. */
  googleFailed?: boolean;
  /** Something that just happened, for example a password that was reset. */
  notice?: string;
  /** The Turnstile site key, when the install asks for a human check. */
  humanCheckKey?: string | null;
}) {
  const human = useHumanCheck(humanCheckKey, 'sign-in');
  const [mode, setMode] = useState<Mode>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<{ email?: string; password?: string }>(
    failed
      ? { email: 'That sign-in link has expired or was already used. Ask for a new one.' }
      : googleFailed && !googleClientId
        ? { email: GOOGLE_FAILED }
        : {},
  );
  const [pending, setPending] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [googleError, setGoogleError] = useState<string | null>(
    googleFailed && googleClientId ? GOOGLE_FAILED : null,
  );

  function switchTo(to: Mode) {
    setMode(to);
    setErrors({});
  }

  /** The human check token (null when the check is off), or false once the reason is shown. */
  async function humanToken(field: 'email' | 'password'): Promise<string | null | false> {
    try {
      return await human.token();
    } catch (err) {
      setErrors({ [field]: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  async function sendLink(address: string) {
    setPending(true);
    const token = await humanToken('email');
    if (token === false) {
      setPending(false);
      return;
    }
    const { error } = await authClient.signIn.magicLink({
      email: address,
      callbackURL: next,
      newUserCallbackURL: next,
      errorCallbackURL: '/sign-in?error=link',
      ...humanCheckHeaders(token),
    });
    human.reset();
    setPending(false);
    if (error) setErrors({ email: error.message ?? 'We could not send the link. Try again.' });
    else setSentTo(address);
  }

  async function signIn(address: string) {
    if (!password) {
      setErrors({ password: 'Enter your password, or use "Email me a link instead".' });
      return;
    }
    setPending(true);
    const token = await humanToken('password');
    if (token === false) {
      setPending(false);
      return;
    }
    const { error } = await authClient.signIn.email({
      email: address,
      password,
      ...humanCheckHeaders(token),
    });
    if (!error) {
      // A full page load, so the next page is rendered with the new session.
      window.location.assign(next);
      return;
    }
    human.reset();
    setPending(false);
    setErrors({
      password:
        error.status === 429
          ? (error.message ?? 'Too many attempts. Try again in a few minutes.')
          : error.status === 401
            ? 'That email and password do not match. Check them, or use "Email me a link instead".'
            : (error.message ?? 'We could not sign you in. Try again.'),
    });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const address = email.trim();
    if (!EMAIL.test(address)) {
      setErrors({ email: BAD_EMAIL });
      return;
    }
    setErrors({});
    void (mode === 'link' ? sendLink(address) : signIn(address));
  }

  if (sentTo) {
    return (
      <div className="rounded-lg border border-accent/40 bg-accent-soft p-5" role="status">
        <MailCheck aria-hidden className="mb-2 h-6 w-6" />
        <p className="font-semibold">Check your email</p>
        <p className="mt-1 text-sm">
          We sent a sign-in link to <strong>{sentTo}</strong>. It works once and expires in 10
          minutes.
        </p>
        <button
          type="button"
          className="mt-3 text-sm font-semibold text-primary underline-offset-2 hover:underline"
          onClick={() => setSentTo(null)}
        >
          Use a different email
        </button>
      </div>
    );
  }

  const forgot = `/forgot-password${EMAIL.test(email.trim()) ? `?email=${encodeURIComponent(email.trim())}` : ''}`;

  return (
    <div className="space-y-5">
      {notice ? (
        <p className="rounded-lg border border-accent/40 bg-accent-soft p-3 text-sm" role="status">
          {notice}
        </p>
      ) : null}
      <form onSubmit={submit} className="space-y-4" noValidate>
        <Field label="Work email" error={errors.email}>
          {(props) => (
            <Input
              {...props}
              type="email"
              name="email"
              autoComplete="username"
              autoFocus
              placeholder="you@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          )}
        </Field>
        {mode === 'password' ? (
          <div className="space-y-1.5">
            <Field label="Password" error={errors.password}>
              {(props) => (
                <PasswordInput
                  {...props}
                  name="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              )}
            </Field>
            <p className="text-right text-[13px]">
              <Link href={forgot} className="font-semibold text-primary hover:underline">
                Forgot password?
              </Link>
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted">
            We will email you a link that signs you in. It works once and expires in 10 minutes.
          </p>
        )}
        {human.widget}
        <Button type="submit" className="w-full" pending={pending}>
          {mode === 'password'
            ? pending
              ? 'Signing in…'
              : 'Sign in'
            : pending
              ? 'Sending link…'
              : 'Email me a sign-in link'}
        </Button>
      </form>
      <div className="flex items-center gap-3 font-mono text-[11px] tracking-[0.1em] text-muted uppercase">
        <span className="h-px flex-1 bg-line" /> or <span className="h-px flex-1 bg-line" />
      </div>
      <div className="space-y-3">
        <Button
          variant="secondary"
          className="w-full"
          onClick={() => switchTo(mode === 'password' ? 'link' : 'password')}
        >
          {mode === 'password' ? 'Email me a link instead' : 'Use my password instead'}
        </Button>
        {googleClientId ? (
          <div className="space-y-1.5">
            <GoogleSignIn clientId={googleClientId} next={next} onError={setGoogleError} />
            {googleError ? (
              <p className="text-sm text-danger" role="alert">
                {googleError}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
      <p className="text-center text-[13px] text-muted">
        New here? Use &quot;Email me a link instead&quot;. It creates your account, and you choose a
        password when you set up your workspace.
      </p>
      <p className="text-center text-xs text-muted">
        By signing in you agree to your workspace&apos;s terms of use.
      </p>
    </div>
  );
}
