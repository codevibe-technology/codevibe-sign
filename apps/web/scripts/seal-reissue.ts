import { X509Certificate, createHash } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { reissueSealCertificate } from '@codevibe_technology/sign-pdf';

/**
 * Issues a new certificate for the seal key this install already has, with the profile of a
 * seal and nothing wider: CA:FALSE, key usage digitalSignature and nonRepudiation, extended
 * key usage documentSigning. The key is not changed.
 *
 * It writes the new PKCS#12 file next to the old one and prints the new fingerprint. Beside
 * it, it writes the full list of previous certificates: every entry of the list the install
 * already has, and the certificate that is being replaced. It changes nothing else: not the
 * old file, not the existing list, not `.env`, not the running app. The operator swaps the
 * files and restarts when ready (deploy/README.md, "Reissue the seal certificate").
 */

// Bundled into ops/seal-reissue.mjs for the Docker image, where it is run with plain node.
const command = import.meta.url.endsWith('.mjs')
  ? 'node ops/seal-reissue.mjs'
  : 'pnpm --filter web seal:reissue';

const usage = `Usage: ${command} <path to the current seal .p12> [--days <1 to 3650>] [--previous <file>]

Reads the passphrase from SEAL_PASSPHRASE. Writes <name>.reissued-<date>.p12 next to the
current file, with the same key, the same passphrase and a new certificate (CA:FALSE,
digitalSignature and nonRepudiation, documentSigning only). Prints the new SHA-256
fingerprint.

Also writes <name>.previous-<date>.json next to it: the list of previous certificates to
trust after the swap. It holds every entry of the list this install has now (--previous, or
the file named by SEAL_PREVIOUS_CERTIFICATES_PATH) and the certificate being replaced.
Changes nothing else, and never writes over a file.`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const options = new Map<string, string>();
const paths: string[] = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]!;
  if (arg === '--days' || arg === '--previous') {
    const value = args[index + 1];
    if (value === undefined) fail(usage);
    options.set(arg, value);
    index += 1;
  } else {
    paths.push(arg);
  }
}
const days = options.has('--days') ? Number(options.get('--days')) : 1095;
const source = paths[0];
if (!source || paths.length !== 1 || source.startsWith('-')) fail(usage);
if (!Number.isInteger(days) || days < 1 || days > 3650) {
  fail('--days must be a whole number from 1 to 3650.');
}
if (!existsSync(source))
  fail(`There is no file at ${source}. Give the path of the current seal .p12.`);
const passphrase = process.env.SEAL_PASSPHRASE;
if (passphrase === undefined) {
  fail(
    'Set SEAL_PASSPHRASE to the passphrase of the seal file. It is read from the environment so it is never on the command line.',
  );
}

const now = new Date();
const stamp = now.toISOString().slice(0, 10).replace(/-/g, '');
const target = join(
  dirname(source),
  `${basename(source).replace(/\.(p12|pfx)$/i, '')}.reissued-${stamp}.p12`,
);
const listTarget = target.replace(/\.reissued-(\d{8})\.p12$/, '.previous-$1.json');
for (const path of [target, listTarget]) {
  if (existsSync(path)) {
    fail(`${path} already exists. Move it away first; nothing is overwritten.`);
  }
}

interface Previous {
  pem: string;
  until: string;
}

const fingerprint = (pem: string) =>
  createHash('sha256').update(new X509Certificate(pem).raw).digest('hex');

/**
 * The list of previous certificates this install trusts now. A list that is named but cannot
 * be read stops the run: writing a new list without its entries would quietly end the trust
 * in every file sealed with them.
 */
function currentList(): { path: string | null; entries: Previous[] } {
  const path = options.get('--previous') ?? process.env.SEAL_PREVIOUS_CERTIFICATES_PATH ?? null;
  if (!path) return { path: null, entries: [] };
  if (!existsSync(path)) {
    if (options.has('--previous')) {
      fail(`There is no file at ${path}. Leave --previous out if there is no list yet.`);
    }
    fail(
      `SEAL_PREVIOUS_CERTIFICATES_PATH names ${path}, which this command cannot read. Mount the file, or pass it with --previous <file>, so its entries are kept.`,
    );
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('it is not a JSON list');
    const entries = parsed.map((entry: unknown, index) => {
      const { pem, until } = (entry ?? {}) as { pem?: unknown; until?: unknown };
      if (typeof pem !== 'string' || typeof until !== 'string' || Number.isNaN(Date.parse(until))) {
        throw new Error(`entry ${index + 1} needs "pem" and an ISO time in "until"`);
      }
      fingerprint(pem);
      return { pem: pem.trim(), until };
    });
    return { path, entries };
  } catch (err) {
    fail(
      `The list of previous certificates at ${path} cannot be used: ${err instanceof Error ? err.message : String(err)}. Fix it first; nothing was written.`,
    );
  }
}

const group = (hex: string) => (hex.toUpperCase().match(/.{4}/g) ?? []).join(' ');

try {
  const current = currentList();
  const made = reissueSealCertificate({
    p12: new Uint8Array(readFileSync(source)),
    passphrase,
    days,
    now,
  });
  // Every entry the install has now is kept as it is; the certificate being replaced is
  // added once, at the end.
  const replaced = { pem: made.previous.pem.trim(), until: now.toISOString() };
  const merged = [
    ...current.entries.filter((entry) => fingerprint(entry.pem) !== made.previous.sha256),
    replaced,
  ];
  const list = JSON.stringify(merged);
  // The list first: if it cannot be written, no new seal file is left behind without the
  // list that keeps the old certificate trusted. Never over an existing file.
  writeFileSync(listTarget, `${list}\n`, { mode: 0o444, flag: 'wx' });
  try {
    // Created for its owner only, and never over an existing file.
    writeFileSync(target, made.p12, { mode: 0o400, flag: 'wx' });
  } catch (err) {
    // Nothing of a run that failed stays: the list this run wrote is taken away again, and
    // so is a seal file this run began to write. A file that was already there (EEXIST)
    // is not this run's, and is left alone.
    rmSync(listTarget, { force: true });
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(target, { force: true });
    throw new Error(
      `Could not write ${target}: ${err instanceof Error ? err.message : String(err)}. Nothing was written.`,
      { cause: err },
    );
  }
  try {
    // The same owner as the current file, so the app can read it once it is swapped in.
    const { uid, gid } = statSync(source);
    chownSync(target, uid, gid);
    chmodSync(target, 0o400);
  } catch {
    console.error(
      `Could not give ${target} the owner of ${source}. Set it by hand before the swap.`,
    );
  }
  console.log(`New seal file:        ${target}`);
  console.log(`Valid until:          ${made.notAfter.toISOString().slice(0, 10)}`);
  console.log(`New SHA-256:          ${made.sha256}`);
  console.log(`                      ${group(made.sha256)}`);
  console.log(`Previous SHA-256:     ${made.previous.sha256}`);
  console.log(`Previous list:        ${listTarget}`);
  console.log('');
  console.log('Nothing else was changed. The app still seals with the current file.');
  console.log(
    current.path
      ? `The previous list holds the ${current.entries.length} ${current.entries.length === 1 ? 'entry' : 'entries'} of ${current.path} and the certificate being replaced: ${merged.length} in all.`
      : 'There was no list of previous certificates; the new one holds the certificate being replaced.',
  );
  console.log('The full list, as written:');
  console.log('');
  console.log(list);
  console.log('');
  // Last and set apart, so it is what the operator reads before the swap.
  const bar = '='.repeat(76);
  console.log(bar);
  console.log('BEFORE YOU SWAP THE FILES: set "until" to the time of the swap.');
  console.log('');
  console.log(`  File:   ${listTarget}`);
  console.log('  Entry:  the last one in the list');
  console.log(`  Now:    "until": "${replaced.until}"  (the time of this run)`);
  console.log('  Set:    "until": "<the time you swap the files, as an ISO time in UTC>"');
  console.log('');
  console.log('"until" is the time the old certificate was last used. If it is earlier than');
  console.log('the swap, files sealed between this run and the swap are dated after it.');
  console.log(bar);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
