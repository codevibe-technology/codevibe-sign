'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { API_KEY_SCOPES } from '@/lib/seal-service';
import { createApiKey, revokeApiKey } from '../api-keys';
import { AppError } from '../errors';
import { sealServiceEnabled } from '../seal/runtime';
import { db } from '../db';
import { workspaceAction } from './action';

const refresh = (slug: string) => revalidatePath(`/dashboard/${slug}/settings/api-keys`);

export const createApiKeyAction = workspaceAction(
  'apiKeys.manage',
  z.object({
    name: z.string({ error: 'Name the key after what will use it' }),
    scopes: z.array(z.enum(API_KEY_SCOPES)).min(1).max(API_KEY_SCOPES.length).optional(),
  }),
  async (ctx, input) => {
    // The seal scope means something only where the seal service runs.
    if (input.scopes?.includes('seal') && !sealServiceEnabled()) {
      throw new AppError('VALIDATION', 'The seal service is not available here', 'scopes');
    }
    const created = await createApiKey(db(), {
      workspaceId: ctx.workspace.id,
      name: input.name,
      createdBy: ctx.user.id,
      ...(input.scopes ? { scopes: input.scopes } : {}),
    });
    refresh(ctx.workspace.slug);
    return { key: created.key, prefix: created.prefix, scopes: created.scopes };
  },
);

export const revokeApiKeyAction = workspaceAction(
  'apiKeys.manage',
  z.object({ keyId: z.string().min(1).max(64) }),
  async (ctx, input) => {
    await revokeApiKey(db(), ctx.workspace.id, input.keyId);
    refresh(ctx.workspace.slug);
  },
);
