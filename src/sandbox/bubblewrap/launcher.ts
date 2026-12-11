import type {
  SpawnedProcess,
  SpawnOptions as ClaudeSpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import { spawn as nodeSpawn } from 'node:child_process';
import type {
  ChildProcessWithoutNullStreams,
  SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { constants, accessSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import {
  BubblewrapSandboxError,
  SandboxConfigurationError,
} from '../../errors.js';
import { formatStderrExcerpt } from '../docker/utils.js';
import {
  DEFAULT_BUBBLEWRAP_SANDBOX_GID,
  DEFAULT_BUBBLEWRAP_SANDBOX_UID,
} from '../types.js';
import type {
  BubblewrapMask,
  BuildBubblewrapArgsInput,
  NormalizedBubblewrapSandboxConfig,
} from './options.js';
import {
  BUBBLEWRAP_SANDBOX_ENV_FLAG,
  buildBubblewrapArgs,
  isPathAtOrUnder,
} from './options.js';

/** Time allowed for the preflight `bwrap` probe. */
const PREFLIGHT_TIMEOUT_MS = 10_000;

/** Maximum stderr kept to explain a failed `bwrap` start. */
const STDERR_TAIL_LIMIT = 8192;

/** File extensions the SDK runs through a JavaScript runtime. */
const SCRIPT_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'];

/**
 * Host operations used by the bubblewrap launcher. Tests replace them so
 * the launcher can be exercised without `bwrap` or Linux.
 */
export type BubblewrapHostDeps = {
  /** Host environment, used to find `bwrap` on `PATH`. */
  env: Record<string, string | undefined>;
  /** Host user ID, or `undefined` when not available. */
  getuid: () => number | undefined;
  /** Whether `candidate` exists and is executable. */
  isExecutable: (candidate: string) => boolean;
  /** Real path of `candidate`, or `undefined` when it does not exist. */
  realpath: (candidate: string) => string | undefined;
  /** Whether `candidate` is a directory. */
  isDirectory: (candidate: string) => boolean;
  /** Spawns a process with piped stdio. */
  spawn: (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio,
  ) => ChildProcessWithoutNullStreams;
};

/**
 * Creates the default host operations backed by Node.js APIs.
 *
 * @returns The default host operations.
 */
export function createDefaultBubblewrapHostDeps(): BubblewrapHostDeps {
  return {
    env: process.env,
    /**
     * Reads the host user ID.
     *
     * @returns The user ID, or `undefined` on platforms without one.
     */
    getuid: () => process.getuid?.(),
    /**
     * Checks for an executable regular file.
     *
     * @param candidate - Path to check.
     * @returns Whether the path is an executable file.
     */
    isExecutable: (candidate: string): boolean => {
      try {
        accessSync(candidate, constants.X_OK);
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    },
    /**
     * Resolves symlinks.
     *
     * @param candidate - Path to resolve.
     * @returns The real path, or `undefined` when it does not exist.
     */
    realpath: (candidate: string): string | undefined => {
      try {
        return realpathSync(candidate);
      } catch {
        return undefined;
      }
    },
    /**
     * Checks for a directory.
     *
     * @param candidate - Path to check.
     * @returns Whether the path is a directory.
     */
    isDirectory: (candidate: string): boolean => {
      try {
        return statSync(candidate).isDirectory();
      } catch {
        return false;
      }
    },
    /**
     * Spawns a process with piped stdio.
     *
     * @param command - Executable.
     * @param args - Arguments.
     * @param options - Spawn options.
     * @returns The child process.
     */
    spawn: (
      command: string,
      args: readonly string[],
      options: SpawnOptionsWithoutStdio,
    ): ChildProcessWithoutNullStreams =>
      nodeSpawn(command, args, { ...options, stdio: 'pipe' }),
  };
}

/**
 * A checked bubblewrap sandbox, ready to wrap Claude Code processes.
 */
export type BubblewrapSandboxPlan = {
  /** Absolute path to `bwrap`. */
  bwrapPath: string;
  /** Resolved argument inputs, without the executable paths. */
  argsInput: BuildBubblewrapArgsInput;
};

/**
 * Run-specific inputs for {@link prepareBubblewrapSandbox}.
 */
export type BubblewrapRunContext = {
  /** Absolute working directory for the agent. */
  cwd: string;
};

/**
 * Resolves the sandbox paths, picks the user mapping, and runs `bwrap`
 * once with the full sandbox arguments to confirm the sandbox can start.
 *
 * Fails closed: every problem throws, and the caller never falls back to
 * running Claude Code outside the sandbox.
 *
 * @param config - Normalized sandbox config.
 * @param context - Run context.
 * @param context.cwd - Absolute working directory for the agent.
 * @param deps - Host operations.
 * @returns The checked sandbox plan.
 * @throws {BubblewrapSandboxError} When `bwrap` is missing or fails.
 * @throws {SandboxConfigurationError} When a configured path is missing or
 * hidden by a mask.
 */
export async function prepareBubblewrapSandbox(
  config: NormalizedBubblewrapSandboxConfig,
  context: BubblewrapRunContext,
  deps: BubblewrapHostDeps = createDefaultBubblewrapHostDeps(),
): Promise<BubblewrapSandboxPlan> {
  const bwrapPath = resolveExecutable(config.bwrapPath, deps.env.PATH, deps);
  if (bwrapPath === undefined) {
    throw new BubblewrapSandboxError(
      `bubblewrap (\`${config.bwrapPath}\`) was not found or is not executable. Install bubblewrap or set \`bwrapPath\`.`,
    );
  }

  /**
   * Resolves a configured path that must exist.
   *
   * @param candidate - Absolute host path.
   * @param field - Config field name used in error messages.
   * @returns The real path.
   */
  const requireRealpath = (candidate: string, field: string): string =>
    requireExistingPath(candidate, field, deps);

  const readWrite = config.readWrite.map((entry) =>
    requireRealpath(entry, 'readWrite'),
  );
  const readOnly = config.readOnly.map((entry) =>
    requireRealpath(entry, 'readOnly'),
  );
  const home =
    config.home === undefined
      ? undefined
      : requireRealpath(config.home, 'home');
  const cwd = requireRealpath(context.cwd, 'cwd');

  const masks: BubblewrapMask[] = [];
  for (const entry of config.mask) {
    const resolved = deps.realpath(entry);
    if (resolved === undefined || resolved === '/') {
      continue;
    }
    masks.push({
      path: resolved,
      kind: deps.isDirectory(resolved) ? 'directory' : 'file',
    });
  }

  for (const [field, entries] of [
    ['readWrite', readWrite],
    ['readOnly', readOnly],
    ['home', home === undefined ? [] : [home]],
    ['cwd', [cwd]],
  ] as const) {
    for (const entry of entries) {
      const mask = findMask(entry, masks);
      if (mask !== undefined) {
        throw new SandboxConfigurationError(
          `Bubblewrap sandbox \`${field}\` path ${entry} is hidden by mask ${mask.path}.`,
        );
      }
    }
  }

  const visibleUnderTmp = [...readWrite, ...readOnly, ...(home ? [home] : [])];
  if (
    isPathAtOrUnder(cwd, '/tmp') &&
    !visibleUnderTmp.some((entry) => isPathAtOrUnder(cwd, entry))
  ) {
    throw new SandboxConfigurationError(
      `Bubblewrap sandbox cwd ${cwd} is under the private /tmp. Add it to \`readWrite\` or \`readOnly\`.`,
    );
  }

  const argsInput: BuildBubblewrapArgsInput = {
    readWrite,
    readOnly,
    masks,
    home,
    shareNetwork: config.shareNetwork,
    extraArgs: config.extraArgs,
    cwd,
  };

  const explicitUser =
    config.uid === undefined
      ? undefined
      : { uid: config.uid, gid: config.gid ?? config.uid };
  const optionalUser =
    explicitUser === undefined && deps.getuid() === 0
      ? {
          uid: DEFAULT_BUBBLEWRAP_SANDBOX_UID,
          gid: DEFAULT_BUBBLEWRAP_SANDBOX_GID,
        }
      : undefined;
  const user = explicitUser ?? optionalUser;

  const firstProbe = await probe(
    bwrapPath,
    buildBubblewrapArgs({ ...argsInput, user }),
    deps,
  );
  if (firstProbe.ok) {
    return { bwrapPath, argsInput: { ...argsInput, user } };
  }

  if (optionalUser !== undefined) {
    const secondProbe = await probe(
      bwrapPath,
      buildBubblewrapArgs(argsInput),
      deps,
    );
    if (secondProbe.ok) {
      return { bwrapPath, argsInput };
    }
    throw new BubblewrapSandboxError(
      `bubblewrap failed to start the sandbox (with and without a user namespace).${formatStderrExcerpt(
        `${firstProbe.detail}\n${secondProbe.detail}`,
      )}`,
    );
  }

  throw new BubblewrapSandboxError(
    `bubblewrap failed to start the sandbox.${formatStderrExcerpt(firstProbe.detail)}`,
  );
}

/**
 * Outcome of a preflight probe.
 */
type ProbeResult = {
  /** Whether the sandbox started. */
  ok: boolean;
  /** Stderr or error text when it did not. */
  detail: string;
};

/**
 * Runs `bwrap <args> -- <bwrap> --version` and reports whether the sandbox
 * started. `bwrap` itself is the probe command because it is the one
 * binary known to exist at that path.
 *
 * @param bwrapPath - Absolute `bwrap` path.
 * @param args - Sandbox arguments.
 * @param deps - Host operations.
 * @returns Whether the probe succeeded, and stderr or the error on failure.
 */
async function probe(
  bwrapPath: string,
  args: readonly string[],
  deps: BubblewrapHostDeps,
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = deps.spawn(bwrapPath, [...args, '--', bwrapPath, '--version'], {
        env: withoutUndefined(deps.env),
      });
    } catch (error) {
      resolve({ ok: false, detail: String(error) });
      return;
    }

    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      finish(false, `${stderr}\nTimed out after ${PREFLIGHT_TIMEOUT_MS}ms.`);
      child.kill('SIGKILL');
    }, PREFLIGHT_TIMEOUT_MS);

    /**
     * Resolves the probe once.
     *
     * @param ok - Whether the sandbox started.
     * @param detail - Failure detail.
     */
    function finish(ok: boolean, detail: string): void {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok, detail });
      }
    }

    child.stdout.resume();
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = appendTail(stderr, chunk);
    });
    child.once('error', (error) => finish(false, String(error)));
    child.once('close', (code, signal) => {
      finish(
        code === 0,
        code === 0 ? '' : `${stderr}\nexit ${String(code ?? signal)}`,
      );
    });
  });
}

/**
 * Options for {@link createBubblewrapSpawner}.
 */
export type CreateBubblewrapSpawnerOptions = {
  /** Receives Claude Code stderr, like the SDK `stderr` option. */
  stderr?: ((data: string) => void) | undefined;
  /** The SDK `pathToClaudeCodeExecutable` option, when set. */
  pathToClaudeCodeExecutable?: string | undefined;
};

/**
 * Spawner passed to the SDK as `spawnClaudeCodeProcess`.
 */
export type BubblewrapSpawner = {
  /** Spawns Claude Code inside the sandbox. */
  spawn: (options: ClaudeSpawnOptions) => SpawnedProcess;
  /** The sandbox failure seen so far, if any. */
  getFailure: () => Error | undefined;
};

/**
 * Creates an SDK `spawnClaudeCodeProcess` function that runs the command
 * the SDK resolved inside `bwrap`.
 *
 * The SDK still talks to the process over stdio, so hooks, `canUseTool`,
 * and abort handling keep working. Failures to start `bwrap` are recorded
 * and exposed through {@link BubblewrapSpawner.getFailure} so the adapter
 * can report them as {@link BubblewrapSandboxError}.
 *
 * @param plan - Checked sandbox plan.
 * @param options - Spawner options.
 * @param deps - Host operations.
 * @returns The spawner.
 */
export function createBubblewrapSpawner(
  plan: BubblewrapSandboxPlan,
  options: CreateBubblewrapSpawnerOptions = {},
  deps: BubblewrapHostDeps = createDefaultBubblewrapHostDeps(),
): BubblewrapSpawner {
  let failure: Error | undefined;

  /**
   * Spawns the SDK-resolved command inside `bwrap`.
   *
   * @param spawnOptions - Spawn request from the SDK.
   * @returns The `bwrap` child process.
   */
  const spawnInSandbox = (spawnOptions: ClaudeSpawnOptions): SpawnedProcess => {
    const command = resolveExecutable(
      spawnOptions.command,
      spawnOptions.env.PATH ?? deps.env.PATH,
      deps,
    );
    if (command === undefined) {
      failure = new BubblewrapSandboxError(
        `Claude Code executable \`${spawnOptions.command}\` was not found or is not executable.`,
      );
      throw failure;
    }

    const executablePaths = [command];
    const script = options.pathToClaudeCodeExecutable;
    if (
      script !== undefined &&
      SCRIPT_EXTENSIONS.some((extension) => script.endsWith(extension))
    ) {
      const scriptPath = deps.realpath(script);
      if (scriptPath !== undefined) {
        executablePaths.push(path.dirname(scriptPath));
      }
    }

    for (const executablePath of executablePaths) {
      const mask = findMask(executablePath, plan.argsInput.masks);
      if (mask !== undefined) {
        failure = new SandboxConfigurationError(
          `Claude Code path ${executablePath} is hidden by bubblewrap mask ${mask.path}.`,
        );
        throw failure;
      }
    }

    const args = [
      ...buildBubblewrapArgs({ ...plan.argsInput, executablePaths }),
      '--',
      command,
      ...spawnOptions.args,
    ];
    const env = withoutUndefined(spawnOptions.env);
    delete env[BUBBLEWRAP_SANDBOX_ENV_FLAG];

    const child = deps.spawn(plan.bwrapPath, args, {
      env,
      signal: spawnOptions.signal,
    });

    const decoder = new StringDecoder('utf8');
    let stderrTail = '';
    /**
     * Records and forwards decoded stderr text.
     *
     * @param text - Decoded stderr text.
     */
    const onStderr = (text: string): void => {
      if (text.length === 0) {
        return;
      }
      stderrTail = appendTail(stderrTail, text);
      options.stderr?.(text);
    };
    child.stderr.on('data', (chunk: Buffer) => onStderr(decoder.write(chunk)));
    child.stderr.once('end', () => onStderr(decoder.end()));

    child.once('error', (error) => {
      if (error.name !== 'AbortError' && failure === undefined) {
        failure = new BubblewrapSandboxError(
          `Failed to start bubblewrap: ${error.message}`,
          { cause: error },
        );
      }
    });
    child.once('exit', (code) => {
      const bwrapLine = stderrTail
        .split('\n')
        .find((line) => line.startsWith('bwrap:'));
      if (code !== 0 && bwrapLine !== undefined && failure === undefined) {
        failure = new BubblewrapSandboxError(
          `bubblewrap failed to start the sandbox: ${bwrapLine}`,
        );
      }
    });

    return child;
  };

  return {
    spawn: spawnInSandbox,
    /**
     * Reports the recorded sandbox failure.
     *
     * @returns The failure, if any.
     */
    getFailure: (): Error | undefined => failure,
  };
}

/**
 * Resolves a configured path that must exist on the host.
 *
 * @param candidate - Absolute host path.
 * @param field - Config field name used in error messages.
 * @param deps - Host operations.
 * @returns The real path.
 * @throws {SandboxConfigurationError} When the path does not exist.
 */
function requireExistingPath(
  candidate: string,
  field: string,
  deps: Pick<BubblewrapHostDeps, 'realpath'>,
): string {
  const resolved = deps.realpath(candidate);
  if (resolved === undefined) {
    throw new SandboxConfigurationError(
      `Bubblewrap sandbox \`${field}\` path does not exist: ${candidate}`,
    );
  }
  return resolved;
}

/**
 * Finds the mask that hides a path.
 *
 * @param candidate - Absolute path.
 * @param masks - Active masks.
 * @returns The mask covering `candidate`, if any.
 */
function findMask(
  candidate: string,
  masks: readonly BubblewrapMask[],
): BubblewrapMask | undefined {
  return masks.find((mask) => isPathAtOrUnder(candidate, mask.path));
}

/**
 * Resolves a command to the real path of an executable file. Commands
 * without a slash are looked up on `searchPath`.
 *
 * @param command - Command name or path.
 * @param searchPath - `PATH` value used for bare command names.
 * @param deps - Host operations.
 * @returns The real path, or `undefined` when no executable is found.
 */
function resolveExecutable(
  command: string,
  searchPath: string | undefined,
  deps: Pick<BubblewrapHostDeps, 'isExecutable' | 'realpath'>,
): string | undefined {
  const candidates = command.includes('/')
    ? [path.resolve(command)]
    : (searchPath ?? '')
        .split(path.delimiter)
        .filter((directory) => directory.length > 0)
        .map((directory) => path.join(directory, command));

  for (const candidate of candidates) {
    if (deps.isExecutable(candidate)) {
      return deps.realpath(candidate);
    }
  }
  return undefined;
}

/**
 * Copies an environment map without `undefined` values.
 *
 * @param env - Environment map.
 * @returns A new map with only defined values.
 */
function withoutUndefined(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Appends text to a bounded tail buffer.
 *
 * @param tail - Current tail.
 * @param text - Text to append.
 * @returns The new tail, at most {@link STDERR_TAIL_LIMIT} characters.
 */
function appendTail(tail: string, text: string): string {
  const next = tail + text;
  return next.length > STDERR_TAIL_LIMIT
    ? next.slice(next.length - STDERR_TAIL_LIMIT)
    : next;
}
