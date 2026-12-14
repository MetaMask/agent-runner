import { query } from '@anthropic-ai/claude-agent-sdk';
import path from 'node:path';

import {
  BubblewrapSandboxError,
  SandboxConfigurationError,
} from '../errors.js';
import {
  createBubblewrapSpawner,
  prepareBubblewrapSandbox,
} from '../sandbox/bubblewrap/launcher.js';
import { normalizeBubblewrapSandboxConfig } from '../sandbox/bubblewrap/options.js';
import { runDockerClaudeBridge } from '../sandbox/docker/bridge.js';
import { createDefaultDockerCommandRunner } from '../sandbox/docker/command-runner.js';
import { createDockerSandbox } from '../sandbox/docker/lifecycle.js';
import {
  normalizeDockerSandboxConfig,
  prepareDockerSandboxRequest,
} from '../sandbox/docker/options.js';
import { shouldCloseSandbox } from '../sandbox/docker/utils.js';
import type {
  AgentMessage,
  BubblewrapSandboxConfig,
  DockerSandboxConfig,
  ProviderAdapter,
  RunConfig,
} from '../types.js';
import { translateClaudeSdkMessages } from './claude-message-translator.js';

/**
 * Creates a provider adapter backed by the Claude Agent SDK.
 *
 * The adapter supports two execution paths:
 *
 * - **Direct**: when {@link RunConfig.sandbox} is absent the SDK is
 *   invoked in-process and its messages are translated as usual.
 * - **Docker sandbox**: when {@link RunConfig.sandbox} declares a
 *   `docker` runtime, the adapter normalizes the config, prepares the
 *   JSON-safe bridge request, starts a Docker sandbox container, and
 *   streams the in-container SDK messages back through
 *   {@link translateClaudeSdkMessages}. The container is removed
 *   according to the configured cleanup policy.
 * - **Bubblewrap sandbox**: when {@link RunConfig.sandbox} declares a
 *   `bubblewrap` runtime, the SDK runs in-process as in the direct path,
 *   but the Claude Code CLI subprocess is spawned inside `bwrap` through
 *   the SDK's `spawnClaudeCodeProcess` option.
 *
 * @returns The Claude provider adapter.
 */
export function createClaudeAdapter(): ProviderAdapter {
  return {
    name: 'claude',
    // Isolated settings by default so the SDK does not read user or project
    // configuration files unless a caller opts in via run options.
    defaultOptions: { settingSources: [] },
    capabilities: { sandboxes: ['docker', 'bubblewrap'] },
    /**
     * Describes the Claude run for telemetry.
     *
     * @param options - Claude options.
     * @returns Model and turn limit.
     */
    getRunMetadata: (options) => ({
      model: options.model ?? 'unknown',
      maxTurns: options.maxTurns ?? 0,
    }),
    /**
     * Runs the Claude query and yields translated agent messages.
     *
     * Delegates raw-to-normalized message translation (including
     * merge-by-inner-message-id semantics for streamed assistant emissions)
     * to {@link translateClaudeSdkMessages}.
     *
     * @param config - The run configuration for the Claude query.
     * @yields Translated agent messages from the SDK response stream.
     */
    async *run(config: RunConfig): AsyncGenerator<AgentMessage> {
      if (config.sandbox === undefined) {
        const rawMessages = query({
          prompt: config.prompt,
          options: config.options,
        });

        yield* translateClaudeSdkMessages(rawMessages);
        return;
      }

      if (config.sandbox.type === 'bubblewrap') {
        yield* runWithBubblewrap(config, config.sandbox);
        return;
      }

      yield* runWithSandbox(config, config.sandbox);
    },
  };
}

/**
 * Runs the Claude SDK against a sandbox, yielding translated agent
 * messages.
 *
 * The generator delegates SDK execution to the in-container bridge and
 * always tears down the sandbox container according to the configured
 * cleanup policy:
 *
 * - `always`: the container is always removed.
 * - `on-success`: the container is kept when the bridge throws, so the
 *   caller can inspect it.
 * - `never`: the container is never removed by the adapter.
 *
 * @param config - The run configuration for the Claude query.
 * @param dockerSandbox - The resolved Docker sandbox configuration.
 * @yields Translated agent messages from the SDK response stream.
 */
async function* runWithSandbox(
  config: RunConfig,
  dockerSandbox: DockerSandboxConfig,
): AsyncGenerator<AgentMessage> {
  const hostCwd =
    typeof config.options.cwd === 'string' ? config.options.cwd : process.cwd();

  const normalized = normalizeDockerSandboxConfig(dockerSandbox, { hostCwd });
  const prepared = prepareDockerSandboxRequest({
    prompt: config.prompt,
    options: config.options,
    sandbox: normalized,
  });

  const commandRunner = createDefaultDockerCommandRunner();
  const handle = await createDockerSandbox(normalized, { commandRunner });

  // Cleanup runs inside a `finally` block so that *any* exit path —
  // bridge throwing, runner `onMessage` rejection causing the
  // consumer to `break`, or an explicit `iterator.return()` —
  // applies the configured cleanup policy. Cleaning up after a plain
  // try/catch would skip teardown whenever the generator was
  // returned early.
  //
  // Failure handling rules:
  // - A bridge failure (caught here) is re-thrown after `finally`.
  // - A close failure is only surfaced when the bridge ran to natural
  //   completion. On early termination or after a bridge error we
  //   swallow close failures to avoid masking the primary outcome
  //   (and because there is no clean way to throw from a generator
  //   that is already being torn down).
  let bridgeError: unknown;
  let bridgeFailed = false;
  let bridgeCompleted = false;
  let resultSucceeded = false;
  let closeError: unknown;
  let closeFailed = false;
  try {
    const bridgeMessages = runDockerClaudeBridge({
      sandbox: handle,
      config: normalized,
      commandRunner,
      request: { prompt: prepared.prompt, options: prepared.options },
    });

    for await (const message of translateClaudeSdkMessages(bridgeMessages)) {
      if (message.type === 'result') {
        resultSucceeded = message.success;
      }
      yield message;
    }
    bridgeCompleted = true;
  } catch (cause) {
    bridgeError = cause;
    bridgeFailed = true;
  } finally {
    if (
      shouldCloseSandbox(normalized.cleanup, {
        completed: bridgeCompleted,
        failed: bridgeFailed,
        succeeded: resultSucceeded,
        aborted: false,
      })
    ) {
      try {
        await handle.close();
      } catch (caughtClose) {
        closeError = caughtClose;
        closeFailed = true;
      }
    } else {
      handle.unregisterCleanup();
    }
  }

  if (bridgeFailed) {
    throw bridgeError;
  }
  if (closeFailed) {
    throw closeError;
  }
}

/**
 * Runs the Claude SDK in-process with the Claude Code CLI subprocess
 * wrapped in a bubblewrap sandbox.
 *
 * The sandbox is checked before the query starts. Any failure to start
 * `bwrap` surfaces as {@link BubblewrapSandboxError}; the run never falls
 * back to an unwrapped process.
 *
 * @param config - The run configuration for the Claude query.
 * @param sandbox - The resolved bubblewrap sandbox configuration.
 * @yields Translated agent messages from the SDK response stream.
 */
async function* runWithBubblewrap(
  config: RunConfig,
  sandbox: BubblewrapSandboxConfig,
): AsyncGenerator<AgentMessage> {
  if (config.options.spawnClaudeCodeProcess !== undefined) {
    throw new SandboxConfigurationError(
      'The bubblewrap sandbox cannot be combined with a custom `spawnClaudeCodeProcess` option.',
    );
  }

  const hostCwd =
    typeof config.options.cwd === 'string' ? config.options.cwd : process.cwd();
  const normalized = normalizeBubblewrapSandboxConfig(sandbox, { hostCwd });
  const plan = await prepareBubblewrapSandbox(normalized, {
    cwd: path.resolve(hostCwd),
  });
  const spawner = createBubblewrapSpawner(plan, {
    stderr: config.options.stderr,
    pathToClaudeCodeExecutable: config.options.pathToClaudeCodeExecutable,
  });

  try {
    yield* translateClaudeSdkMessages(
      query({
        prompt: config.prompt,
        options: {
          ...config.options,
          spawnClaudeCodeProcess: spawner.spawn,
        },
      }),
    );
  } catch (cause) {
    const failure = spawner.getFailure();
    if (failure === undefined || failure === cause) {
      throw cause;
    }
    if (failure instanceof BubblewrapSandboxError) {
      throw new BubblewrapSandboxError(failure.message, { cause });
    }
    throw failure;
  }
}
