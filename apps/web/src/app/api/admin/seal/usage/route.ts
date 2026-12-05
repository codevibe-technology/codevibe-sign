import { sealAdminApi, sealAdminRequest, sealAdminResponse } from '@/server/seal/admin-runtime';

export const dynamic = 'force-dynamic';

/** `GET ?target=<account id, workspace slug or owner email>&days=30`: seals per day. */
export async function GET(request: Request): Promise<Response> {
  return sealAdminResponse(await sealAdminApi().usage(await sealAdminRequest(request)));
}
