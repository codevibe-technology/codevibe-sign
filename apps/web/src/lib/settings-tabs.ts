import { can, type Role } from './roles';

/**
 * The settings sections a role can open, in order. `plans` adds Billing and Plan and usage
 * (hosted cloud); `seal` adds Seal service, where the Codevibe seal service runs. Billing and
 * the seal service are for owners and billing admins; admins run the workspace, not its
 * payments.
 */
export function settingsTabs(
  slug: string,
  role: Role,
  options: { plans?: boolean; seal?: boolean } = {},
) {
  const base = `/dashboard/${slug}/settings`;
  const admin = can(role, 'workspace.manage');
  return [
    ...(admin
      ? [
          { label: 'Workspace', href: `${base}/workspace` },
          { label: 'Brand', href: `${base}/brand` },
          { label: 'Team', href: `${base}/team` },
          { label: 'API keys', href: `${base}/api-keys` },
          { label: 'Webhooks', href: `${base}/webhooks` },
          { label: 'Email log', href: `${base}/email-log` },
          { label: 'Aadhaar eSign', href: `${base}/aadhaar-esign` },
        ]
      : []),
    ...(options.plans && can(role, 'billing.manage')
      ? [{ label: 'Billing', href: `${base}/billing` }]
      : []),
    ...(options.seal && can(role, 'billing.manage')
      ? [{ label: 'Seal service', href: `${base}/seal` }]
      : []),
    ...(options.plans ? [{ label: 'Plan and usage', href: `${base}/plan` }] : []),
    { label: 'Personal', href: `${base}/personal` },
  ];
}
