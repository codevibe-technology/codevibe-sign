import { sealNotFound, sealService, sealServiceEnabled } from '@/server/seal/runtime';

export const dynamic = 'force-dynamic';

/**
 * `GET /api/v1/seal/certificates`: the certificate the seal service seals with now, and the
 * ones it used before. Public: a certificate is what verifiers are given anyway.
 */
export async function GET(): Promise<Response> {
  if (!sealServiceEnabled()) return sealNotFound();
  const answer = await sealService().certificates();
  return Response.json(answer.body, { status: answer.status, headers: answer.headers });
}
