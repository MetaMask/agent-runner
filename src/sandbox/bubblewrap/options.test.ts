import { describe, expect, it } from 'vitest';

import { SandboxConfigurationError } from '../../errors.js';
import type { BubblewrapSandboxConfig } from '../types.js';
import type { BuildBubblewrapArgsInput } from './options.js';
import {
  buildBubblewrapArgs,
  isPathAtOrUnder,
  normalizeBubblewrapSandboxConfig,
} from './options.js';

const baseInput: BuildBubblewrapArgsInput = {
  readWrite: [],
  readOnly: [],
  masks: [],
  shareNetwork: true,
  extraArgs: [],
};

/**
 * Finds the `[flag, ...values]` groups for a flag in an argument list.
 *
 * @param args - Argument list.
 * @param flag - Flag to find.
 * @param arity - Number of values the flag takes.
 * @returns The value groups, one per occurrence.
 */
function valuesOf(args: string[], flag: string, arity: number): string[][] {
  const groups: string[][] = [];
  args.forEach((arg, index) => {
    if (arg === flag) {
      groups.push(args.slice(index + 1, index + 1 + arity));
    }
  });
  return groups;
}

describe('normalizeBubblewrapSandboxConfig', () => {
  const hostCwd = '/work/repo';

  it('applies safe defaults', () => {
    expect(
      normalizeBubblewrapSandboxConfig({ type: 'bubblewrap' }, { hostCwd }),
    ).toStrictEqual({
      bwrapPath: 'bwrap',
      readWrite: [],
      readOnly: [],
      mask: [],
      shareNetwork: true,
      extraArgs: [],
    });
  });

  it('resolves relative paths against the cwd and removes duplicates', () => {
    const normalized = normalizeBubblewrapSandboxConfig(
      {
        type: 'bubblewrap',
        readWrite: ['.', '/work/repo/'],
        readOnly: ['.git'],
        mask: ['../secrets', '/run/identity/../identity'],
        home: 'state/home',
        bwrapPath: './bin/bwrap',
      },
      { hostCwd },
    );

    expect(normalized).toMatchObject({
      readWrite: ['/work/repo'],
      readOnly: ['/work/repo/.git'],
      mask: ['/work/secrets', '/run/identity'],
      home: '/work/repo/state/home',
      bwrapPath: '/work/repo/bin/bwrap',
    });
  });

  it('pairs uid and gid when only one is set', () => {
    expect(
      normalizeBubblewrapSandboxConfig(
        { type: 'bubblewrap', uid: 1001 },
        { hostCwd },
      ),
    ).toMatchObject({ uid: 1001, gid: 1001 });
    expect(
      normalizeBubblewrapSandboxConfig(
        { type: 'bubblewrap', gid: 50 },
        { hostCwd },
      ),
    ).toMatchObject({ uid: 50, gid: 50 });
  });

  it.each([
    [{ uid: -1 }, '`uid` must be a non-negative integer'],
    [{ gid: 1.5 }, '`gid` must be a non-negative integer'],
    [{ readWrite: [''] }, '`readWrite` entries must be non-empty strings'],
    [{ readOnly: '/x' }, '`readOnly` must be an array of paths'],
    [{ mask: ['/'] }, 'cannot mask the root directory'],
    [{ bwrapPath: '' }, '`bwrapPath` must be a non-empty string'],
    [{ shareNetwork: 'yes' }, '`shareNetwork` must be a boolean'],
    [{ extraArgs: [1] }, '`extraArgs` must be an array of strings'],
  ])('rejects invalid config %o', (fields, message) => {
    expect(() =>
      normalizeBubblewrapSandboxConfig(
        {
          type: 'bubblewrap',
          ...fields,
        } as unknown as BubblewrapSandboxConfig,
        { hostCwd },
      ),
    ).toThrow(message);
  });

  it('rejects other sandbox types and relative cwd', () => {
    expect(() =>
      normalizeBubblewrapSandboxConfig(
        { type: 'docker' } as unknown as BubblewrapSandboxConfig,
        { hostCwd },
      ),
    ).toThrow(SandboxConfigurationError);
    expect(() =>
      normalizeBubblewrapSandboxConfig(
        { type: 'bubblewrap' },
        { hostCwd: 'relative' },
      ),
    ).toThrow('host cwd must be absolute');
  });
});

describe('buildBubblewrapArgs', () => {
  it('always isolates processes and drops capabilities', () => {
    const args = buildBubblewrapArgs(baseInput);

    for (const flag of [
      '--die-with-parent',
      '--new-session',
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
    ]) {
      expect(args).toContain(flag);
    }
    expect(valuesOf(args, '--cap-drop', 1)).toStrictEqual([['ALL']]);
    expect(valuesOf(args, '--proc', 1)).toStrictEqual([['/proc']]);
    expect(valuesOf(args, '--dev', 1)).toStrictEqual([['/dev']]);
  });

  it('makes the filesystem read-only by default', () => {
    const args = buildBubblewrapArgs(baseInput);

    expect(valuesOf(args, '--ro-bind', 2)).toStrictEqual([['/', '/']]);
    expect(valuesOf(args, '--bind', 2)).toStrictEqual([]);
    expect(valuesOf(args, '--tmpfs', 1)).toStrictEqual([
      ['/tmp'],
      ['/tmp/agent-home'],
    ]);
  });

  it('binds read-write paths only where configured', () => {
    const args = buildBubblewrapArgs({
      ...baseInput,
      readWrite: ['/work/repo'],
      readOnly: ['/opt/tools'],
    });

    expect(valuesOf(args, '--bind', 2)).toStrictEqual([
      ['/work/repo', '/work/repo'],
    ]);
    expect(valuesOf(args, '--ro-bind', 2)).toStrictEqual([
      ['/', '/'],
      ['/opt/tools', '/opt/tools'],
    ]);
  });

  it('applies nested read-only binds after their read-write parent', () => {
    const args = buildBubblewrapArgs({
      ...baseInput,
      readOnly: ['/work/repo/.git'],
      readWrite: ['/work/repo'],
    });

    expect(args.indexOf('/work/repo/.git')).toBeGreaterThan(
      args.indexOf('/work/repo'),
    );
  });

  it('applies masks after every bind', () => {
    const args = buildBubblewrapArgs({
      ...baseInput,
      readWrite: ['/srv'],
      executablePaths: ['/usr/local/bin/claude'],
      masks: [
        { path: '/srv/keys', kind: 'directory' },
        { path: '/srv/app.pem', kind: 'file' },
      ],
    });

    const lastBind = Math.max(
      args.lastIndexOf('--bind'),
      args.indexOf('/usr/local/bin/claude'),
    );
    expect(args.indexOf('/srv/keys')).toBeGreaterThan(lastBind);
    expect(valuesOf(args, '--remount-ro', 1)).toStrictEqual([['/srv/keys']]);
    expect(valuesOf(args, '--tmpfs', 1)).toContainEqual(['/srv/keys']);
    expect(valuesOf(args, '--ro-bind', 2)).toContainEqual([
      '/dev/null',
      '/srv/app.pem',
    ]);
  });

  it('binds executable paths read-only', () => {
    const args = buildBubblewrapArgs({
      ...baseInput,
      executablePaths: ['/opt/claude/claude'],
    });

    expect(valuesOf(args, '--ro-bind', 2)).toContainEqual([
      '/opt/claude/claude',
      '/opt/claude/claude',
    ]);
  });

  it('shares the network by default and unshares it on request', () => {
    expect(buildBubblewrapArgs(baseInput)).not.toContain('--unshare-net');
    expect(
      buildBubblewrapArgs({ ...baseInput, shareNetwork: false }),
    ).toContain('--unshare-net');
  });

  it('adds a user namespace only when a user is given', () => {
    expect(buildBubblewrapArgs(baseInput)).not.toContain('--unshare-user');

    const args = buildBubblewrapArgs({
      ...baseInput,
      user: { uid: 1000, gid: 1001 },
    });
    expect(args).toContain('--unshare-user');
    expect(valuesOf(args, '--uid', 1)).toStrictEqual([['1000']]);
    expect(valuesOf(args, '--gid', 1)).toStrictEqual([['1001']]);
  });

  it('sets HOME, CLAUDE_CONFIG_DIR, and CLAUDE_CODE_BUBBLEWRAP inside the sandbox', () => {
    expect(
      valuesOf(buildBubblewrapArgs(baseInput), '--setenv', 2),
    ).toStrictEqual([
      ['HOME', '/tmp/agent-home'],
      ['CLAUDE_CONFIG_DIR', '/tmp/agent-home/.claude'],
      ['CLAUDE_CODE_BUBBLEWRAP', '1'],
    ]);
  });

  it('binds a configured home read-write instead of a tmpfs', () => {
    const args = buildBubblewrapArgs({ ...baseInput, home: '/state/home' });

    expect(valuesOf(args, '--bind', 2)).toStrictEqual([
      ['/state/home', '/state/home'],
    ]);
    expect(valuesOf(args, '--tmpfs', 1)).toStrictEqual([['/tmp']]);
    expect(valuesOf(args, '--setenv', 2)).toContainEqual([
      'HOME',
      '/state/home',
    ]);
  });

  it('places extra args after the mounts and sets the working directory last', () => {
    const args = buildBubblewrapArgs({
      ...baseInput,
      masks: [{ path: '/root', kind: 'directory' }],
      extraArgs: ['--hostname', 'agent'],
      cwd: '/work/repo',
    });

    expect(args.indexOf('--hostname')).toBeGreaterThan(args.indexOf('/root'));
    expect(args.slice(-2)).toStrictEqual(['--chdir', '/work/repo']);
  });
});

describe('isPathAtOrUnder', () => {
  it.each([
    ['/a', '/a', true],
    ['/a/b', '/a', true],
    ['/ab', '/a', false],
    ['/a', '/a/b', false],
    ['/anything', '/', true],
  ])('%s under %s is %s', (candidate, parent, expected) => {
    expect(isPathAtOrUnder(candidate, parent)).toBe(expected);
  });
});
