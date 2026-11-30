import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** Licences a package installed by `npm i codevibe-sign` may carry. Copyleft and source-available
 * licences (AGPL, GPL, Elastic-2.0, BUSL and the like) are not on it. */
const PERMISSIVE = new Set([
  'Apache-2.0',
  'MIT',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'Zlib',
]);

/** True when an SPDX expression grants a permissive licence: every term of an AND, at least one
 * side of an OR. */
function permissive(expression: string): boolean {
  const spdx = expression
    .trim()
    .replace(/^\((.*)\)$/, '$1')
    .trim();
  if (/\sOR\s/.test(spdx)) return spdx.split(/\s+OR\s+/).some(permissive);
  if (/\sAND\s/.test(spdx)) return spdx.split(/\s+AND\s+/).every(permissive);
  return PERMISSIVE.has(spdx);
}

interface Manifest {
  name: string;
  license?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

function readManifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;
}

function resolvePackage(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dirname(dir) === dir) return undefined;
  }
}

/** Every package `npm i codevibe-sign` installs, found through the workspace's node_modules. */
function installedPackages(root: string): Manifest[] {
  const seen = new Map<string, Manifest>();
  const visit = (dir: string, names: string[]) => {
    for (const name of names) {
      const found = resolvePackage(name, dir);
      if (!found) throw new Error(`${name} is not installed; run pnpm install`);
      if (seen.has(found)) continue;
      const manifest = readManifest(found);
      seen.set(found, manifest);
      visit(found, Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }));
    }
  };
  const self = readManifest(root);
  visit(root, Object.keys({ ...self.dependencies, ...self.optionalDependencies }));
  return [self, ...seen.values()];
}

describe('package entry points', () => {
  it('exposes the client, pdf and core from the root', async () => {
    const root = await import('codevibe-sign');
    for (const name of [
      'createSignClient',
      'createSignerClient',
      'verifyWebhook',
      'verify',
      'seal',
      'SignError',
      'createDevSeal',
    ]) {
      expect(typeof (root as Record<string, unknown>)[name], name).toBe('function');
    }
  });

  it('keeps each subpath to its own package', async () => {
    const client = await import('codevibe-sign/client');
    expect(typeof client.createSignClient).toBe('function');
    expect('createSignServer' in client).toBe(false);
    const pdf = await import('codevibe-sign/pdf');
    expect(typeof pdf.verify).toBe('function');
    const core = await import('codevibe-sign/core');
    expect(typeof core.verifyChain).toBe('function');
  });

  it('carries no server code, which is licensed separately', async () => {
    const root = await import('codevibe-sign');
    for (const name of ['createSignServer', 'startSignServer', 'memoryStore', 'configFromEnv']) {
      expect(name in root, name).toBe(false);
    }
    const manifest = await import('../package.json');
    expect(Object.keys(manifest.exports)).not.toContain('./server');
    const installed = { ...manifest.dependencies, ...manifest.peerDependencies };
    expect(Object.keys(installed)).not.toContain('@codevibe_technology/sign-server');
  });

  it('installs only Apache-2.0 code from Codevibe, and only permissive licences overall', () => {
    const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
    const packages = installedPackages(root);
    expect(packages.length).toBeGreaterThan(3);
    for (const manifest of packages) {
      const ours =
        manifest.name === 'codevibe-sign' || manifest.name.startsWith('@codevibe_technology/');
      if (ours) expect(manifest.license, manifest.name).toBe('Apache-2.0');
      expect(manifest.license, manifest.name).toBeTypeOf('string');
      expect(permissive(manifest.license ?? ''), `${manifest.name}: ${manifest.license}`).toBe(
        true,
      );
    }
    const names = packages.map((manifest) => manifest.name);
    expect(names).not.toContain('@codevibe_technology/sign-server');
  });

  it('treats copyleft and source-available licences as not permissive', () => {
    for (const licence of [
      'Elastic-2.0',
      'AGPL-3.0-only',
      'GPL-3.0-or-later',
      'BUSL-1.1',
      'SSPL-1.0',
    ]) {
      expect(permissive(licence), licence).toBe(false);
    }
    expect(permissive('(MIT AND Zlib)')).toBe(true);
    expect(permissive('(BSD-3-Clause OR GPL-2.0)')).toBe(true);
    expect(permissive('MIT AND Elastic-2.0')).toBe(false);
  });
});
