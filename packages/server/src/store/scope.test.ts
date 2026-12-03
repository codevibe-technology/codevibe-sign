import { describe, expect, it } from 'vitest';
import { envelopeBody, harness, PNG } from '../testing/harness';
import type { CommitOptions, StoreScope } from './types';

const KEY = 'acme-key-0123456789abcdef';
const auth = { authorization: `Bearer ${KEY}` };

/** Records the scope each envelope read and save was given. */
function recorded() {
  const h = harness({
    apiKeys: [{ id: 'acme', key: KEY, workspaceId: 'acme' }],
  });
  const calls: { method: string; workspaceId: string | undefined }[] = [];
  const store = h.store;
  const load = store.load.bind(store);
  const listEvents = store.listEvents.bind(store);
  const commit = store.commit.bind(store);
  store.load = (id, scope?: StoreScope) => {
    calls.push({ method: 'load', workspaceId: scope?.workspaceId });
    return load(id, scope);
  };
  store.listEvents = (id, scope?: StoreScope) => {
    calls.push({ method: 'listEvents', workspaceId: scope?.workspaceId });
    return listEvents(id, scope);
  };
  store.commit = (envelope, events, version, jobs, options?: CommitOptions) => {
    calls.push({ method: 'commit', workspaceId: options?.workspaceId });
    return commit(envelope, events, version, jobs, options);
  };
  return { h, calls };
}

describe('the workspace on store calls', () => {
  it('passes the workspace on every save and event read, and on sender reads', async () => {
    const { h, calls } = recorded();
    const created = await h.call('POST', '/v1/envelopes', {
      headers: auth,
      body: envelopeBody({
        send: true,
        recipients: [
          { key: 'asha', name: 'Asha Rao', email: 'asha@example.com', auth: 'email_link' },
        ],
        fields: [
          { recipient: 'asha', type: 'signature', page: 0, x: 72, y: 600, width: 180, height: 48 },
        ],
      }),
    });
    expect(created.status).toBe(201);
    const envelope = created.json as { id: string; fields: { id: string }[] };
    const senderLoads = () => calls.filter((c) => c.method === 'load').length;

    const before = senderLoads();
    expect((await h.call('GET', `/v1/envelopes/${envelope.id}`, { headers: auth })).status).toBe(
      200,
    );
    const read = calls.filter((c) => c.method === 'load').slice(before);
    expect(read).toEqual([{ method: 'load', workspaceId: 'acme' }]);

    const signed = await h.call('POST', `/v1/sign/${h.tokenFor('asha@example.com')}/submit`, {
      body: { consent: true, values: [{ fieldId: envelope.fields[0]!.id, value: PNG }] },
    });
    expect(signed.status).toBe(200);
    for (const path of ['events', 'certificate', 'audit-trail']) {
      const res = await h.call('GET', `/v1/envelopes/${envelope.id}/${path}`, { headers: auth });
      expect(res.status).toBe(200);
    }
    await h.server.tick();

    const commits = calls.filter((c) => c.method === 'commit');
    const reads = calls.filter((c) => c.method === 'listEvents');
    expect(commits.length).toBeGreaterThanOrEqual(3);
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const call of [...commits, ...reads]) expect(call).toMatchObject({ workspaceId: 'acme' });
    // A load either knows the workspace or does not yet (a signing link, a job); it is never
    // given another one.
    for (const call of calls.filter((c) => c.method === 'load')) {
      expect([undefined, 'acme']).toContain(call.workspaceId);
    }
  });
});
