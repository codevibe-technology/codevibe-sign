import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import config from '../tsup.ops.config';

const app = fileURLToPath(new URL('..', import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'sign-ops-'));

/** Runs a built operator command with plain node, the way the Docker image does. */
function run(file: string, args: string[] = [], extraEnv: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [join(out, file), ...args], {
    cwd: out,
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production', ...extraEnv },
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe('the operator commands bundled for the Docker image', () => {
  beforeAll(async () => {
    const options = Array.isArray(config) ? config[0] : config;
    if (!options || typeof options === 'function') throw new Error('Expected one tsup config');
    const entry = options.entry as Record<string, string>;
    await build({
      ...options,
      entry: Object.fromEntries(
        Object.entries(entry).map(([name, path]) => [name, join(app, path)]),
      ),
      outDir: out,
      silent: true,
    });
  }, 120_000);

  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('runs plan-set under plain node and prints its usage without arguments', () => {
    const { status, output } = run('plan-set.mjs');
    expect(status).toBe(1);
    expect(output).toContain('Usage:');
    expect(output).not.toContain('Client Component');
  });

  it('runs seal-admin under plain node and prints its usage without arguments', () => {
    const { status, output } = run('seal-admin.mjs');
    expect(status).toBe(1);
    expect(output).toContain('node ops/seal-admin.mjs approve <account>');
    expect(output).not.toContain('Client Component');
  });

  it('runs seal-reissue under plain node: a new certificate beside the old file, nothing else', async () => {
    const { createDevSeal, sealCertificate } = await import('@codevibe_technology/sign-pdf');
    const { readdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const usage = run('seal-reissue.mjs');
    expect(usage.status).toBe(1);
    expect(usage.output).toContain('node ops/seal-reissue.mjs <path to the current seal .p12>');

    const seal = createDevSeal({
      commonName: 'Codevibe Sign',
      passphrase: 'an ops test passphrase',
    });
    const source = join(out, 'seal.p12');
    writeFileSync(source, seal.p12);
    const before = readFileSync(source);

    const noPassphrase = run('seal-reissue.mjs', [source]);
    expect(noPassphrase.status).toBe(1);
    expect(noPassphrase.output).toContain('SEAL_PASSPHRASE');

    const made = run('seal-reissue.mjs', [source], { SEAL_PASSPHRASE: seal.passphrase });
    expect(made.status).toBe(0);
    // The passphrase and the key are never printed.
    expect(made.output).not.toContain(seal.passphrase);
    expect(made.output).not.toContain('PRIVATE KEY');
    // The old file is untouched and the new one is next to it.
    expect(readFileSync(source).equals(before)).toBe(true);
    const created = readdirSync(out).filter((name) => /^seal\.reissued-\d{8}\.p12$/.test(name));
    expect(created).toHaveLength(1);
    const reissued = sealCertificate({
      p12: new Uint8Array(readFileSync(join(out, created[0]!))),
      passphrase: seal.passphrase,
    });
    expect(reissued.sha256).not.toBe(seal.sha256);
    expect(made.output).toContain(`New SHA-256:          ${reissued.sha256}`);
    expect(made.output).toContain(`Previous SHA-256:     ${seal.sha256}`);
    // The list of previous certificates is written beside it and printed in full.
    const lists = readdirSync(out).filter((name) => /^seal\.previous-\d{8}\.json$/.test(name));
    expect(lists).toHaveLength(1);
    const first = JSON.parse(readFileSync(join(out, lists[0]!), 'utf8')) as {
      pem: string;
      until: string;
    }[];
    expect(first).toHaveLength(1);
    expect(first[0]!.pem.trim()).toBe(seal.certificatePem.trim());
    const line = made.output.split('\n').find((text) => text.startsWith('[{"pem"'));
    expect(JSON.parse(line!)).toEqual(first);
    // The instruction about "until" is the last thing printed, set apart.
    const tail = made.output.trimEnd().split('\n').slice(-12).join('\n');
    expect(tail).toContain('BEFORE YOU SWAP THE FILES: set "until" to the time of the swap.');
    expect(tail).toContain(`"until": "${first[0]!.until}"`);
    expect(made.output.trimEnd().endsWith('='.repeat(76))).toBe(true);

    // Nothing is overwritten on a second run.
    const again = run('seal-reissue.mjs', [source], { SEAL_PASSPHRASE: seal.passphrase });
    expect(again.status).toBe(1);
    expect(again.output).toContain('already exists');
  });

  it('leaves nothing behind when the new seal file cannot be written', async () => {
    const { createDevSeal } = await import('@codevibe_technology/sign-pdf');
    const { mkdirSync, readdirSync, symlinkSync, writeFileSync } = await import('node:fs');
    const dir = join(out, 'failed-reissue');
    mkdirSync(dir);
    const seal = createDevSeal({ commonName: 'Codevibe Sign', passphrase: 'third passphrase' });
    const source = join(dir, 'seal.p12');
    writeFileSync(source, seal.p12);
    // A link to nowhere where the new file would go: it is not seen as an existing file, and
    // writing to it fails. The list is written first, so it has to be taken away again.
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    symlinkSync(join(dir, 'nowhere', 'file'), join(dir, `seal.reissued-${stamp}.p12`));
    const failed = run('seal-reissue.mjs', [source], { SEAL_PASSPHRASE: seal.passphrase });
    expect(failed.status).toBe(1);
    expect(failed.output).toContain('Nothing was written');
    expect(failed.output).not.toContain('BEFORE YOU SWAP');
    expect(readdirSync(dir).filter((name) => name.includes('previous'))).toEqual([]);
  });

  it('keeps every earlier previous certificate when the seal is reissued again', async () => {
    const { createDevSeal } = await import('@codevibe_technology/sign-pdf');
    const { mkdirSync, readdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const dir = join(out, 'second-reissue');
    mkdirSync(dir);
    const seal = createDevSeal({ commonName: 'Codevibe Sign', passphrase: 'second passphrase' });
    const earlier = createDevSeal({ commonName: 'Codevibe Sign', passphrase: 'x' });
    const source = join(dir, 'seal.p12');
    writeFileSync(source, seal.p12);
    const existing = join(dir, 'seal-previous.json');
    const entries = [{ pem: earlier.certificatePem.trim(), until: '2025-03-01T10:00:00.000Z' }];
    writeFileSync(existing, JSON.stringify(entries));
    const env = { SEAL_PASSPHRASE: seal.passphrase };

    // A list that is named but missing or broken stops the run before anything is written.
    for (const [bad, message] of [
      [{ SEAL_PREVIOUS_CERTIFICATES_PATH: join(dir, 'missing.json') }, 'cannot read'],
      [{ SEAL_PREVIOUS_CERTIFICATES_PATH: source }, 'cannot be used'],
    ] as const) {
      const refused = run('seal-reissue.mjs', [source], { ...env, ...bad });
      expect(refused.status).toBe(1);
      expect(refused.output).toContain(message);
      expect(readdirSync(dir).sort()).toEqual(['seal-previous.json', 'seal.p12']);
    }

    // The list of the running install is found through its setting; --previous names it too.
    const made = run('seal-reissue.mjs', [source], {
      ...env,
      SEAL_PREVIOUS_CERTIFICATES_PATH: existing,
    });
    expect(made.status).toBe(0);
    // The existing list is not touched.
    expect(JSON.parse(readFileSync(existing, 'utf8'))).toEqual(entries);
    const written = readdirSync(dir).find((name) => /^seal\.previous-\d{8}\.json$/.test(name))!;
    const merged = JSON.parse(readFileSync(join(dir, written), 'utf8')) as {
      pem: string;
      until: string;
    }[];
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual(entries[0]);
    expect(merged[1]!.pem.trim()).toBe(seal.certificatePem.trim());
    expect(made.output).toContain('2 in all');
    const line = made.output.split('\n').find((text) => text.startsWith('[{"pem"'));
    expect(JSON.parse(line!)).toEqual(merged);

    const other = join(out, 'second-reissue-flag');
    mkdirSync(other);
    writeFileSync(join(other, 'seal.p12'), seal.p12);
    const flagged = run('seal-reissue.mjs', [join(other, 'seal.p12'), '--previous', existing], env);
    expect(flagged.status).toBe(0);
    expect(flagged.output).toContain('2 in all');
  });

  it('runs migrate under plain node and asks for the database', () => {
    const { status, output } = run('migrate.mjs');
    expect(status).toBe(1);
    expect(output).toContain('Set DATABASE_URL');
    expect(output).not.toContain('Client Component');
  });

  it('runs env-check under plain node and names bad settings without their values', () => {
    const bad = run('env-check.mjs', [], {
      DATABASE_URL: 'postgres://sign:pw@db:5432/sign',
      AUTH_SECRET: 'tooshort-but-secret',
      GOOGLE_CLIENT_SECRET: 'GOCSPX-hiddenvalue ',
    });
    expect(bad.status).toBe(3);
    expect(bad.output).toContain('AUTH_SECRET');
    expect(bad.output).toContain('GOOGLE_CLIENT_SECRET: ends with a space');
    expect(bad.output).not.toContain('tooshort-but-secret');
    expect(bad.output).not.toContain('hiddenvalue');
    expect(bad.output).not.toContain('Client Component');

    const good = run('env-check.mjs', [], {
      DATABASE_URL: 'postgres://sign:pw@db:5432/sign',
      AUTH_SECRET: 'a'.repeat(40),
    });
    expect(good.output).toContain('Settings are valid.');
    expect(good.status).toBe(0);
  });
});
