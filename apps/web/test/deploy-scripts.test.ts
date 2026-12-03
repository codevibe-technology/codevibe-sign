import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// deploy/set-secret.sh and deploy/restart.sh, run with the system sh against a temporary
// install. restart.sh gets a fake `docker` on PATH, so nothing here needs Docker.
const deploy = fileURLToPath(new URL('../../../deploy/', import.meta.url));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sign-deploy-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const ORIGINAL = "SIGN_HOST=sign.example.com\nAUTH_SECRET='" + 'a'.repeat(40) + "'\n";

/** Lists the files of a folder whose names start with `prefix`. */
const filesLike = (folder: string, prefix: string) =>
  readdirSync(folder)
    .filter((file) => file.startsWith(prefix))
    .sort();

describe('deploy/set-secret.sh', () => {
  let envFile: string;
  beforeEach(() => {
    envFile = join(root, '.env');
    writeFileSync(envFile, ORIGINAL, { mode: 0o600 });
  });

  function setSecret(args: string[], input: string, file = envFile) {
    const result = spawnSync('sh', [join(deploy, 'set-secret.sh'), ...args], {
      input,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', NODE_ENV: 'test', ENV_FILE: file },
      encoding: 'utf8',
    });
    return { status: result.status, output: result.stdout + result.stderr };
  }

  const unchanged = () => {
    expect(readFileSync(envFile, 'utf8')).toBe(ORIGINAL);
    expect(filesLike(root, '.env.')).toEqual([]);
  };

  it('writes a good value in single quotes and keeps a backup', () => {
    const value = 'rzp-secret_ABC123$xyz';
    const { status, output } = setSecret(['RAZORPAY_KEY_SECRET'], `${value}\n`);
    expect(status).toBe(0);
    expect(output.trim()).toBe('RAZORPAY_KEY_SECRET set');
    expect(readFileSync(envFile, 'utf8')).toBe(`${ORIGINAL}RAZORPAY_KEY_SECRET='${value}'\n`);
    const backups = filesLike(root, '.env.bak-');
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(root, backups[0]!), 'utf8')).toBe(ORIGINAL);
  });

  it('replaces an existing value', () => {
    const { status } = setSecret(['SIGN_HOST'], 'sign.other.example\n');
    expect(status).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toBe(
      "AUTH_SECRET='" + 'a'.repeat(40) + "'\nSIGN_HOST='sign.other.example'\n",
    );
  });

  it('strips one trailing carriage return', () => {
    const { status } = setSecret(['RAZORPAY_KEY_SECRET'], 'windows-paste\r\n');
    expect(status).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toContain("RAZORPAY_KEY_SECRET='windows-paste'\n");
  });

  it.each([
    ['empty', '\n', 'is empty'],
    ['a space at the end', 'GOCSPX-secretvalue \n', 'has a space at the end'],
    ['a space at the start', ' GOCSPX-secretvalue\n', 'has a space at the start'],
    ['a tab at the end', 'GOCSPX-secretvalue\t\n', 'has a tab at the end'],
    ['single quotes around it', "'GOCSPX-secretvalue'\n", 'is wrapped in quotes'],
    ['double quotes around it', '"GOCSPX-secretvalue"\n', 'is wrapped in quotes'],
    ['two lines', 'GOCSPX-secretvalue\nsecond-line-secret\n', 'has more than one line'],
    ['a control character', 'GOCSPX-secret\u0007value\n', 'contains a control character'],
    ['a carriage return inside', 'GOCSPX-secret\rvalue\n', 'contains a control character'],
  ])('refuses a value with %s, even with --yes, and writes nothing', (_, input, message) => {
    const { status, output } = setSecret(['--yes', 'GOOGLE_CLIENT_SECRET'], input);
    expect(status).toBe(1);
    expect(output).toContain(`GOOGLE_CLIENT_SECRET was not changed: the value ${message}`);
    expect(output).not.toContain('secretvalue');
    expect(output).not.toContain('second-line');
    unchanged();
  });

  it('asks for --yes before writing a value with a space or a quote inside', () => {
    const value = `my pass"word`;
    const refused = setSecret(['SEAL_PASSPHRASE'], `${value}\n`);
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('it has a space or tab inside');
    expect(refused.output).toContain('it has a quote character inside');
    expect(refused.output).toContain('run again with --yes');
    expect(refused.output).not.toContain('pass');
    unchanged();

    const accepted = setSecret(['--yes', 'SEAL_PASSPHRASE'], `${value}\n`);
    expect(accepted.status).toBe(0);
    expect(accepted.output).not.toContain('pass');
    expect(readFileSync(envFile, 'utf8')).toContain(`SEAL_PASSPHRASE='${value}'\n`);
  });

  it('writes a value holding a single quote in double quotes, escaped for Compose', () => {
    const { status } = setSecret(['--yes', 'SEAL_PASSPHRASE'], `it's "$5" \\ok\n`);
    expect(status).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toContain(`SEAL_PASSPHRASE="it's \\"\\$5\\" \\\\ok"\n`);
  });

  it.each([
    ['GOOGLE_CLIENT_ID', '1234567890-abc123def.apps.googleusercontent.com', 'GOCSPX-abc'],
    ['GOOGLE_CLIENT_SECRET', 'GOCSPX-Ab_c-123', '1234-abc.apps.googleusercontent.com'],
    ['RAZORPAY_KEY_ID', 'rzp_live_AbC123', 'rzp_prod_AbC123'],
    ['LEEGALITY_BASE_URL', 'https://app1.leegality.com/api', 'app1.leegality.com/api'],
    ['DATABASE_URL', 'postgresql://u:p@db:5432/sign', 'mysql://u:p@db/sign'],
    ['AUTH_SECRET', 'b'.repeat(32), 'b'.repeat(31)],
    ['BILLING_LIVE', 'TRUE', 'maybe'],
    ['SESSION_MAX_HOURS', '12', '12h'],
    ['SIGN_HOST', 'sign.example.com', 'https://sign.example.com'],
  ])('checks the shape of %s', (name, good, bad) => {
    const refused = setSecret([name], `${bad}\n`);
    expect(refused.status).toBe(1);
    expect(refused.output).toContain(`Check the value for ${name}:`);
    expect(refused.output).not.toContain(bad);
    unchanged();

    const overridden = setSecret(['--yes', name], `${bad}\n`);
    expect(overridden.status).toBe(0);

    const written = setSecret([name], `${good}\n`);
    expect(written.status).toBe(0);
    expect(written.output.trim()).toBe(`${name} set`);
    expect(readFileSync(envFile, 'utf8')).toContain(`${name}='${good}'\n`);
  });

  it('removes a variable with --unset and keeps a backup', () => {
    const { status, output } = setSecret(['--unset', 'SIGN_HOST'], '');
    expect(status).toBe(0);
    expect(output.trim()).toBe('SIGN_HOST removed');
    expect(readFileSync(envFile, 'utf8')).toBe("AUTH_SECRET='" + 'a'.repeat(40) + "'\n");
    expect(filesLike(root, '.env.bak-')).toHaveLength(1);
  });

  it('writes the real file behind a linked .env and never replaces a backup', () => {
    const release = join(root, 'release');
    mkdirSync(release);
    const link = join(release, '.env');
    symlinkSync(envFile, link);
    expect(setSecret(['RAZORPAY_KEY_SECRET'], 'one\n', link).status).toBe(0);
    expect(setSecret(['RAZORPAY_KEY_SECRET'], 'two\n', link).status).toBe(0);
    expect(readFileSync(envFile, 'utf8')).toContain("RAZORPAY_KEY_SECRET='two'\n");
    expect(filesLike(root, '.env.bak-')).toHaveLength(2);
    expect(filesLike(release, '.env.')).toEqual([]);
  });
});

describe('deploy/restart.sh', () => {
  let release: string;
  let shared: string;
  let envFile: string;
  let log: string;

  // A fake docker. `compose run` (the settings check) fails when .env has INVALID=; a
  // container created from a .env with BROKEN= reports unhealthy, any other one healthy.
  const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
case $1 in
  compose)
    case $2 in
      config) exit "\${FAKE_CONFIG_STATUS:-0}" ;;
      run)
        if grep -q '^INVALID=' .env; then
          echo 'These settings are not valid:' >&2
          echo '  AUTH_SECRET: AUTH_SECRET must be at least 32 characters' >&2
          exit 3
        fi
        exit "\${FAKE_CHECK_STATUS:-0}" ;;
      up)
        if grep -q '^BROKEN=' .env; then echo unhealthy; else echo healthy; fi > "$FAKE_STATE"
        exit 0 ;;
      ps) echo container-1 ;;
    esac ;;
  inspect) echo "running 0 $(cat "$FAKE_STATE")" ;;
esac
`;

  beforeEach(() => {
    release = join(root, 'release');
    shared = join(root, 'shared');
    const bin = join(root, 'bin');
    for (const dir of [release, shared, bin]) mkdirSync(dir);
    copyFileSync(join(deploy, 'restart.sh'), join(release, 'restart.sh'));
    writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
    chmodSync(join(bin, 'docker'), 0o755);
    envFile = join(shared, '.env');
    symlinkSync(envFile, join(release, '.env'));
    log = join(root, 'docker.log');
  });

  function restart(args: string[] = [], extra: Record<string, string> = {}) {
    const result = spawnSync('sh', [join(release, 'restart.sh'), ...args], {
      env: {
        PATH: `${join(root, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        NODE_ENV: 'test',
        FAKE_DOCKER_LOG: log,
        FAKE_STATE: join(root, 'state'),
        RESTART_TRIES: '3',
        RESTART_PAUSE: '0',
        ...extra,
      },
      encoding: 'utf8',
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      ups: calls.filter((call) => call.startsWith('compose up')).length,
      calls,
    };
  }

  const GOOD = "AUTH_SECRET='" + 'a'.repeat(40) + "'\nGOOGLE_CLIENT_SECRET='GOCSPX-good'\n";
  const BAD =
    "AUTH_SECRET='" + 'a'.repeat(40) + "'\nBROKEN=1\nGOOGLE_CLIENT_SECRET='GOCSPX-new-hidden'\n";

  it('checks the settings, recreates and waits until healthy', () => {
    writeFileSync(envFile, GOOD);
    const { status, output, ups, calls } = restart();
    expect(status).toBe(0);
    expect(ups).toBe(1);
    expect(output).toContain('web is healthy');
    expect(calls[0]).toBe('compose config -q');
    expect(calls[1]).toMatch(
      /^compose run --rm --no-deps -T --label traefik.enable=false --entrypoint sh web -c /,
    );
    expect(calls[1]).toContain('ops/env-check.mjs');
    expect(filesLike(shared, '.env.rejected-')).toEqual([]);
  });

  it('does not touch the running container when a setting is wrong', () => {
    writeFileSync(envFile, `${GOOD}INVALID=1\n`);
    const { status, output, ups } = restart();
    expect(status).toBe(1);
    expect(ups).toBe(0);
    expect(output).toContain('AUTH_SECRET: AUTH_SECRET must be at least 32 characters');
    expect(output).toContain('Not restarting');
    expect(output).toContain('still running');
  });

  it('does not touch the running container when compose cannot read .env', () => {
    writeFileSync(envFile, GOOD);
    const { status, output, ups } = restart([], { FAKE_CONFIG_STATUS: '1' });
    expect(status).toBe(1);
    expect(ups).toBe(0);
    expect(output).toContain('docker compose cannot read .env');
  });

  it('does not restart when the settings check cannot run at all', () => {
    writeFileSync(envFile, GOOD);
    const { status, output, ups } = restart([], { FAKE_CHECK_STATUS: '125' });
    expect(status).toBe(1);
    expect(ups).toBe(0);
    expect(output).toContain('could not run (exit status 125)');
  });

  it('carries on with an image older than the settings check', () => {
    writeFileSync(envFile, GOOD);
    const { status, output, ups } = restart([], { FAKE_CHECK_STATUS: '78' });
    expect(status).toBe(0);
    expect(ups).toBe(1);
    expect(output).toContain('no settings check');
  });

  it('rolls back to the newest backup when the app does not become healthy', () => {
    writeFileSync(join(shared, '.env.bak-20261129T080000Z'), `${GOOD}OLDEST=1\n`);
    writeFileSync(join(shared, '.env.bak-20261130T090000Z'), GOOD);
    writeFileSync(envFile, BAD);
    const { status, output, ups } = restart();
    expect(status).toBe(1);
    expect(ups).toBe(2);
    expect(readFileSync(envFile, 'utf8')).toBe(GOOD);
    const rejected = filesLike(shared, '.env.rejected-');
    expect(rejected).toHaveLength(1);
    expect(readFileSync(join(shared, rejected[0]!), 'utf8')).toBe(BAD);
    expect(filesLike(shared, '.env.bak-')).toEqual([
      '.env.bak-20261129T080000Z',
      '.env.bak-20261130T090000Z',
    ]);
    expect(output).toContain('ROLLED BACK');
    expect(output).toContain(rejected[0]);
    expect(output).not.toContain('GOCSPX-new-hidden');
    expect(filesLike(release, '.env.')).toEqual([]);
  });

  it('says so when the rollback does not help either', () => {
    writeFileSync(join(shared, '.env.bak-20261130T090000Z'), `${BAD}OTHER=1\n`);
    writeFileSync(envFile, BAD);
    const { status, output, ups } = restart();
    expect(status).toBe(1);
    expect(ups).toBe(2);
    expect(output).toContain('still not healthy after rolling back');
    expect(filesLike(shared, '.env.rejected-')).toHaveLength(1);
  });

  it('leaves .env alone when there is no backup, or the backup is the same', () => {
    writeFileSync(envFile, BAD);
    const none = restart();
    expect(none.status).toBe(1);
    expect(none.output).toContain('no .env.bak-*');
    expect(readFileSync(envFile, 'utf8')).toBe(BAD);

    writeFileSync(join(shared, '.env.bak-20261130T090000Z'), BAD);
    const same = restart();
    expect(same.status).toBe(1);
    expect(same.output).toContain('.env is not the cause');
    expect(filesLike(shared, '.env.rejected-')).toEqual([]);
  });

  it('does not roll back with --no-rollback', () => {
    writeFileSync(join(shared, '.env.bak-20261130T090000Z'), GOOD);
    writeFileSync(envFile, BAD);
    const { status, ups } = restart(['--no-rollback']);
    expect(status).toBe(1);
    expect(ups).toBe(1);
    expect(readFileSync(envFile, 'utf8')).toBe(BAD);
  });
});
