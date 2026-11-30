'use client';

import { oneTapClient, type GoogleOneTapOptions } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';
import { useEffect, useRef, useState } from 'react';
import { authClient } from '@/lib/auth-client';
import { cn } from '@/lib/cn';

/** The four-colour Google "G", drawn as Google's sign-in branding guidelines give it. */
export function GoogleMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden focusable="false">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

/**
 * How One Tap behaves: it never signs anyone in without a tap, it closes when tapped outside,
 * it asks to sign in (not sign up), and it uses the browser's FedCM prompt where there is one.
 * The library adds `itp_support: true` itself.
 */
export const ONE_TAP_OPTIONS = {
  autoSelect: false,
  cancelOnTapOutside: true,
  context: 'signin',
  additionalOptions: { use_fedcm_for_prompt: true, itp_support: true },
} as const satisfies Omit<GoogleOneTapOptions, 'clientId'>;

/** Google's own button, drawn to sit where the fallback is: outline, 40px, logo on the left. */
export const googleButtonConfig = (width: number) =>
  ({
    type: 'standard',
    theme: 'outline',
    size: 'large',
    text: 'continue_with',
    // 4px corners, like the form's own buttons (rounded-md).
    shape: 'rectangular',
    logo_alignment: 'left',
    // Google draws buttons between 200 and 400px wide.
    width: Math.round(Math.min(400, Math.max(200, width))),
  }) as const;

type OneTapAuthClient = ReturnType<typeof makeClient>;
const makeClient = (clientId: string) =>
  createAuthClient({
    basePath: '/api/auth',
    plugins: [oneTapClient({ clientId, ...ONE_TAP_OPTIONS })],
  });

const clients = new Map<string, OneTapAuthClient>();
/** One auth client per Google client ID; the ID only reaches the browser at runtime. */
function oneTapAuthClient(clientId: string): OneTapAuthClient {
  let client = clients.get(clientId);
  if (!client) {
    client = makeClient(clientId);
    clients.set(clientId, client);
  }
  return client;
}

/** One Tap opens once per page load, however often the form mounts. */
let prompted = false;
/** For tests: lets the prompt open again. */
export function resetOneTapForTests() {
  prompted = false;
  clients.clear();
}

const failure = (error: { status?: number; message?: string } | undefined) =>
  error?.status === 429
    ? 'Too many attempts. Try again in a few seconds.'
    : (error?.message ?? 'We could not sign you in with Google. Try again.');

/**
 * "Continue with Google" for the sign-in page. Our own button shows at once; when Google's
 * script loads, Google's personalised button ("Continue as Asha") takes its place in the same
 * 40px slot, and One Tap offers the signed-in Google account. Both hand a Google ID token to
 * `/api/auth/one-tap/callback`, which checks it and signs in. If the script is blocked or
 * fails, our button stays and uses the usual Google redirect.
 */
export function GoogleSignIn({
  clientId,
  next,
  onError,
}: {
  clientId: string;
  /** Where to land after signing in: already a safe same-site path. */
  next: string;
  onError: (message: string) => void;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const googleLayer = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const report = useRef(onError);
  report.current = onError;

  useEffect(() => {
    const container = googleLayer.current;
    const wrapper = slot.current;
    if (!container || !wrapper) return;
    let cancelled = false;

    // Google's button is an iframe; show it only once it has loaded, so there is no blank slot.
    const watch = (frame: HTMLIFrameElement) =>
      frame.addEventListener('load', () => !cancelled && setReady(true), { once: true });
    const observer = new MutationObserver(() => {
      const frame = container.querySelector('iframe');
      if (frame) {
        observer.disconnect();
        watch(frame);
      }
    });
    observer.observe(container, { childList: true, subtree: true });

    const client = oneTapAuthClient(clientId);
    const fetchOptions = {
      onError: (context: { error: { status?: number; message?: string } }) =>
        report.current(failure(context.error)),
    };
    void (async () => {
      try {
        await client.oneTap({
          callbackURL: next,
          fetchOptions,
          button: { container, config: googleButtonConfig(wrapper.offsetWidth || 320) },
        });
      } catch {
        return; // The script was blocked or failed: our own button stays.
      }
      if (cancelled || prompted) return;
      prompted = true;
      await client.oneTap({ callbackURL: next, fetchOptions }).catch(() => undefined);
    })();

    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [clientId, next]);

  async function redirect() {
    setPending(true);
    const result = await authClient.signIn.social({
      provider: 'google',
      callbackURL: next,
      newUserCallbackURL: next,
      errorCallbackURL: '/sign-in?error=google',
    });
    if (result?.error) {
      setPending(false);
      report.current(failure(result.error));
    }
  }

  return (
    <div ref={slot} className="relative h-10 w-full">
      <button
        type="button"
        onClick={() => void redirect()}
        disabled={pending}
        aria-hidden={ready || undefined}
        tabIndex={ready ? -1 : undefined}
        className={cn(
          // Google's neutral light button: white, 1px #747775 border, #1F1F1F medium text.
          'group relative isolate flex h-10 w-full items-center justify-center overflow-hidden rounded-md border border-[#747775] bg-white px-3 font-[Roboto,Arial,sans-serif] text-sm leading-5 font-medium tracking-[0.25px] whitespace-nowrap text-[#1F1F1F] transition-[border-color,background-color] duration-200',
          // State layer: #303030 at 8% on hover, 12% on focus and press.
          'before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:bg-[#303030] before:opacity-0 before:transition-opacity before:duration-200',
          'hover:before:opacity-[0.08] focus-visible:before:opacity-[0.12] active:before:opacity-[0.12]',
          'disabled:cursor-not-allowed disabled:border-[#1F1F1F1F] disabled:bg-[#FFFFFF61] disabled:before:opacity-0',
          ready && 'invisible',
        )}
      >
        <GoogleMark className="absolute left-3 h-5 w-5 group-disabled:opacity-[0.38]" />
        <span className="pl-7 group-disabled:opacity-[0.38]">
          {pending ? 'Opening Google…' : 'Continue with Google'}
        </span>
      </button>
      <div
        ref={googleLayer}
        data-testid="google-button"
        className={cn(
          'absolute inset-0 flex justify-center overflow-hidden',
          ready ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
      />
    </div>
  );
}
