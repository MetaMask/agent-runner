# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.0]

### Uncategorized

- chore: migrate to action-npm-publish v8 ([#39](https://github.com/MetaMask/agent-runner/pull/39))
- chore!: drop Node.js 22 support and use 24.x/26.x in CI
- chore: require December 2026 Node.js security releases
- chore: add Node.js 26 support

### Changed

- chore: upgrade @anthropic-ai/claude-agent-sdk to ^0.3.341 ([#41](https://github.com/MetaMask/agent-runner/pull/41))

## [0.4.0]

### Added

- feat: add optional pi agent SDK support
- Optional pi Agent SDK adapter for isolated LiteLLM runs, Docker execution, structured judging, cancellation, and turn limits.
- Provider-specific runner option types with backwards-compatible Claude defaults.

### Changed

- chore: upgrade @anthropic-ai/claude-agent-sdk to ^0.3.310 ([#31](https://github.com/MetaMask/agent-runner/pull/31))
- Apply the `on-success` Docker cleanup policy uniformly: adapters keep the container unless the run completed with a successful result.
- **Breaking for custom Claude-backed adapters:** the runner no longer injects `settingSources: []`. Add `defaultOptions: { settingSources: [] }` to custom adapters to preserve SDK-settings isolation. The built-in Claude adapter keeps this default.
- Reject judge `queryOptions` for non-Claude adapters without `runStructured()` instead of forwarding provider-native options to the legacy Claude judge. Use a separate Claude runner for customized Claude judging.
- Drop cumulative output from pi progress messages, coalesce adjacent queued updates for the same tool call, and omit heartbeats from judge transcripts.

### Fixed

- chore: patch critical and high vulnerabilities and drop Node 20 ([#33](https://github.com/MetaMask/agent-runner/pull/33))
- fix: propagate Langfuse trace names ([#32](https://github.com/MetaMask/agent-runner/pull/32))
- fix: address pi adapter review findings
- fix: make coverage deterministic and harden bridge message validation
- fix: address PR #28 review findings
- Scrub exact environment values of at least eight characters whose names match recognized sensitive fragments from pi messages and errors, Docker bridge execution errors, and judge inputs. Pi message telemetry receives scrubbed output; arbitrary names, short or encoded values, and task prompt telemetry are not covered by this heuristic.
- Share sensitive-name fragments with key-based redaction, including wallet SRPs, mnemonics, and passphrases; preserve system error fields and aggregate causes when scrubbing.
- Preserve explicitly mapped pi Docker working directories instead of replacing them with the container default.
- Preserve abort identity when Docker client close wins the event race so cancelled startup still attempts container removal.
- Keep scrubbed DOMExceptions as real DOMExceptions so telemetry span finalization cannot throw on abort errors.

## [0.3.1]

### Fixed

- fix: preserve caller-provided Langfuse session id in message handler ([#23](https://github.com/MetaMask/agent-runner/pull/23))

## [0.3.0]

### Added

- feat: add value-level redactor to telemetry span I/O ([#20](https://github.com/MetaMask/agent-runner/pull/20))

### Changed

- chore(deps): upgrade @anthropic-ai/claude-agent-sdk to ^0.3.220 ([#21](https://github.com/MetaMask/agent-runner/pull/21))

## [0.2.0]

### Added

- feat: add sandbox support (docker) ([#11](https://github.com/MetaMask/agent-runner/pull/11))
- feat: add license ([#10](https://github.com/MetaMask/agent-runner/pull/10))
- Docker sandbox runtime for the Claude adapter: agent runs can now
  execute inside a Docker container with a configurable workspace
  mount, additional bind mounts, env forwarding, network/user/`shm`
  overrides, setup commands, and cleanup policy. A bundled
  in-container bridge installs `@anthropic-ai/claude-agent-sdk` on the
  fly and streams SDK messages back to the host runner. The bridge's
  host-side command runner supports `AbortSignal` cancellation so
  early consumer termination (`break`, `iterator.return()`, or an
  `onMessage` handler error) tears the container down promptly.

## [0.1.0]

### Added

- feat: add llm as judge abstraction ([#4](https://github.com/MetaMask/agent-runner/pull/4))
- feat: add agent messages formatter util
- Initial release of `@metamask/agent-runner`
- `createAgentRunner()` factory with `runAgent()`, `flush()`, and `shutdown()` lifecycle API
- `ProviderAdapter` interface decoupling the runner from the Claude SDK — built-in `createClaudeAdapter()` translates raw SDK messages into a discriminated `AgentMessage` union with typed variants (`init`, `generation`, `tool_result`, `result`, `system`, `tool_progress`, `tool_use_summary`, `rate_limit`)
- `formatMessage()` utility for human-readable agent message output
- LLM-as-a-judge evaluation abstraction (`judge()`) with structured scoring, prompt-injection defence, and optional Langfuse score posting
- Optional Langfuse/OpenTelemetry telemetry with per-run span trees, reference-counted infrastructure, and sensitive-key redaction
- LiteLLM proxy support via `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` environment variables
- Dual CJS/ESM package output via `@ts-bridge/cli`

### Fixed

- fix: cleanup unused publish docs ([#8](https://github.com/MetaMask/agent-runner/pull/8))

[Unreleased]: https://github.com/MetaMask/agent-runner/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/MetaMask/agent-runner/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/MetaMask/agent-runner/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/MetaMask/agent-runner/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/MetaMask/agent-runner/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/MetaMask/agent-runner/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/MetaMask/agent-runner/releases/tag/v0.1.0
