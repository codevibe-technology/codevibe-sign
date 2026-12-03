import { envProblems } from '../src/server/env-check';

// Bundled into ops/env-check.mjs for the Docker image. deploy/restart.sh runs it in a
// throwaway container before it replaces the running one, so a bad .env is caught while the
// site is still up:
//
//   docker compose run --rm --no-deps -T --entrypoint node web ops/env-check.mjs
//
// It prints which settings are wrong, by name only, and exits 3, so restart.sh can tell bad
// settings from a container that did not run at all. It never prints a value.
const problems = envProblems(process.env);
if (problems.length) {
  console.error('These settings are not valid:');
  for (const problem of problems) console.error(`  ${problem}`);
  process.exitCode = 3;
} else {
  console.log('Settings are valid.');
}
