import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import postgres from 'postgres';
import {
  decideSealVerification,
  grantSealCreditsByOperator,
  isSealDecision,
  listSealAccounts,
  SealAdminError,
  sealUsageByDay,
  setSealInternal,
} from '../src/server/seal/admin';

if (existsSync('.env.local')) process.loadEnvFile('.env.local');

// Bundled into ops/seal-admin.mjs for the Docker image, where it is run with plain node.
const command = import.meta.url.endsWith('.mjs')
  ? 'node ops/seal-admin.mjs'
  : 'pnpm --filter web seal:admin';

const USAGE = `Usage:
  ${command} list [pending|approved|rejected|suspended]
  ${command} approve <account> [note]
  ${command} reject <account> <note>
  ${command} suspend <account> <note>
  ${command} reinstate <account> [note]
  ${command} internal <account> on <name documents are sealed for> | off
  ${command} grant <account> <credits> [note]
  ${command} usage <account> [days]

<account> is an account id (acct_...), a workspace address or the owner's email address.
The name of who decided comes from SEAL_DECIDED_BY, or the user running this.`;

const [action, target, ...rest] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
if (!action || (action !== 'list' && !target)) {
  console.error(USAGE);
  process.exit(1);
}
if (!url) {
  console.error('Set DATABASE_URL to the database of the install.');
  process.exit(1);
}

const decidedBy = process.env.SEAL_DECIDED_BY?.trim() || `script:${userInfo().username}`;
const sql = postgres(url, { max: 1, onnotice: () => {} });
const note = rest.join(' ').trim() || null;

try {
  if (action === 'list') {
    const accounts = await listSealAccounts(sql, { status: target ?? null });
    if (accounts.length === 0) console.log('No accounts.');
    for (const a of accounts) {
      console.log(
        [
          a.accountId,
          a.internal ? 'internal' : a.status,
          a.organisationName,
          `${a.taxIdKind.toUpperCase()} ${a.taxId}`,
          `${a.contactName} <${a.contactEmail}>`,
          `owner ${a.owner ?? 'none'}`,
          `plan ${a.plan}`,
          `credits ${a.credits}`,
          `seals ${a.seals} (${a.seals30Days} in 30 days)`,
          `sent ${a.submittedAt.slice(0, 10)}`,
        ].join(' | '),
      );
    }
  } else if (isSealDecision(action)) {
    const done = await decideSealVerification(sql, {
      target: target!,
      decision: action,
      decidedBy,
      note,
    });
    console.log(`Account ${done.accountId}: ${done.from} -> ${done.to}, recorded by ${decidedBy}.`);
  } else if (action === 'internal') {
    const [state, ...name] = rest;
    if (state !== 'on' && state !== 'off') throw new SealAdminError('invalid', USAGE);
    const done = await setSealInternal(sql, {
      target: target!,
      internal: state === 'on',
      decidedBy,
      name: name.join(' '),
    });
    console.log(
      done.internal
        ? `Account ${done.accountId} is internal: verified, unlimited and never billed.`
        : `Account ${done.accountId} is no longer internal; its verification waits for review.`,
    );
  } else if (action === 'grant') {
    const [credits, ...why] = rest;
    const done = await grantSealCreditsByOperator(sql, {
      target: target!,
      credits: Number(credits),
      decidedBy,
      note: why.join(' ').trim() || null,
    });
    console.log(`Account ${done.accountId}: ${done.credits} seal credits added by ${decidedBy}.`);
  } else if (action === 'usage') {
    const report = await sealUsageByDay(sql, {
      target: target!,
      days: Number(rest[0] ?? 30) || 30,
    });
    console.log(`Account ${report.accountId}`);
    if (report.days.length === 0) console.log('No seals in this time.');
    for (const day of report.days) {
      console.log(`${day.day}  ${day.seals} seals, ${day.billed} billed`);
    }
  } else {
    console.error(USAGE);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await sql.end();
}
