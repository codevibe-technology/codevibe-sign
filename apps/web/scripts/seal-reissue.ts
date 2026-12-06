import { chmodSync, chownSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { reissueSealCertificate } from '@codevibe_technology/sign-pdf';

/**
 * Issues a new certificate for the seal key this install already has, with the profile of a
 * seal and nothing wider: CA:FALSE, key usage digitalSignature and nonRepudiation, extended
 * key usage documentSigning. The key is not changed.
 *
 * It writes the new PKCS#12 file next to the old one and prints the new fingerprint. It
 * changes nothing else: not the old file, not `.env`, not the running app. The operator
 * swaps the files and restarts when ready (deploy/README.md, "Reissue the seal certificate").
 */

// Bundled into ops/seal-reissue.mjs for the Docker image, where it is run with plain node.
const command = import.meta.url.endsWith('.mjs')
  ? 'node ops/seal-reissue.mjs'
  : 'pnpm --filter web seal:reissue';

const usage = `Usage: ${command} <path to the current seal .p12> [--days <1 to 3650>]

Reads the passphrase from SEAL_PASSPHRASE. Writes <name>.reissued-<date>.p12 next to the
current file, with the same key, the same passphrase and a new certificate (CA:FALSE,
digitalSignature and nonRepudiation, documentSigning only). Prints the new SHA-256
fingerprint. Changes nothing else.`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const daysAt = args.indexOf('--days');
const days = daysAt === -1 ? 1095 : Number(args[daysAt + 1]);
const paths = args.filter(
  (_, index) => daysAt === -1 || (index !== daysAt && index !== daysAt + 1),
);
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
if (existsSync(target)) {
  fail(`${target} already exists. Move it away first; nothing is overwritten.`);
}

const group = (hex: string) => (hex.toUpperCase().match(/.{4}/g) ?? []).join(' ');

try {
  const made = reissueSealCertificate({
    p12: new Uint8Array(readFileSync(source)),
    passphrase,
    days,
    now,
  });
  // Created for its owner only, and never over an existing file.
  writeFileSync(target, made.p12, { mode: 0o400, flag: 'wx' });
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
  const previous = JSON.stringify([{ pem: made.previous.pem.trim(), until: now.toISOString() }]);
  console.log(`New seal file:        ${target}`);
  console.log(`Valid until:          ${made.notAfter.toISOString().slice(0, 10)}`);
  console.log(`New SHA-256:          ${made.sha256}`);
  console.log(`                      ${group(made.sha256)}`);
  console.log(`Previous SHA-256:     ${made.previous.sha256}`);
  console.log('');
  console.log('Nothing else was changed. The app still seals with the current file.');
  console.log('Before the swap, keep the previous certificate trusted. Put this line in the file');
  console.log(
    'named by SEAL_PREVIOUS_CERTIFICATES_PATH (add the entry to the list if the file exists):',
  );
  console.log('');
  console.log(previous);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
