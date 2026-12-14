/**
 * Optional bubblewrap integration test.
 *
 * Runs real `bwrap` on the host to check the sandbox from the inside. It is
 * skipped unless `RUN_BUBBLEWRAP_TESTS=1` is set, and needs Linux with
 * bubblewrap installed and user namespaces (or root) available.
 *
 * ```bash
 * RUN_BUBBLEWRAP_TESTS=1 yarn vitest run src/sandbox/bubblewrap/integration.test.ts --coverage.enabled=false
 * ```
 */

import type { SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { BubblewrapSandboxConfig } from '../types.js';
import {
  createBubblewrapSpawner,
  prepareBubblewrapSandbox,
} from './launcher.js';
import { normalizeBubblewrapSandboxConfig } from './options.js';

const runBubblewrapTests =
  process.env.RUN_BUBBLEWRAP_TESTS === '1' && process.platform === 'linux';

/**
 * Runs a shell script inside the sandbox through the SDK spawn path.
 *
 * @param config - Sandbox config.
 * @param cwd - Host working directory.
 * @param script - Shell script to run.
 * @returns Exit code and stdout.
 */
async function runInSandbox(
  config: BubblewrapSandboxConfig,
  cwd: string,
  script: string,
): Promise<{ code: number | null; stdout: string }> {
  const plan = await prepareBubblewrapSandbox(
    normalizeBubblewrapSandboxConfig(config, { hostCwd: cwd }),
    { cwd },
  );
  const spawner = createBubblewrapSpawner(plan);
  const child: SpawnedProcess = spawner.spawn({
    command: '/bin/sh',
    args: ['-c', script],
    cwd,
    env: { PATH: process.env.PATH, SECRET_TOKEN: 'outside' },
    signal: new AbortController().signal,
  });
  child.stdin.end();
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  const code = await new Promise<number | null>((resolve) =>
    child.once('exit', (exitCode) => resolve(exitCode)),
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(spawner.getFailure()).toBeUndefined();
  return { code, stdout };
}

describe.skipIf(!runBubblewrapTests)('bubblewrap sandbox integration', () => {
  let workDir: string;
  let secretDir: string;

  beforeAll(() => {
    // Not under /tmp: the sandbox replaces /tmp, which would hide the
    // fixture whether or not it is masked.
    workDir = mkdtempSync(path.join(process.cwd(), '.bwrap-it-'));
    secretDir = path.join(workDir, 'secrets');
    mkdirSync(secretDir);
    writeFileSync(path.join(secretDir, 'key.pem'), 'top secret\n');
    writeFileSync(path.join(workDir, 'token'), 'file secret\n');
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('shows only sandbox processes in /proc', { timeout: 30_000 }, async () => {
    const { code, stdout } = await runInSandbox(
      { type: 'bubblewrap' },
      workDir,
      'ls /proc | grep -E "^[0-9]+$"',
    );

    expect(code).toBe(0);
    const pids = stdout
      .split('\n')
      .filter((line) => /^\d+$/u.test(line))
      .map(Number);
    expect(pids).not.toContain(process.pid);
    expect(Math.max(...pids)).toBeLessThan(10);
  });

  it(
    'hides masked paths and keeps the rest read-only',
    { timeout: 30_000 },
    async () => {
      const { code, stdout } = await runInSandbox(
        {
          type: 'bubblewrap',
          mask: [secretDir, path.join(workDir, 'token')],
        },
        workDir,
        [
          'echo "dir=$(ls -A secrets | wc -l)"',
          'cat token 2>/dev/null || echo file=unreadable',
          'touch probe 2>/dev/null && echo write=yes || echo write=no',
          'echo "flag=$CLAUDE_CODE_BUBBLEWRAP home=$HOME secret=$SECRET_TOKEN"',
          'touch "$HOME/x" && echo home-write=yes',
        ].join('; '),
      );

      expect(code).toBe(0);
      expect(stdout).toContain('dir=0');
      expect(stdout).toContain('file=unreadable');
      expect(stdout).not.toContain('file secret');
      expect(stdout).toContain('write=no');
      expect(stdout).toContain('flag=1 home=/tmp/agent-home secret=outside');
      expect(stdout).toContain('home-write=yes');
      expect(process.env.CLAUDE_CODE_BUBBLEWRAP).toBeUndefined();
    },
  );

  it(
    'reads unmasked paths and writes only to readWrite',
    { timeout: 30_000 },
    async () => {
      const { code, stdout } = await runInSandbox(
        { type: 'bubblewrap', readWrite: [workDir] },
        workDir,
        'cat secrets/key.pem; touch probe && echo write=yes',
      );

      expect(code).toBe(0);
      expect(stdout).toContain('top secret');
      expect(stdout).toContain('write=yes');
    },
  );
});

describe('bubblewrap integration gate', () => {
  it('runs only when RUN_BUBBLEWRAP_TESTS=1 on Linux', () => {
    expect(runBubblewrapTests).toBe(
      process.env.RUN_BUBBLEWRAP_TESTS === '1' && process.platform === 'linux',
    );
  });
});
