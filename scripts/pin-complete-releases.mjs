// Prepares the compatibility test, which regenerates `yarn.lock` from
// scratch. Yarn applies `npmMinimalAgeGate` to each package on its own, so
// it can pick a release whose exactly pinned platform binaries (optional
// dependencies such as `@anthropic-ai/claude-agent-sdk-win32-arm64`) were
// published later and are still inside the age gate. The install then fails
// with YN0016 because no other version satisfies the exact pin.
//
// For every lockfile entry that pins optional dependencies to exact versions,
// this script finds the newest release in the same range where the package
// and all of its pinned optional dependencies pass the age gate. When that
// differs from what Yarn would pick, it adds a temporary `resolutions` entry
// to `package.json`. The age gate itself is not relaxed.

import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import semver from 'semver';

const REGISTRY = 'https://registry.npmjs.org';

// npm package names: an optional `@scope/` and a name, both lowercase
// URL-safe characters with no further slashes.
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;

/**
 * Reads a Yarn configuration value.
 *
 * @param {string} name - Setting name.
 * @returns {Promise<unknown>} The parsed value.
 */
async function yarnConfig(name) {
  const { stdout } = await promisify(execFile)('yarn', [
    'config',
    'get',
    name,
    '--json',
  ]);
  return JSON.parse(stdout);
}

/**
 * Converts a glob such as `@metamask/*` into a regular expression.
 *
 * @param {string} pattern - Glob pattern.
 * @returns {RegExp} The matching expression.
 */
function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/gu, '.*')}$`, 'u');
}

/**
 * Finds lockfile entries with optional dependencies. Exact pins are checked
 * later against the registry.
 *
 * @param {string} lockfile - Contents of `yarn.lock`.
 * @returns {{ name: string, ranges: string[] }[]} Packages and the npm
 * ranges they are requested with.
 */
function findPackagesWithOptionalDependencies(lockfile) {
  const packages = [];
  for (const block of lockfile.split(/\n\n/u)) {
    const [header] = block.split('\n');
    if (
      !header?.endsWith(':') ||
      header.startsWith('__metadata') ||
      !/^ {2}dependenciesMeta:$/mu.test(block)
    ) {
      continue;
    }
    const ranges = [];
    let name;
    for (const descriptor of header.slice(0, -1).split(', ')) {
      const match = /^"?(@?[^@"]+)@npm:([^"]+)"?$/u.exec(descriptor);
      if (match) {
        name = match[1];
        ranges.push(match[2]);
      }
    }
    if (name !== undefined) {
      packages.push({ name, ranges });
    }
  }
  return packages;
}

/**
 * Fetches a package document from the npm registry.
 *
 * @param {string} name - Package name read from `yarn.lock` or the registry.
 * @returns {Promise<any>} The package document.
 */
async function fetchPackument(name) {
  // The name comes from files and registry data, so validate it before it
  // becomes part of a URL: it must stay a single package path on the
  // registry, with no extra path segments, query, or fragment.
  if (!PACKAGE_NAME.test(name)) {
    throw new Error(`Refusing to fetch invalid package name: ${name}`);
  }
  const url = new URL(`/${encodeURIComponent(name)}`, REGISTRY);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch ${name}: HTTP ${response.status}`);
  }
  return response.json();
}

/**
 * Builds a checker for the configured age gate.
 *
 * @param {(name: string) => Promise<any>} getPackument - Registry lookup.
 * @returns {Promise<{ enabled: boolean, isPreapproved: (name: string) => boolean, passesGate: (name: string, version: string) => Promise<boolean> }>}
 * The age gate checker.
 */
async function createAgeGate(getPackument) {
  const gateMinutes = Number(await yarnConfig('npmMinimalAgeGate'));
  if (!Number.isFinite(gateMinutes)) {
    throw new Error('Unsupported npmMinimalAgeGate value.');
  }
  const cutoff = Date.now() - gateMinutes * 60_000;
  const preapproved = /** @type {string[]} */ (
    await yarnConfig('npmPreapprovedPackages')
  ).map(globToRegExp);

  /**
   * Whether a package skips the age gate.
   *
   * @param {string} name - Package name.
   * @returns {boolean} Whether it matches `npmPreapprovedPackages`.
   */
  function isPreapproved(name) {
    return preapproved.some((pattern) => pattern.test(name));
  }

  /**
   * Whether a version passes the age gate.
   *
   * @param {string} name - Package name.
   * @param {string} version - Exact version.
   * @returns {Promise<boolean>} Whether Yarn would accept it.
   */
  async function passesGate(name, version) {
    if (isPreapproved(name)) {
      return true;
    }
    const published = (await getPackument(name)).time?.[version];
    return published !== undefined && Date.parse(published) <= cutoff;
  }

  return { enabled: gateMinutes > 0, isPreapproved, passesGate };
}

/**
 * Finds the newest release in the requested ranges that Yarn would accept
 * together with all of its exactly pinned optional dependencies.
 *
 * @param {any} document - Package document.
 * @param {string[]} ranges - Requested ranges.
 * @param {(name: string, version: string) => Promise<boolean>} passesGate -
 * Age gate check.
 * @returns {Promise<{ yarnPick?: string, completePick?: string }>} The
 * release Yarn would pick, and the newest complete release.
 */
async function pickReleases(document, ranges, passesGate) {
  const candidates = Object.keys(document.versions)
    .filter(
      (version) =>
        !semver.prerelease(version) &&
        ranges.every((range) => semver.satisfies(version, range)),
    )
    .sort(semver.rcompare);

  let yarnPick;
  for (const version of candidates) {
    if (!(await passesGate(document.name, version))) {
      continue;
    }
    yarnPick ??= version;
    // Only exact pins can block the install: a range can fall back to an
    // older binary that passes the gate.
    const pinned = Object.entries(
      document.versions[version].optionalDependencies ?? {},
    ).filter(([, range]) => semver.valid(range));
    const results = await Promise.all(
      pinned.map(([dependency, exact]) => passesGate(dependency, exact)),
    );
    if (results.every(Boolean)) {
      return { yarnPick, completePick: version };
    }
  }
  return { yarnPick };
}

/**
 * Adds temporary resolutions for releases with incomplete binaries.
 */
async function main() {
  const packuments = new Map();
  /**
   * Fetches a package document once.
   *
   * @param {string} name - Package name.
   * @returns {Promise<any>} The package document.
   */
  const getPackument = async (name) => {
    if (!packuments.has(name)) {
      packuments.set(name, fetchPackument(name));
    }
    return packuments.get(name);
  };

  const gate = await createAgeGate(getPackument);
  if (!gate.enabled) {
    console.log('npmMinimalAgeGate is disabled.');
    return;
  }

  const packageJson = JSON.parse(await readFile('package.json', 'utf8'));
  const resolutions = { ...packageJson.resolutions };
  let changed = false;

  const packages = findPackagesWithOptionalDependencies(
    await readFile('yarn.lock', 'utf8'),
  );
  for (const { name, ranges } of packages) {
    if (gate.isPreapproved(name)) {
      continue;
    }
    const { yarnPick, completePick } = await pickReleases(
      await getPackument(name),
      ranges,
      gate.passesGate,
    );
    if (completePick === undefined || completePick === yarnPick) {
      continue;
    }
    for (const range of ranges) {
      resolutions[`${name}@npm:${range}`] = completePick;
    }
    changed = true;
    console.log(
      `${name}: ${yarnPick} has platform binaries inside the age gate; pinning ${completePick} for ${ranges.join(', ')}.`,
    );
  }

  if (changed) {
    packageJson.resolutions = resolutions;
    await writeFile(
      'package.json',
      `${JSON.stringify(packageJson, null, 2)}\n`,
    );
  } else {
    console.log('No incomplete releases found.');
  }
}

await main();
