import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

import {
  BubblewrapSandboxError,
  SandboxConfigurationError,
} from '../../errors.js';
import type { BubblewrapHostDeps, BubblewrapSandboxPlan } from './launcher.js';
import {
  createBubblewrapSpawner,
  createDefaultBubblewrapHostDeps,
  prepareBubblewrapSandbox,
} from './launcher.js';
import type { NormalizedBubblewrapSandboxConfig } from './options.js';

/** Outcome scripted for one fake spawn. */
type FakeOutcome = {
  code?: number;
  stderr?: string;
  error?: Error;
  hang?: boolean;
};

/** A fake child process with piped streams. */
type FakeChild = ChildProcessWithoutNullStreams & {
  finish: (outcome: FakeOutcome) => void;
  killMock: ReturnType<typeof vi.fn>;
};

/**
 * Creates a fake child process.
 *
 * @returns The fake child.
 */
function createFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  const stderr = new PassThrough();
  const killMock = vi.fn(() => {
    child.emit('exit', null, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    return true;
  });
  Object.assign(child, {
    killMock,
    kill: killMock,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr,
    killed: false,
    exitCode: null,
  });
  child.finish = ({ code = 0, stderr: text, error }: FakeOutcome): void => {
    if (error) {
      child.emit('error', error);
      return;
    }
    if (text) {
      stderr.write(text);
    }
    stderr.end();
    child.emit('exit', code, null);
    child.emit('close', code, null);
  };
  return child;
}

/**
 * Creates fake host operations.
 *
 * @param options - Fake host setup.
 * @param options.files - Existing paths: `true` for directories.
 * @param options.executables - Executable paths.
 * @param options.uid - Host uid.
 * @param options.outcomes - Outcomes for successive spawns.
 * @returns The fake deps, spawned calls, and children.
 */
function createDeps(
  options: {
    files?: Record<string, boolean>;
    executables?: string[];
    uid?: number;
    outcomes?: FakeOutcome[];
  } = {},
) {
  const files: Record<string, boolean> = {
    '/work': true,
    '/usr/bin/bwrap': false,
    ...options.files,
  };
  const executables = new Set(options.executables ?? ['/usr/bin/bwrap']);
  const outcomes = [...(options.outcomes ?? [])];
  const calls: { command: string; args: string[]; env: unknown }[] = [];
  const children: FakeChild[] = [];

  const deps: BubblewrapHostDeps = {
    env: { PATH: '/usr/bin:/bin', SECRET: 'host' },
    getuid: () => options.uid ?? 1000,
    isExecutable: (candidate) => executables.has(candidate),
    realpath: (candidate) =>
      candidate in files || executables.has(candidate) ? candidate : undefined,
    isDirectory: (candidate) => files[candidate] === true,
    spawn: (command, args, spawnOptions) => {
      calls.push({ command, args: [...args], env: spawnOptions.env });
      const child = createFakeChild();
      children.push(child);
      const outcome = outcomes.shift();
      if (outcome && !outcome.hang) {
        queueMicrotask(() => child.finish(outcome));
      }
      return child;
    },
  };
  return { deps, calls, children };
}

const config: NormalizedBubblewrapSandboxConfig = {
  bwrapPath: 'bwrap',
  readWrite: [],
  readOnly: [],
  mask: [],
  shareNetwork: true,
  extraArgs: [],
};

describe('prepareBubblewrapSandbox', () => {
  it('fails closed when bwrap is missing', async () => {
    const { deps, calls } = createDeps({ executables: [] });

    await expect(
      prepareBubblewrapSandbox(config, { cwd: '/work' }, deps),
    ).rejects.toThrow(
      new BubblewrapSandboxError(
        'bubblewrap (`bwrap`) was not found or is not executable. Install bubblewrap or set `bwrapPath`.',
      ),
    );
    expect(calls).toHaveLength(0);
  });

  it('probes the full sandbox with bwrap itself as the command', async () => {
    const { deps, calls } = createDeps({ outcomes: [{ code: 0 }] });

    const plan = await prepareBubblewrapSandbox(
      { ...config, readWrite: ['/work'] },
      { cwd: '/work' },
      deps,
    );

    expect(plan.bwrapPath).toBe('/usr/bin/bwrap');
    expect(plan.argsInput.user).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe('/usr/bin/bwrap');
    expect(calls[0]?.args.slice(-4)).toStrictEqual([
      '/work',
      '--',
      '/usr/bin/bwrap',
      '--version',
    ]);
    expect(calls[0]?.args).toContain('--bind');
  });

  it('throws with stderr when the probe fails', async () => {
    const { deps } = createDeps({
      outcomes: [{ code: 1, stderr: 'bwrap: Creating new namespace failed' }],
    });

    const promise = prepareBubblewrapSandbox(config, { cwd: '/work' }, deps);

    await expect(promise).rejects.toThrow(BubblewrapSandboxError);
    await expect(promise).rejects.toThrow(
      'bwrap: Creating new namespace failed',
    );
  });

  it('reports spawn errors from the probe', async () => {
    const { deps } = createDeps({
      outcomes: [{ error: new Error('EACCES') }],
    });

    await expect(
      prepareBubblewrapSandbox(config, { cwd: '/work' }, deps),
    ).rejects.toThrow('EACCES');
  });

  it('reports synchronous spawn failures from the probe', async () => {
    const { deps } = createDeps();
    deps.spawn = () => {
      throw new Error('spawn exploded');
    };

    await expect(
      prepareBubblewrapSandbox(config, { cwd: '/work' }, deps),
    ).rejects.toThrow('spawn exploded');
  });

  it('kills a probe that does not finish', async () => {
    vi.useFakeTimers();
    try {
      const { deps, children } = createDeps({ outcomes: [{ hang: true }] });

      const settled = prepareBubblewrapSandbox(
        config,
        { cwd: '/work' },
        deps,
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await settled).toBeInstanceOf(BubblewrapSandboxError);
      expect(String(await settled)).toContain('Timed out');
      expect(children[0]?.killed).toBe(false);
      expect(children[0]?.killMock).toHaveBeenCalledWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs as a non-root user when the host is root and user namespaces work', async () => {
    const { deps, calls } = createDeps({ uid: 0, outcomes: [{ code: 0 }] });

    const plan = await prepareBubblewrapSandbox(config, { cwd: '/work' }, deps);

    expect(plan.argsInput.user).toStrictEqual({ uid: 1000, gid: 1000 });
    expect(calls[0]?.args).toContain('--unshare-user');
  });

  it('falls back to no user namespace for a root host when it is unavailable', async () => {
    const { deps, calls } = createDeps({
      uid: 0,
      outcomes: [{ code: 1, stderr: 'bwrap: No permissions' }, { code: 0 }],
    });

    const plan = await prepareBubblewrapSandbox(config, { cwd: '/work' }, deps);

    expect(plan.argsInput.user).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).not.toContain('--unshare-user');
    expect(calls[1]?.args).toContain('--cap-drop');
  });

  it('throws when both root probes fail', async () => {
    const { deps } = createDeps({
      uid: 0,
      outcomes: [
        { code: 1, stderr: 'bwrap: first' },
        { code: 1, stderr: 'bwrap: second' },
      ],
    });

    const promise = prepareBubblewrapSandbox(config, { cwd: '/work' }, deps);
    await expect(promise).rejects.toThrow('with and without a user namespace');
    await expect(promise).rejects.toThrow('bwrap: second');
  });

  it('does not fall back when uid is set explicitly', async () => {
    const { deps, calls } = createDeps({
      uid: 0,
      outcomes: [{ code: 1, stderr: 'bwrap: No permissions' }],
    });

    await expect(
      prepareBubblewrapSandbox(
        { ...config, uid: 2000, gid: 2000 },
        { cwd: '/work' },
        deps,
      ),
    ).rejects.toThrow(BubblewrapSandboxError);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain('2000');
  });

  it('rejects bind paths that do not exist', async () => {
    const { deps } = createDeps();

    await expect(
      prepareBubblewrapSandbox(
        { ...config, readOnly: ['/missing'] },
        { cwd: '/work' },
        deps,
      ),
    ).rejects.toThrow(
      new SandboxConfigurationError(
        'Bubblewrap sandbox `readOnly` path does not exist: /missing',
      ),
    );
  });

  it('skips masks that do not exist and picks the mask kind', async () => {
    const { deps } = createDeps({
      files: { '/root': true, '/etc/app.pem': false },
      outcomes: [{ code: 0 }],
    });

    const plan = await prepareBubblewrapSandbox(
      { ...config, mask: ['/root', '/etc/app.pem', '/missing'] },
      { cwd: '/work' },
      deps,
    );

    expect(plan.argsInput.masks).toStrictEqual([
      { path: '/root', kind: 'directory' },
      { path: '/etc/app.pem', kind: 'file' },
    ]);
  });

  it('rejects writable paths and cwd hidden by a mask', async () => {
    const { deps } = createDeps({
      files: { '/work/keys': true, '/work/keys/sub': true },
    });

    await expect(
      prepareBubblewrapSandbox(
        { ...config, readWrite: ['/work/keys/sub'], mask: ['/work/keys'] },
        { cwd: '/work' },
        deps,
      ),
    ).rejects.toThrow(
      'Bubblewrap sandbox `readWrite` path /work/keys/sub is hidden by mask /work/keys.',
    );
    await expect(
      prepareBubblewrapSandbox(
        { ...config, mask: ['/work'] },
        { cwd: '/work' },
        deps,
      ),
    ).rejects.toThrow('`cwd` path /work is hidden by mask /work');
  });

  it('rejects a cwd under the private /tmp unless it is bound', async () => {
    const { deps } = createDeps({
      files: { '/tmp/job': true },
      outcomes: [{ code: 0 }],
    });

    await expect(
      prepareBubblewrapSandbox(config, { cwd: '/tmp/job' }, deps),
    ).rejects.toThrow('is under the private /tmp');

    const plan = await prepareBubblewrapSandbox(
      { ...config, readWrite: ['/tmp/job'] },
      { cwd: '/tmp/job' },
      deps,
    );
    expect(plan.argsInput.cwd).toBe('/tmp/job');
  });

  it('resolves a configured home', async () => {
    const { deps } = createDeps({
      files: { '/state/home': true },
      outcomes: [{ code: 0 }],
    });

    const plan = await prepareBubblewrapSandbox(
      { ...config, home: '/state/home' },
      { cwd: '/work' },
      deps,
    );

    expect(plan.argsInput.home).toBe('/state/home');
  });
});

describe('createBubblewrapSpawner', () => {
  const plan: BubblewrapSandboxPlan = {
    bwrapPath: '/usr/bin/bwrap',
    argsInput: {
      readWrite: ['/work'],
      readOnly: [],
      masks: [{ path: '/root', kind: 'directory' }],
      shareNetwork: true,
      extraArgs: [],
      cwd: '/work',
    },
  };
  const claude = '/opt/sdk/claude';

  const spawnOptions = (overrides: Record<string, unknown> = {}) => ({
    command: claude,
    args: ['--output-format', 'stream-json'],
    cwd: '/work',
    env: {
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'key',
      CLAUDE_CODE_BUBBLEWRAP: '1',
      UNSET: undefined,
    },
    signal: new AbortController().signal,
    ...overrides,
  });

  it('wraps the SDK command in bwrap', () => {
    const { deps, calls } = createDeps({ executables: [claude] });
    const spawner = createBubblewrapSpawner(plan, {}, deps);

    spawner.spawn(spawnOptions());

    expect(calls).toHaveLength(1);
    const { command, args, env } = calls[0] as (typeof calls)[number];
    expect(command).toBe('/usr/bin/bwrap');
    expect(args.slice(-4)).toStrictEqual([
      '--',
      claude,
      '--output-format',
      'stream-json',
    ]);
    expect(args).toContain('--unshare-pid');
    expect(args.join(' ')).toContain(`--ro-bind ${claude} ${claude}`);
    expect(args.join(' ')).toContain('--setenv CLAUDE_CODE_BUBBLEWRAP 1');
    expect(env).toStrictEqual({ PATH: '/usr/bin', ANTHROPIC_API_KEY: 'key' });
  });

  it('resolves a bare command on the SDK PATH and binds a script directory', () => {
    const { deps, calls } = createDeps({
      executables: ['/usr/bin/node'],
      files: { '/opt/pkg/cli.js': false },
    });
    const spawner = createBubblewrapSpawner(
      plan,
      { pathToClaudeCodeExecutable: '/opt/pkg/cli.js' },
      deps,
    );

    spawner.spawn(
      spawnOptions({ command: 'node', args: ['/opt/pkg/cli.js', '--x'] }),
    );

    const args = calls[0]?.args.join(' ');
    expect(args).toContain('--ro-bind /usr/bin/node /usr/bin/node');
    expect(args).toContain('--ro-bind /opt/pkg /opt/pkg');
    expect(args).toMatch(/-- \/usr\/bin\/node \/opt\/pkg\/cli\.js --x$/u);
  });

  it('falls back to the host PATH when the SDK env has none', () => {
    const { deps, calls } = createDeps({ executables: ['/bin/node'] });
    const spawner = createBubblewrapSpawner(plan, {}, deps);

    spawner.spawn(spawnOptions({ command: 'node', env: {} }));

    expect(calls[0]?.args).toContain('/bin/node');
  });

  it('fails closed when the Claude Code executable is missing', () => {
    const { deps, calls } = createDeps({ executables: [] });
    const spawner = createBubblewrapSpawner(plan, {}, deps);

    expect(() => spawner.spawn(spawnOptions())).toThrow(BubblewrapSandboxError);
    expect(spawner.getFailure()).toBeInstanceOf(BubblewrapSandboxError);
    expect(calls).toHaveLength(0);
  });

  it('refuses an executable hidden by a mask', () => {
    const hidden = '/root/.local/bin/claude';
    const { deps } = createDeps({ executables: [hidden] });
    const spawner = createBubblewrapSpawner(plan, {}, deps);

    expect(() => spawner.spawn(spawnOptions({ command: hidden }))).toThrow(
      new SandboxConfigurationError(
        `Claude Code path ${hidden} is hidden by bubblewrap mask /root.`,
      ),
    );
  });

  it('forwards stderr and records bwrap setup failures', async () => {
    const { deps, children } = createDeps({ executables: [claude] });
    const stderr = vi.fn();
    const spawner = createBubblewrapSpawner(plan, { stderr }, deps);

    spawner.spawn(spawnOptions());
    children[0]?.finish({
      code: 1,
      stderr: 'bwrap: Can\u2019t find source path /x\n',
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(stderr).toHaveBeenCalledWith(
      'bwrap: Can\u2019t find source path /x\n',
    );
    expect(spawner.getFailure()).toStrictEqual(
      new BubblewrapSandboxError(
        'bubblewrap failed to start the sandbox: bwrap: Can\u2019t find source path /x',
      ),
    );
  });

  it('does not treat Claude Code exits as sandbox failures', async () => {
    const { deps, children } = createDeps({ executables: [claude] });
    const spawner = createBubblewrapSpawner(plan, {}, deps);

    spawner.spawn(spawnOptions());
    children[0]?.finish({ code: 1, stderr: 'Error: invalid model\n' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(spawner.getFailure()).toBeUndefined();
  });

  it('records spawn errors but ignores aborts', () => {
    const { deps, children } = createDeps({ executables: [claude] });
    const spawner = createBubblewrapSpawner(plan, {}, deps);

    spawner.spawn(spawnOptions());
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    children[0]?.emit('error', abort);
    expect(spawner.getFailure()).toBeUndefined();

    spawner.spawn(spawnOptions());
    children[1]?.emit('error', new Error('spawn bwrap ENOENT'));
    expect(spawner.getFailure()?.message).toBe(
      'Failed to start bubblewrap: spawn bwrap ENOENT',
    );
  });
});

describe('createDefaultBubblewrapHostDeps', () => {
  it('reads the host through Node.js APIs', async () => {
    const deps = createDefaultBubblewrapHostDeps();

    expect(deps.env).toBe(process.env);
    expect(deps.getuid()).toBe(process.getuid?.());
    expect(deps.isExecutable(process.execPath)).toBe(true);
    expect(deps.isExecutable('/definitely/missing')).toBe(false);
    expect(deps.realpath('/definitely/missing')).toBeUndefined();
    expect(deps.realpath(process.cwd())).toBeDefined();
    expect(deps.isDirectory(process.cwd())).toBe(true);
    expect(deps.isDirectory('/definitely/missing')).toBe(false);

    const child = deps.spawn(process.execPath, ['-e', 'process.exit(3)'], {});
    const code = await new Promise((resolve) => child.once('close', resolve));
    expect(code).toBe(3);
  });
});
