/**
 * Default image used when running an agent inside a Docker sandbox.
 *
 * Adapters may override this via {@link DockerSandboxConfig.image}, but most
 * setups should rely on the bundled template image which already ships with
 * Node.js, the Claude Agent SDK runtime, and a writable workspace mount.
 */
export const DEFAULT_DOCKER_SANDBOX_IMAGE = 'docker/sandbox-templates:shell';

/**
 * Default mount point used when the host workspace is bind-mounted into the
 * sandbox container. Resolved configurations apply this when
 * {@link DockerSandboxWorkspace.containerPath} is not set.
 */
export const DEFAULT_DOCKER_SANDBOX_WORKSPACE_PATH = '/workspace';

/**
 * Environment variables forwarded from the host process into the sandbox
 * container by default.
 *
 * The list focuses on values required for the agent to talk to Anthropic and
 * any corporate proxy: API/auth credentials and standard proxy variables.
 * Consumers can opt out entirely by setting
 * {@link DockerSandboxConfig.forwardEnv} to `false` or narrow the list by
 * providing their own array.
 */
export const DEFAULT_DOCKER_SANDBOX_FORWARD_ENV: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
] as const;

/**
 * Describes a single bind mount to add to the sandbox container.
 *
 * Both paths are forwarded verbatim to the container runtime, so the host
 * path must already exist and be accessible to the user creating the
 * container.
 */
export type DockerSandboxMount = {
  /** Absolute path on the host machine to mount into the container. */
  hostPath: string;
  /** Absolute path inside the container where the host path is mounted. */
  containerPath: string;
  /**
   * When `true`, mounts the path read-only. Defaults to `false` so the agent
   * can write back to the host workspace.
   */
  readOnly?: boolean;
};

/**
 * Configuration for the primary workspace mount.
 *
 * Setting {@link DockerSandboxConfig.workspace} to `false` disables the
 * implicit workspace mount entirely.
 */
export type DockerSandboxWorkspace = {
  /**
   * Absolute path on the host to mount as the workspace. When omitted, the
   * adapter falls back to the current working directory.
   */
  hostPath?: string;
  /**
   * Absolute path inside the container where the workspace is mounted.
   * Defaults to {@link DEFAULT_DOCKER_SANDBOX_WORKSPACE_PATH}.
   */
  containerPath?: string;
  /** When `true`, mounts the workspace read-only. Defaults to `false`. */
  readOnly?: boolean;
};

/**
 * Controls how the in-container bridge between the host runner and the
 * sandboxed Claude Agent SDK is installed and invoked.
 */
export type DockerSandboxBridgeConfig = {
  /**
   * When `true`, the runner installs the bridge runtime inside the container
   * before each run. Defaults to `true` when the configured image does not
   * already ship with it.
   */
  install?: boolean;
  /** Path or command used to execute Node.js inside the container. */
  nodeCommand?: string;
  /** Path or command used to execute npm inside the container. */
  npmCommand?: string;
  /** Version of `@anthropic-ai/claude-agent-sdk` to install for the bridge. */
  sdkVersion?: string;
};

/**
 * When the runner should remove the sandbox container after a run.
 *
 * - `always`  Remove the container regardless of outcome.
 * - `on-success`  Keep the container unless the run completed with a
 *   successful result, so failed or interrupted runs can be inspected.
 *   Kept containers retain their environment variables, which
 *   may include forwarded secrets. See the security note on
 *   {@link DockerSandboxConfig.envFile}.
 * - `never`  Always keep the container; the caller is responsible for
 *   removing it. Kept containers retain their environment variables, which
 *   may include forwarded secrets. See the security note on
 *   {@link DockerSandboxConfig.envFile}.
 */
export type DockerSandboxCleanupPolicy = 'always' | 'on-success' | 'never';

/**
 * Configuration for running an agent inside a Docker sandbox container.
 *
 * All fields except {@link DockerSandboxConfig.type} are optional; the
 * runner fills in defaults during configuration resolution.
 */
export type DockerSandboxConfig = {
  /** Discriminant identifying this configuration as a Docker sandbox. */
  type: 'docker';
  /**
   * Container image to use. Defaults to {@link DEFAULT_DOCKER_SANDBOX_IMAGE}
   * when not provided.
   */
  image?: string;
  /**
   * Workspace mount configuration, or `false` to disable the implicit
   * workspace mount entirely.
   */
  workspace?: DockerSandboxWorkspace | false;
  /** Working directory inside the container for the agent process. */
  workdir?: string;
  /** Additional bind mounts to add to the container. */
  mounts?: DockerSandboxMount[];
  /**
   * Environment variables to set inside the container. A value of
   * `undefined` deletes a previously merged entry, allowing run-level
   * configs to mask runner-level defaults.
   */
  env?: Record<string, string | undefined>;
  /**
   * Names of host environment variables to forward into the container.
   * Defaults to {@link DEFAULT_DOCKER_SANDBOX_FORWARD_ENV} when omitted.
   * Pass `false` to disable forwarding entirely.
   */
  forwardEnv?: readonly string[] | false;
  /** Container network mode forwarded to the runtime (e.g. `host`, `none`). */
  network?: string;
  /**
   * Container user. `current` resolves to the host user/group at runtime so
   * files written into mounts retain host ownership; `false` disables the
   * user override and runs as the image default.
   */
  user?: string | 'current' | false;
  /**
   * Size of `/dev/shm` (e.g. `512m`, `2g`). Preferred over passing
   * `--shm-size` through {@link DockerSandboxConfig.unsafeDockerArgs}.
   */
  shmSize?: string;
  /**
   * Memory limit for the container (e.g. `'4g'`, `'512m'`). Forwarded
   * as `--memory` to the container runtime. When omitted, no memory
   * limit is applied.
   */
  memory?: string;
  /**
   * Additional raw arguments forwarded to the container runtime. Provided
   * as an escape hatch; entries are not validated and bypass other
   * safety checks, hence the `unsafe` prefix.
   *
   * **Security warning:** The following flags defeat container isolation
   * and should only be used when the security implications are fully
   * understood:
   *
   * - `--privileged` — grants the container almost all host capabilities.
   * - `--cap-add` — re-adds dropped Linux capabilities.
   * - `-v /var/run/docker.sock:...` — exposes the Docker daemon to the
   *   container, enabling host breakout.
   * - `--pid=host` / `--network=host` / `--ipc=host` — shares the host
   *   namespace, breaking process/network/IPC isolation.
   * - `--security-opt apparmor:unconfined` / `--security-opt seccomp:unconfined`
   *   — disables mandatory access-control profiles.
   *
   * The normalizer emits a `console.warn` when any of these patterns are
   * detected. Treat warnings as a review-required signal.
   */
  unsafeDockerArgs?: string[];
  /**
   * Shell commands executed inside the container before the agent starts.
   * Useful for installing extra dependencies or seeding state.
   */
  setupCommands?: string[];
  /**
   * Absolute path to a Docker-compatible env file on the host. When
   * provided, the file is passed to the container runtime via
   * `--env-file` so that secrets never appear in process argv or error
   * messages. The file must follow the Docker env-file format
   * (`KEY=value`, one per line).
   *
   * This is the recommended way to forward secrets into the container.
   * Variables defined in the env file take effect **before** any
   * explicit {@link DockerSandboxConfig.env} entries are applied, so
   * explicit values win on key collisions.
   *
   * **Security note:** Using `envFile` (or the auto-generated temp env
   * file created for {@link DockerSandboxConfig.env} and
   * {@link DockerSandboxConfig.forwardEnv}) prevents secrets from
   * appearing in `ps` output, error messages, and Docker argv.
   * However, Docker stores environment variables in the container
   * metadata. When {@link DockerSandboxConfig.cleanup} is set to
   * `'on-success'` or `'never'`, the kept container's environment
   * remains inspectable via `docker inspect`. For maximum security, use
   * `cleanup: 'always'` (the default) when forwarding sensitive
   * credentials.
   */
  envFile?: string;
  /** Container cleanup policy. Defaults to `always`. */
  cleanup?: DockerSandboxCleanupPolicy;
  /** Bridge runtime configuration. */
  bridge?: DockerSandboxBridgeConfig;
};

/**
 * Default `HOME` inside a bubblewrap sandbox when
 * {@link BubblewrapSandboxConfig.home} is not set. It is a fresh tmpfs
 * mounted under the sandbox's private `/tmp`, so nothing written there
 * reaches the host or survives the run.
 */
export const DEFAULT_BUBBLEWRAP_SANDBOX_HOME = '/tmp/agent-home';

/**
 * User ID the agent runs as inside a bubblewrap sandbox when the host
 * process runs as root, no {@link BubblewrapSandboxConfig.uid} is set, and
 * the host allows user namespaces.
 */
export const DEFAULT_BUBBLEWRAP_SANDBOX_UID = 1000;

/**
 * Group ID paired with {@link DEFAULT_BUBBLEWRAP_SANDBOX_UID}.
 */
export const DEFAULT_BUBBLEWRAP_SANDBOX_GID = 1000;

/**
 * Configuration for running the Claude Code process inside a
 * [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`) sandbox
 * on the host. Linux only.
 *
 * Unlike the Docker sandbox, the SDK keeps running in the host process and
 * only the Claude Code CLI subprocess is wrapped, so hooks, `canUseTool`,
 * abort controllers, and other host-side callbacks keep working.
 *
 * The host filesystem is visible read-only by default. `/tmp` and `HOME`
 * are private tmpfs mounts, and the agent gets its own PID, IPC, and UTS
 * namespaces with all capabilities dropped. `CLAUDE_CODE_BUBBLEWRAP=1` is
 * set inside the sandbox only.
 *
 * All fields except {@link BubblewrapSandboxConfig.type} are optional.
 */
export type BubblewrapSandboxConfig = {
  /** Discriminant identifying this configuration as a bubblewrap sandbox. */
  type: 'bubblewrap';
  /**
   * Host paths bound read-write at the same location inside the sandbox.
   * Relative paths resolve against the run's `cwd`. Nothing is writable by
   * default, including the working directory.
   */
  readWrite?: string[];
  /**
   * Host paths bound read-only at the same location. Useful to lock a
   * subpath of a `readWrite` entry (for example `<repo>/.git`) or to
   * re-expose a path under the private `/tmp`.
   */
  readOnly?: string[];
  /**
   * Host paths hidden from the agent. Directories are replaced with an
   * empty read-only tmpfs. Files and sockets are covered with `/dev/null`,
   * so opening them fails. Paths that do not exist when the run starts are
   * skipped.
   *
   * Use this for credentials that would otherwise be visible through the
   * read-only root, such as a mounted GitHub App key, an identity socket
   * directory, or root's home. Unlike the other array fields, per-run
   * masks are added to the runner-level masks rather than replacing them.
   */
  mask?: string[];
  /**
   * Host directory bound read-write and used as `HOME` and the parent of
   * `CLAUDE_CONFIG_DIR`. Set it to keep Claude config and sessions between
   * runs. Defaults to a fresh tmpfs at {@link DEFAULT_BUBBLEWRAP_SANDBOX_HOME}.
   */
  home?: string;
  /**
   * User ID inside the sandbox. Setting `uid` or `gid` requires the host to
   * allow user namespaces (`--unshare-user`); the run fails otherwise.
   *
   * When unset and the host runs as root, the agent runs as
   * {@link DEFAULT_BUBBLEWRAP_SANDBOX_UID} if user namespaces are available
   * and as root with no capabilities if they are not. When unset and the
   * host is not root, the agent keeps the host user ID.
   */
  uid?: number;
  /** Group ID inside the sandbox. Defaults to `uid` when only `uid` is set. */
  gid?: number;
  /**
   * When `true` (the default), the sandbox shares the host network so the
   * agent can reach the model API and loopback services. `false` adds
   * `--unshare-net`, which leaves only an isolated loopback interface.
   */
  shareNetwork?: boolean;
  /**
   * Extra `bwrap` arguments inserted after the generated mounts and before
   * the command. An escape hatch: entries are not validated and can weaken
   * the sandbox.
   */
  extraArgs?: string[];
  /** Path to the `bwrap` binary. Defaults to `bwrap` on `PATH`. */
  bwrapPath?: string;
};

/**
 * Union of all supported sandbox configurations, discriminated on `type`.
 *
 * Custom runtimes cannot be added without changing core runner types.
 */
export type SandboxConfig = DockerSandboxConfig | BubblewrapSandboxConfig;
