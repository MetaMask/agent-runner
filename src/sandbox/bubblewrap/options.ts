import path from 'node:path';

import { SandboxConfigurationError } from '../../errors.js';
import type { BubblewrapSandboxConfig } from '../types.js';
import { DEFAULT_BUBBLEWRAP_SANDBOX_HOME } from '../types.js';

/**
 * Default `bwrap` command, resolved on the host `PATH`.
 */
export const DEFAULT_BUBBLEWRAP_PATH = 'bwrap';

/**
 * Environment variable Claude Code checks to accept
 * `--dangerously-skip-permissions` when running as root. Set only inside
 * the sandbox.
 */
export const BUBBLEWRAP_SANDBOX_ENV_FLAG = 'CLAUDE_CODE_BUBBLEWRAP';

/**
 * A bubblewrap sandbox config with defaults applied and all paths made
 * absolute.
 */
export type NormalizedBubblewrapSandboxConfig = {
  /** `bwrap` command or absolute path. */
  bwrapPath: string;
  /** Absolute host paths bound read-write. */
  readWrite: string[];
  /** Absolute host paths bound read-only. */
  readOnly: string[];
  /** Absolute host paths to hide. */
  mask: string[];
  /** Absolute host path used as `HOME`, or `undefined` for a private tmpfs. */
  home?: string;
  /** Explicit user ID inside the sandbox. */
  uid?: number;
  /** Explicit group ID inside the sandbox. */
  gid?: number;
  /** Whether the sandbox shares the host network. */
  shareNetwork: boolean;
  /** Extra raw `bwrap` arguments. */
  extraArgs: string[];
};

/**
 * Context used to resolve relative paths in a bubblewrap sandbox config.
 */
export type NormalizeBubblewrapSandboxConfigContext = {
  /** Absolute host working directory for the run. */
  hostCwd: string;
};

/**
 * Shape used to report the `type` of an unvalidated config.
 */
type UnknownTypedConfig = {
  /** Untyped sandbox discriminant. */
  type: unknown;
};

/**
 * Validates a bubblewrap sandbox config and applies defaults. Does not
 * touch the filesystem.
 *
 * @param config - Bubblewrap sandbox config provided by the caller.
 * @param context - Resolution context.
 * @returns The normalized config.
 * @throws {SandboxConfigurationError} When a field is invalid.
 */
export function normalizeBubblewrapSandboxConfig(
  config: BubblewrapSandboxConfig,
  context: NormalizeBubblewrapSandboxConfigContext,
): NormalizedBubblewrapSandboxConfig {
  if (config.type !== 'bubblewrap') {
    throw new SandboxConfigurationError(
      `Unsupported sandbox type: ${String((config as UnknownTypedConfig).type)}`,
    );
  }
  if (!path.isAbsolute(context.hostCwd)) {
    throw new SandboxConfigurationError(
      `Bubblewrap sandbox host cwd must be absolute, received: ${context.hostCwd}`,
    );
  }

  /**
   * Resolves one path list field against the host cwd.
   *
   * @param values - Paths supplied by the caller.
   * @param field - Config field name used in error messages.
   * @returns The absolute paths.
   */
  const resolvePaths = (
    values: readonly string[] | undefined,
    field: string,
  ): string[] => resolveHostPaths(values, context.hostCwd, field);

  const mask = resolvePaths(config.mask, 'mask');
  if (mask.includes('/')) {
    throw new SandboxConfigurationError(
      'Bubblewrap sandbox cannot mask the root directory.',
    );
  }

  const bwrapPath = config.bwrapPath ?? DEFAULT_BUBBLEWRAP_PATH;
  if (typeof bwrapPath !== 'string' || bwrapPath.length === 0) {
    throw new SandboxConfigurationError(
      'Bubblewrap sandbox `bwrapPath` must be a non-empty string.',
    );
  }

  if (
    config.shareNetwork !== undefined &&
    typeof config.shareNetwork !== 'boolean'
  ) {
    throw new SandboxConfigurationError(
      'Bubblewrap sandbox `shareNetwork` must be a boolean.',
    );
  }

  const extraArgs = config.extraArgs ?? [];
  if (
    !Array.isArray(extraArgs) ||
    extraArgs.some((arg) => typeof arg !== 'string')
  ) {
    throw new SandboxConfigurationError(
      'Bubblewrap sandbox `extraArgs` must be an array of strings.',
    );
  }

  const normalized: NormalizedBubblewrapSandboxConfig = {
    bwrapPath: bwrapPath.includes('/')
      ? resolveHostPath(bwrapPath, context.hostCwd, 'bwrapPath')
      : bwrapPath,
    readWrite: resolvePaths(config.readWrite, 'readWrite'),
    readOnly: resolvePaths(config.readOnly, 'readOnly'),
    mask,
    shareNetwork: config.shareNetwork ?? true,
    extraArgs: [...extraArgs],
  };

  if (config.home !== undefined) {
    normalized.home = resolveHostPath(config.home, context.hostCwd, 'home');
  }

  const uid = assertOptionalId(config.uid, 'uid');
  const gid = assertOptionalId(config.gid, 'gid');
  if (uid !== undefined || gid !== undefined) {
    normalized.uid = uid ?? (gid as number);
    normalized.gid = gid ?? (uid as number);
  }

  return normalized;
}

/**
 * Resolves an optional list of host paths, removing duplicates.
 *
 * @param values - Paths supplied by the caller.
 * @param hostCwd - Absolute host cwd used for relative paths.
 * @param field - Config field name used in error messages.
 * @returns The absolute paths.
 */
function resolveHostPaths(
  values: readonly string[] | undefined,
  hostCwd: string,
  field: string,
): string[] {
  if (values === undefined) {
    return [];
  }
  if (!Array.isArray(values)) {
    throw new SandboxConfigurationError(
      `Bubblewrap sandbox \`${field}\` must be an array of paths.`,
    );
  }
  return [
    ...new Set(values.map((value) => resolveHostPath(value, hostCwd, field))),
  ];
}

/**
 * Resolves a caller-supplied host path to a normalized absolute path.
 *
 * @param candidate - Path supplied by the caller.
 * @param hostCwd - Absolute host cwd used for relative paths.
 * @param field - Config field name used in error messages.
 * @returns The absolute path.
 */
function resolveHostPath(
  candidate: unknown,
  hostCwd: string,
  field: string,
): string {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    throw new SandboxConfigurationError(
      `Bubblewrap sandbox \`${field}\` entries must be non-empty strings.`,
    );
  }
  return path.resolve(hostCwd, candidate);
}

/**
 * Validates an optional user or group ID.
 *
 * @param value - The configured ID.
 * @param field - Config field name used in error messages.
 * @returns The ID, or `undefined` when not set.
 */
function assertOptionalId(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new SandboxConfigurationError(
      `Bubblewrap sandbox \`${field}\` must be a non-negative integer.`,
    );
  }
  return value;
}

/**
 * A path to hide inside the sandbox, with the kind of mount needed.
 */
export type BubblewrapMask = {
  /** Absolute host path. */
  path: string;
  /** `directory` masks get a tmpfs; `file` masks are covered with `/dev/null`. */
  kind: 'directory' | 'file';
};

/**
 * User and group IDs inside a new user namespace.
 */
export type BubblewrapUserIds = {
  /** User ID inside the sandbox. */
  uid: number;
  /** Group ID inside the sandbox. */
  gid: number;
};

/**
 * Inputs for {@link buildBubblewrapArgs}. Paths must already be resolved
 * to real absolute paths that exist on the host.
 */
export type BuildBubblewrapArgsInput = {
  /** Read-write bind paths. */
  readWrite: readonly string[];
  /** Read-only bind paths. */
  readOnly: readonly string[];
  /** Existing paths to hide. */
  masks: readonly BubblewrapMask[];
  /** Host directory used as `HOME`, or `undefined` for a private tmpfs. */
  home?: string | undefined;
  /** Whether to share the host network namespace. */
  shareNetwork: boolean;
  /** IDs for a new user namespace, or `undefined` to keep the host user. */
  user?: BubblewrapUserIds | undefined;
  /** Paths the command needs that must stay readable (bound read-only). */
  executablePaths?: readonly string[];
  /** Extra raw `bwrap` arguments. */
  extraArgs: readonly string[];
  /** Working directory inside the sandbox. */
  cwd?: string | undefined;
};

/**
 * Builds the `bwrap` arguments that precede the sandboxed command.
 *
 * The order matters because later mounts cover earlier ones:
 *
 * 1. Namespaces, capability drop, and a read-only bind of `/`.
 * 2. Fresh `/dev`, `/proc`, and a private tmpfs `/tmp`.
 * 3. `HOME` (a tmpfs under `/tmp`, or the configured host directory).
 * 4. Read-write binds, then read-only binds, then executable paths.
 * 5. Masks, last, so no earlier bind can uncover a hidden path.
 * 6. `extraArgs`, environment, and `--chdir`.
 *
 * @param input - Resolved sandbox inputs.
 * @returns The `bwrap` argument list without the trailing command.
 */
export function buildBubblewrapArgs(input: BuildBubblewrapArgsInput): string[] {
  const home = input.home ?? DEFAULT_BUBBLEWRAP_SANDBOX_HOME;
  const args = [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
  ];

  if (!input.shareNetwork) {
    args.push('--unshare-net');
  }

  if (input.user !== undefined) {
    args.push(
      '--unshare-user',
      '--uid',
      String(input.user.uid),
      '--gid',
      String(input.user.gid),
    );
  }

  args.push(
    '--cap-drop',
    'ALL',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
  );

  if (input.home === undefined) {
    args.push('--tmpfs', home);
  } else {
    args.push('--bind', home, home);
  }

  // Shallower paths first so a nested bind (for example a read-only `.git`
  // inside a read-write repo) covers its parent. On equal paths the
  // read-only bind comes last and wins.
  const binds = [
    ...input.readWrite.map((bindPath) => ({ bindPath, flag: '--bind' })),
    ...input.readOnly.map((bindPath) => ({ bindPath, flag: '--ro-bind' })),
  ].sort((a, b) => pathDepth(a.bindPath) - pathDepth(b.bindPath));
  for (const { bindPath, flag } of binds) {
    args.push(flag, bindPath, bindPath);
  }
  for (const bindPath of input.executablePaths ?? []) {
    args.push('--ro-bind', bindPath, bindPath);
  }

  for (const mask of input.masks) {
    if (mask.kind === 'directory') {
      args.push('--tmpfs', mask.path, '--remount-ro', mask.path);
    } else {
      args.push('--ro-bind', '/dev/null', mask.path);
    }
  }

  args.push(...input.extraArgs);

  args.push(
    '--setenv',
    'HOME',
    home,
    '--setenv',
    'CLAUDE_CONFIG_DIR',
    path.posix.join(home, '.claude'),
    '--setenv',
    BUBBLEWRAP_SANDBOX_ENV_FLAG,
    '1',
  );

  if (input.cwd !== undefined) {
    args.push('--chdir', input.cwd);
  }

  return args;
}

/**
 * Counts the components of an absolute path.
 *
 * @param absolutePath - Absolute path.
 * @returns The number of non-empty path components.
 */
function pathDepth(absolutePath: string): number {
  return absolutePath.split('/').filter((part) => part.length > 0).length;
}

/**
 * Whether `candidate` is `parent` or a path below it.
 *
 * @param candidate - Absolute path to test.
 * @param parent - Absolute parent path.
 * @returns `true` when `candidate` is at or under `parent`.
 */
export function isPathAtOrUnder(candidate: string, parent: string): boolean {
  if (parent === '/') {
    return true;
  }
  return candidate === parent || candidate.startsWith(`${parent}/`);
}
