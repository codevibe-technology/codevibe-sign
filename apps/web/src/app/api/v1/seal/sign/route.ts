import { DEFAULT_SEAL_LIMITS } from '@/server/seal/service';
import {
  readLimitedBody,
  sealCallerAddress,
  sealNotFound,
  sealService,
  sealServiceEnabled,
} from '@/server/seal/runtime';

export const dynamic = 'force-dynamic';

/**
 * `POST /api/v1/seal/sign`: the Codevibe seal service signs one SHA-256 digest with this
 * install's seal key for an API key with the `seal` scope. Only the digest arrives here,
 * never a document. Hosted cloud only; anywhere else this is a 404.
 */
export async function POST(request: Request): Promise<Response> {
  if (!sealServiceEnabled()) return sealNotFound();
  const answer = await sealService().sign({
    authorization: request.headers.get('authorization'),
    address: sealCallerAddress(request.headers),
    contentType: request.headers.get('content-type'),
    body: await readLimitedBody(request, DEFAULT_SEAL_LIMITS.maxBodyBytes),
  });
  return Response.json(answer.body, { status: answer.status, headers: answer.headers });
}
