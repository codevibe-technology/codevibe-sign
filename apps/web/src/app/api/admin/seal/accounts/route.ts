import { sealAdminApi, sealAdminRequest, sealAdminResponse } from '@/server/seal/admin-runtime';

export const dynamic = 'force-dynamic';

/**
 * The operator's view of the seal service: `GET` lists accounts and their usage
 * (`?status=pending` is the verification queue), `POST` approves, rejects, suspends or
 * reinstates one, marks it internal or grants credits. Needs `SEAL_ADMIN_TOKEN`; without that
 * setting the route does not exist.
 */
async function handle(request: Request): Promise<Response> {
  return sealAdminResponse(await sealAdminApi().accounts(await sealAdminRequest(request)));
}

export const GET = handle;
export const POST = handle;
