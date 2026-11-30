import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { authOptions, ONE_TAP_RATE_LIMIT } from './config';

const base = {
  sql: (() => undefined) as unknown as postgres.Sql,
  appUrl: 'https://sign.example.com',
  secret: 's'.repeat(32),
  sendMagicLink: async () => undefined,
  sendPasswordReset: async () => undefined,
  passwordChanged: async () => undefined,
};
const google = { clientId: 'client-123.apps.googleusercontent.com', clientSecret: 'shh-secret' };
const pluginIds = (options: ReturnType<typeof authOptions>) =>
  options.plugins.map((plugin) => plugin.id);

describe('authOptions and Google One Tap', () => {
  it('adds the One Tap route only when Google sign-in is configured', () => {
    expect(pluginIds(authOptions(base))).not.toContain('one-tap');
    expect(pluginIds(authOptions({ ...base, google }))).toContain('one-tap');
  });

  it('checks One Tap tokens against the Google provider, with sign-up as in the redirect flow', () => {
    const options = authOptions({ ...base, google });
    const plugin = options.plugins.find((p) => p.id === 'one-tap') as {
      options?: { clientId?: string; disableSignUp?: boolean };
    };
    // No separate client ID or sign-up switch: the plugin takes both from socialProviders.google,
    // the same settings the redirect flow uses.
    expect(plugin.options?.clientId).toBeUndefined();
    expect(plugin.options?.disableSignUp).toBeUndefined();
    expect(options.socialProviders).toEqual({ google });
    expect(options.account.accountLinking).toEqual({ enabled: true, trustedProviders: ['google'] });
  });

  it('limits the One Tap route like the other sign-in routes', () => {
    const options = authOptions({ ...base, google });
    expect(options.rateLimit.customRules['/one-tap/callback']).toEqual(ONE_TAP_RATE_LIMIT);
    expect(ONE_TAP_RATE_LIMIT).toEqual({ window: 10, max: 3 });
  });
});
