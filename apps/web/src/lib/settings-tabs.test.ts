import { describe, expect, it } from 'vitest';
import { settingsTabs } from './settings-tabs';

const labels = (...args: Parameters<typeof settingsTabs>) =>
  settingsTabs(...args).map((tab) => tab.label);

describe('settingsTabs', () => {
  it('shows the seal service only where it runs', () => {
    expect(labels('acme', 'owner')).not.toContain('Seal service');
    expect(labels('acme', 'owner', { plans: true })).not.toContain('Seal service');
    expect(labels('acme', 'owner', { plans: true, seal: true })).toContain('Seal service');
    expect(
      settingsTabs('acme', 'owner', { seal: true }).find((tab) => tab.label === 'Seal service')
        ?.href,
    ).toBe('/dashboard/acme/settings/seal');
  });

  it('shows it to the people who manage billing and to nobody else', () => {
    expect(labels('acme', 'billing', { seal: true })).toContain('Seal service');
    for (const role of ['admin', 'member', 'viewer'] as const) {
      expect(labels('acme', role, { seal: true })).not.toContain('Seal service');
    }
  });
});
