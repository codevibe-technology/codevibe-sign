import type { Metadata } from 'next';
import { ApiKeysPanel } from '@/components/settings/api-keys-panel';
import { accountOfWorkspace } from '@/server/accounts';
import { listApiKeys } from '@/server/api-keys';
import { requireWorkspace } from '@/server/auth/guards';
import { db } from '@/server/db';
import { env } from '@/server/env';
import { sealServiceEnabled } from '@/server/seal/runtime';

export const metadata: Metadata = { title: 'API keys' };

export default async function ApiKeySettings({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { workspace, user } = await requireWorkspace(slug, 'apiKeys.manage');
  const keys = await listApiKeys(db(), workspace.id);
  // A seal key seals in the account's name and spends its credits: the account owner's call.
  const owner = (await accountOfWorkspace(db(), workspace.id)).ownerUserId === user.id;
  return (
    <ApiKeysPanel
      workspaceId={workspace.id}
      apiUrl={`${env().APP_URL}/api/v1`}
      sealScope={sealServiceEnabled() && owner}
      keys={keys.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.prefix,
        createdAt: k.createdAt.toISOString(),
        createdByName: k.createdByName,
        lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
        scopes: k.scopes,
      }))}
    />
  );
}
