import { HttpError, type Principal } from '@codevibe_technology/sign-server';
import { displayName } from '@/lib/person-name';
import { can, canVoidEnvelope, type Role } from '@/lib/roles';
import { routedParam, routedPath } from './route-path';

export const WORKSPACE_HEADER = 'x-workspace';

export interface PrincipalDeps {
  appUrl: string;
  /**
   * The live key's id and workspace, or null. `scopes` says what it may be used for; a key
   * without the list may use the envelope API, as every key could before scopes existed.
   */
  resolveApiKey: (
    key: string,
  ) => Promise<{ id: string; workspaceId: string; scopes?: readonly string[] } | null>;
  /** The signed-in user behind the request's session cookie, or null. */
  sessionUser: (
    headers: Headers,
  ) => Promise<{ id: string; name?: string | null; email: string } | null>;
  /** The user's role in the workspace, or null when they are not a member. */
  roleOf: (userId: string, workspaceId: string) => Promise<Role | null>;
  /** Whether the member sent this envelope from the app; see `canVoidEnvelope`. */
  isSender?: (userId: string, workspaceId: string, envelopeId: string) => Promise<boolean>;
}

const holder = globalThis as unknown as { __cvsInProcess?: WeakMap<Request, Principal> };

/**
 * Principals for calls made in this process; see `signRequest`. Kept on `globalThis` because
 * the server may load this module in more than one bundle (instrumentation, route handlers,
 * server actions) while the sign server itself is built once; they must share one map.
 */
export const inProcess = (holder.__cvsInProcess ??= new WeakMap<Request, Principal>());

const SAFE_METHODS = new Set(['GET', 'HEAD']);
/** Withdrawing an envelope, or copying it to edit: what a member may do only to their own. */
const VOID_PATH = /\/v1\/envelopes\/([^/]+)\/(?:void|recall|revise)\/?$/;
/**
 * Correcting a recipient can send their signing link to a new address, so it is held to the
 * same rule: a member only on what they sent.
 */
const CORRECT_PATH = /\/v1\/envelopes\/([^/]+)\/recipients\/[^/]+\/?$/;
const LINK_PATH = /\/v1\/envelopes\/[^/]+\/recipients\/[^/]+\/link\/?$/;

/**
 * Resolves who is calling `/api/v1`: an in-process call, a workspace API key, or a signed-in
 * member using the app. A session call must name its workspace in `X-Workspace` (a header no
 * other site can send without a CORS preflight) and, when it writes, come from the app's own
 * origin. Viewers get a read-only principal, and members may only void what they sent. The
 * audit trail names a member by their name, or by their email address when they have none.
 */
export function createAuthenticate(deps: PrincipalDeps) {
  const appOrigin = new URL(deps.appUrl).origin;
  return async (request: Request): Promise<Principal | null> => {
    const local = inProcess.get(request);
    if (local) return local;

    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (bearer) {
      const key = await deps.resolveApiKey(bearer);
      if (!key) throw new HttpError('UNAUTHORIZED', 'The API key is not valid or was revoked');
      if (key.scopes && !key.scopes.includes('envelopes')) {
        throw new HttpError(
          'FORBIDDEN',
          'This API key is for the seal service only. Create a key for envelopes and templates in Settings, API keys.',
        );
      }
      return { id: key.id, workspaceId: key.workspaceId };
    }

    const workspaceId = request.headers.get(WORKSPACE_HEADER);
    if (!workspaceId) return null;
    if (!SAFE_METHODS.has(request.method) && request.headers.get('origin') !== appOrigin) {
      throw new HttpError('FORBIDDEN', 'Requests must come from the app itself');
    }
    const user = await deps.sessionUser(request.headers);
    if (!user) throw new HttpError('UNAUTHORIZED', 'Sign in to continue');
    const role = await deps.roleOf(user.id, workspaceId);
    if (!role) throw new HttpError('UNAUTHORIZED', 'You are not a member of this workspace');
    const path = routedPath(request.url);
    if (path === null) throw new HttpError('VALIDATION', 'The address is not valid');
    if (request.method === 'POST' && LINK_PATH.test(path) && !can(role, 'links.share')) {
      throw new HttpError('FORBIDDEN', 'Only an admin can take a signing link to share');
    }
    const voiding = request.method === 'POST' && VOID_PATH.exec(path);
    const correcting = request.method === 'PATCH' && CORRECT_PATH.exec(path);
    const guarded = voiding || correcting;
    if (guarded && can(role, 'envelopes.write')) {
      const envelopeId = routedParam(guarded[1]!);
      if (envelopeId === null) throw new HttpError('VALIDATION', 'The address is not valid');
      const own = (await deps.isSender?.(user.id, workspaceId, envelopeId)) ?? false;
      if (!canVoidEnvelope(role, own)) {
        throw new HttpError(
          'FORBIDDEN',
          voiding
            ? 'Only an admin can void an envelope someone else sent'
            : 'Only an admin can change the recipients of an envelope someone else sent',
        );
      }
    }
    return {
      id: `user:${user.id}`,
      workspaceId,
      readOnly: !can(role, 'envelopes.write'),
      actorName: displayName(user),
    };
  };
}
