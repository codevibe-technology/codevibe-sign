// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({
  signIn: { email: vi.fn(), magicLink: vi.fn(), social: vi.fn() },
}));
vi.mock('@/lib/auth-client', () => ({ authClient: client }));

const { GoogleSignIn, resetOneTapForTests } = await import('./google-sign-in');
const { SignInForm } = await import('@/app/(auth)/sign-in/sign-in-form');

const CLIENT_ID = 'client-123.apps.googleusercontent.com';
type Win = Window & { google?: unknown; googleScriptInitialized?: boolean };
const win = window as Win;

/** A stand-in for Google Identity Services, as if its script had loaded. */
function mockGoogle() {
  const id = {
    initialize: vi.fn(),
    renderButton: vi.fn<(container: HTMLElement, config: { width: number }) => void>(
      (container) => {
        const frame = document.createElement('iframe');
        container.append(frame);
        queueMicrotask(() => frame.dispatchEvent(new Event('load')));
      },
    ),
    // As Google reports it when the prompt is closed without choosing an account.
    prompt: vi.fn((listener: (n: object) => void) =>
      queueMicrotask(() => listener({ isSkippedMoment: () => true })),
    ),
  };
  win.google = { accounts: { id } };
  win.googleScriptInitialized = true;
  return id;
}

const gisScripts = () =>
  document.querySelectorAll('script[src="https://accounts.google.com/gsi/client"]');

beforeEach(() => resetOneTapForTests());
afterEach(() => {
  delete win.google;
  delete win.googleScriptInitialized;
  document.head.querySelectorAll('script').forEach((script) => script.remove());
});

describe('GoogleSignIn', () => {
  it('shows our own Google button while the script has not loaded (or never does)', () => {
    render(<GoogleSignIn clientId={CLIENT_ID} next="/dashboard" onError={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Continue with Google' });
    expect(button).toBeVisible();
    expect(button.className).toContain('h-10');
    expect(button.className).toContain('border-[#747775]');
    expect(button.querySelectorAll('svg path')).toHaveLength(4);
    // The script was asked for, but jsdom never runs it, so the fallback stays.
    expect(gisScripts()).toHaveLength(1);
  });

  it('uses the Google redirect flow from our button, landing on the same page', async () => {
    const user = userEvent.setup();
    client.signIn.social.mockResolvedValue({ error: null });
    render(<GoogleSignIn clientId={CLIENT_ID} next="/dashboard/acme" onError={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Continue with Google' }));
    expect(client.signIn.social).toHaveBeenCalledWith({
      provider: 'google',
      callbackURL: '/dashboard/acme',
      newUserCallbackURL: '/dashboard/acme',
      errorCallbackURL: '/sign-in?error=google',
    });
    expect(screen.getByRole('button', { name: 'Opening Google…' })).toBeDisabled();
  });

  it('renders the personalised Google button and starts One Tap with our options', async () => {
    const id = mockGoogle();
    render(<GoogleSignIn clientId={CLIENT_ID} next="/dashboard" onError={vi.fn()} />);
    await waitFor(() => expect(id.prompt).toHaveBeenCalled());

    expect(id.renderButton).toHaveBeenCalledWith(
      screen.getByTestId('google-button'),
      expect.objectContaining({
        type: 'standard',
        theme: 'outline',
        size: 'large',
        text: 'continue_with',
        shape: 'rectangular',
        logo_alignment: 'left',
      }),
    );
    const width = id.renderButton.mock.calls[0]![1].width;
    expect(width).toBeGreaterThanOrEqual(200);
    expect(width).toBeLessThanOrEqual(400);

    expect(id.initialize).toHaveBeenLastCalledWith(
      expect.objectContaining({
        client_id: CLIENT_ID,
        auto_select: false,
        cancel_on_tap_outside: true,
        context: 'signin',
        use_fedcm_for_prompt: true,
        itp_support: true,
        callback: expect.any(Function),
      }),
    );
    // Google's button has loaded, so ours steps out of the way (and out of the tab order).
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull(),
    );
    expect(gisScripts()).toHaveLength(0);
  });

  it('sends the One Tap credential to the token check and lands on the next page', async () => {
    const id = mockGoogle();
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ token: 't', user: { id: 'u' } }));
    const location = { origin: 'http://localhost:3000', href: 'http://localhost:3000/sign-in' };
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: location });
    try {
      render(<GoogleSignIn clientId={CLIENT_ID} next="/dashboard/acme" onError={vi.fn()} />);
      await waitFor(() => expect(id.prompt).toHaveBeenCalled());
      const { callback } = id.initialize.mock.lastCall![0] as {
        callback: (r: { credential: string }) => Promise<void>;
      };
      await act(() => callback({ credential: 'google-id-token' }));
      const [url, init] = fetch.mock.lastCall!;
      expect(String(url)).toContain('/api/auth/one-tap/callback');
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({
        idToken: 'google-id-token',
        callbackURL: '/dashboard/acme',
      });
      expect(location.href).toBe('/dashboard/acme');
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('shows why when the token is refused, and stays on the page', async () => {
    const id = mockGoogle();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ message: 'invalid id token' }, { status: 400 }),
    );
    const onError = vi.fn();
    render(<GoogleSignIn clientId={CLIENT_ID} next="/dashboard" onError={onError} />);
    await waitFor(() => expect(id.prompt).toHaveBeenCalled());
    const { callback } = id.initialize.mock.lastCall![0] as {
      callback: (r: { credential: string }) => Promise<void>;
    };
    await act(() => callback({ credential: 'bad' }));
    expect(onError).toHaveBeenCalledWith('invalid id token');
  });

  it('opens One Tap only once per page load', async () => {
    const id = mockGoogle();
    const { unmount } = render(
      <GoogleSignIn clientId={CLIENT_ID} next="/dashboard" onError={vi.fn()} />,
    );
    await waitFor(() => expect(id.prompt).toHaveBeenCalledTimes(1));
    unmount();
    render(<GoogleSignIn clientId={CLIENT_ID} next="/dashboard" onError={vi.fn()} />);
    await waitFor(() => expect(id.renderButton).toHaveBeenCalledTimes(2));
    expect(id.prompt).toHaveBeenCalledTimes(1);
  });
});

describe('SignInForm without Google keys', () => {
  it('shows no Google button and asks for no Google script', () => {
    render(<SignInForm next="/dashboard" failed={false} />);
    expect(screen.queryByRole('button', { name: /google/i })).toBeNull();
    expect(gisScripts()).toHaveLength(0);
  });

  it('shows the Google button when a client ID is given', () => {
    render(<SignInForm next="/dashboard" failed={false} googleClientId={CLIENT_ID} />);
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  });
});
