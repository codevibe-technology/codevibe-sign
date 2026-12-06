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
    // The line for SEAL_PREVIOUS_CERTIFICATES_PATH holds the old certificate.
    const line = made.output.split('\n').find((text) => text.startsWith('[{"pem"'));
    expect(JSON.parse(line!)[0].pem.trim()).toBe(seal.certificatePem.trim());

    // Nothing is overwritten on a second run.
    const again = run('seal-reissue.mjs', [source], { SEAL_PASSPHRASE: seal.passphrase });
    expect(again.status).toBe(1);
    expect(again.output).toContain('already exists');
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
