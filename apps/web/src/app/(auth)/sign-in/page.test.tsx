import type { ReactElement, ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
}));
vi.mock('@/server/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/env')>()),
  env: () => config.current,
}));
vi.mock('@/server/auth/session', () => ({ getSessionUser: async () => null }));
vi.mock('@/server/human-check', () => ({ turnstileSiteKey: () => null }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/components/shell/status-page', () => ({
  AuthFrame: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./sign-in-form', () => ({ SignInForm: () => null }));

const { default: SignInPage } = await import('./page');
const { SignInForm } = await import('./sign-in-form');

/** The props the page hands the (client) sign-in form. */
async function formProps(env: Record<string, unknown>) {
  config.current = { SESSION_IDLE_MINUTES: 30, ...env };
  const page = (await SignInPage({ searchParams: Promise.resolve({}) })) as ReactElement<{
    children: ReactElement[];
  }>;
  const form = page.props.children.find((child) => child?.type === SignInForm) as ReactElement<
    Record<string, unknown>
  >;
  return form.props;
}

describe('SignInPage and Google', () => {
  it('passes the Google client ID to the form, and never the secret', async () => {
    const props = await formProps({
      GOOGLE_CLIENT_ID: 'client-123.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'very-secret-value',
    });
    expect(props.googleClientId).toBe('client-123.apps.googleusercontent.com');
    expect(JSON.stringify(props)).not.toContain('very-secret-value');
  });

  it('passes no client ID when Google sign-in is not configured', async () => {
    expect((await formProps({ GOOGLE_CLIENT_ID: 'client-123' })).googleClientId).toBeNull();
    expect((await formProps({})).googleClientId).toBeNull();
  });
});
