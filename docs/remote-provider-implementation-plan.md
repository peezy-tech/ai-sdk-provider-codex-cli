# Remote Codex CLI Provider + Bun Server (Internal) — Implementation Plan

## Summary

Build a **remote execution** variant of `ai-sdk-provider-codex-cli`:

- **Client side (AI SDK consumer):** a new AI SDK v6 provider package that sends prompts/schemas/images/settings to a server and reuses the existing Codex JSONL parsing/mapping logic to implement `LanguageModelV3`.
- **Server side (VPS):** a simple **Bun HTTP server** that authenticates requests (static API key), manages **persistent git workspaces**, creates **per-run git worktrees** for concurrency, runs **`codex exec --experimental-json`**, and streams the JSONL back to the client (plus a few `server.*` JSONL lines for run metadata and reliable exit/error signaling).

This document is written as a developer/agent handoff plan: it specifies the API contract, repo/workspace model, streaming semantics, and a concrete build sequence.

---

## Goals

- Provide a **remote** provider that feels similar to the local provider:
  - Works with `generateText`, `streamText`, and `generateObject` (structured outputs).
  - Emits AI SDK v6 `LanguageModelV3StreamPart` tool events from Codex JSONL.
  - Surfaces Codex **thread id** as `sessionId` provider metadata (as today).
- Run Codex CLI **on the server** inside a **persistent workspace** cloned from a git repo.
- Support **concurrent runs** against the same workspace using **per-run worktrees**.
- Preserve changes made by Codex across runs (merge run results into a canonical workspace branch).
- Use **static API key** auth (no per-user identity).
- Stream **raw Codex JSONL** from server to client (client performs mapping/parsing).
- Keep the initial deployment simple (single VPS, no hard limits, no isolation), but design with a clear path to isolation later.

## Non-goals (initial phase)

- Multi-tenant identity, quotas, billing, auditing, retention.
- Interactive approvals / pause-resume workflows.
- Strong isolation (containers/VMs, seccomp, chroot). This is a future phase.
- Auto-fetching/updating repos after creation (ref selection is only at workspace creation).

---

## Current Codebase Notes (what we’re reusing)

The existing provider:

- Spawns `codex exec --experimental-json`, parses JSONL events, and adapts them to AI SDK `LanguageModelV3`.
- Uses:
  - `src/message-mapper.ts` to convert AI SDK messages → `{promptText, images}`
  - `src/image-utils.ts` to write temp image files for `--image`
  - `src/codex-cli-language-model.ts` for:
    - argument building (`--output-schema`, `--output-last-message`, `--add-dir`, config overrides, MCP config, etc.)
    - JSONL parsing (assistant text, tool items, usage)
    - AI SDK stream parts mapping (`tool-*`, `finish`, etc.)

For the remote provider, we keep the **same mapping/parsing behavior**, but replace “spawn Codex locally” with “fetch server stream”.

---

## Terminology

- **Workspace**: a persistent directory on the server that contains a cloned git repo and metadata. Identified by `workspaceId`.
- **Run**: a single Codex execution against a workspace. Identified by `runId`.
- **Worktree**: a per-run working directory created using `git worktree` to allow concurrent runs.
- **Session**: Codex **thread id** emitted in JSONL (`thread.started` → `thread_id`). The client provider surfaces this as `providerMetadata['codex-cli'].sessionId`.

---

## High-Level Architecture

```
AI SDK app (Node)
  |
  |  (HTTP, Bearer API key, JSON request)
  v
Bun server (VPS)
  - Workspace manager (git clone, metadata)
  - Run manager (git worktree per run)
  - Codex runner (spawn codex exec --experimental-json)
  - JSONL passthrough streaming (+ server.* JSONL)
  - Merge run branch -> workspace branch
```

Key principle: **server streams raw Codex JSONL**, client performs the same event parsing/mapping as the local provider.

---

## API Contract (Server)

### Auth

- Header: `Authorization: Bearer <API_KEY>`
- Server config: `CODEX_REMOTE_API_KEY`
- If missing/invalid: `401` JSON error.

### Content Types

- Request bodies: `application/json`
- Streaming responses: `application/x-ndjson; charset=utf-8`

### `POST /v1/workspaces`

Create a persistent workspace.

Request body:

```json
{
  "repo": "https://github.com/org/repo.git",
  "ref": "main"
}
```

Notes:
- `repo` may also be GitHub shorthand `{org_or_user}/{repo}` and must expand to `https://github.com/{org_or_user}/{repo}.git`.
- `ref` is optional. Repos are **not** auto-fetched later; the chosen ref is only applied at creation.

Response `201`:

```json
{
  "workspaceId": "uuid",
  "repoUrl": "https://github.com/org/repo.git",
  "ref": "main",
  "createdAt": "2026-01-16T00:00:00.000Z"
}
```

### `GET /v1/workspaces/:workspaceId` (optional but useful)

Return workspace metadata (repoUrl/ref, createdAt, lastRunAt, current workspace head SHA, etc.).

### `POST /v1/workspaces/:workspaceId/runs`

Start a Codex run in a per-run git worktree and stream JSONL.

Request body (recommended):

```json
{
  "model": "gpt-5.2-codex",
  "prompt": "System...\n\nHuman: ...",
  "images": [
    { "data": "data:image/png;base64,...", "mimeType": "image/png" }
  ],
  "responseFormat": { "type": "json", "schema": { "type": "object", "properties": {}, "required": [] } },
  "settings": {
    "approvalMode": "on-failure",
    "sandboxMode": "workspace-write",
    "addDirs": ["./subdir"],
    "configOverrides": { "tools.web_search": true }
  }
}
```

Response `200` (streaming NDJSON):
- Headers:
  - `x-workspace-id: <workspaceId>`
  - `x-run-id: <runId>`
- Body: line-delimited JSON values consisting of:
  1) optional `server.*` meta events (documented below)
  2) **raw Codex JSONL** from `codex exec --experimental-json` (passthrough)

### Server meta JSONL events

Because HTTP status can’t change after streaming begins, the server must provide reliable, machine-readable completion/error signals.

Recommended meta event types:

- `server.run.started`
  ```json
  { "type": "server.run.started", "workspaceId": "uuid", "runId": "uuid" }
  ```
- `server.stderr` (optional, best-effort)
  ```json
  { "type": "server.stderr", "delta": "..." }
  ```
- `server.merge.result` (optional)
  ```json
  { "type": "server.merge.result", "status": "merged|conflict|skipped", "workspaceHead": "sha" }
  ```
- `server.exit` (required)
  ```json
  { "type": "server.exit", "exitCode": 0, "signal": null }
  ```
- `server.error` (optional; for server-side failures after stream starts)
  ```json
  { "type": "server.error", "message": "..." }
  ```

### Codex output-last-message fallback (important)

The local provider can read `--output-last-message` from disk if Codex JSONL did not include an assistant message. In remote mode, the client cannot read server files, so:

- The server MUST pass `--output-last-message <runTemp>/last-message.txt`.
- If no `assistant_message` was observed in the streamed JSONL, the server SHOULD emit a **synthetic Codex-like event** at the end:
  ```json
  { "type": "item.completed", "item": { "item_type": "assistant_message", "text": "..." } }
  ```
This keeps the client parsing/mapping logic unchanged.

### Error handling rules

- If a request is invalid (bad JSON, workspace missing, invalid path, disallowed approval mode): return `4xx` JSON error (non-streaming).
- If Codex fails after the stream starts:
  - emit `server.error` (optional),
  - emit `server.exit` with non-zero `exitCode`,
  - close the stream.
- The client provider treats `server.exit.exitCode !== 0` as an AI SDK error (APICallError).

---

## Workspace + Git Model (Server)

### On-disk layout

Config: `CODEX_REMOTE_DATA_DIR` (e.g. `/var/lib/codex-remote`)

Example:

```
DATA_DIR/
  workspaces/
    <workspaceId>/
      workspace.json
      repo/                      # main clone
      runs/
        <runId>/
          run.json
          worktree/              # git worktree for this run
          tmp/                   # images/schema/last-message
      locks/
        git.lock
```

### Canonical branch strategy (“changes persist” + concurrency)

To make changes persist while allowing concurrent runs:

- Create and maintain a **workspace branch** inside the main clone, e.g. `workspace`:
  - On creation: checkout the requested `ref` (or default branch), then `git checkout -B workspace`.
  - This branch represents the workspace’s “current state”.

For each run:

1. Create a run branch from the current workspace branch HEAD:
   - `run/<runId>` (unique).
2. Create a worktree checked out to that run branch:
   - `git -C repo worktree add -b run/<runId> runs/<runId>/worktree workspace`
3. Run Codex in that worktree.
4. After the run completes:
   - If the worktree has uncommitted changes, commit them on the run branch.
   - Merge the run branch into `workspace` in the main clone.

Merge policy:
- Attempt a normal merge (`--no-ff`).
- If merge conflicts occur:
  - emit `server.merge.result` with `status=conflict`,
  - do NOT update `workspace`,
  - keep the run worktree/branch for manual inspection.

Worktree cleanup:
- If merge succeeds: remove the worktree dir and optionally delete `run/<runId>` branch (configurable).

### Locking / concurrency

Even with per-run worktrees, some git operations mutate shared state in `.git`.

Recommended:
- Use a **per-workspace git lock** (e.g., `flock` on `locks/git.lock`) around:
  - `git worktree add/remove`
  - run-branch creation/deletion
  - commit/merge operations
- Do NOT hold the lock while Codex is running (so runs can be concurrent).

---

## Run Execution Details (Server)

### Path restrictions

Client-supplied `settings.cwd` and `settings.addDirs` must be constrained:

- Define `runRoot = <workspace>/runs/<runId>/worktree`
- Interpret any client `cwd`/`addDirs` as:
  - relative paths from `runRoot`, OR
  - absolute paths ONLY if they are still under `runRoot`
- Reject request if any resolved path escapes `runRoot`.

### Approval non-interactivity constraint

Initial system has **no interactive approvals**.

Server should enforce:
- Reject `approvalMode: 'on-request' | 'untrusted'` (400) unless/until an interactive workflow exists.
- Allow:
  - `approvalMode: 'on-failure'` (default) or `'never'`
  - `fullAuto` / `dangerouslyBypassApprovalsAndSandbox` (client-controlled; dangerous)

### Codex command construction

Use the same argument semantics as the local provider, with server-side file handling:

- Base: `codex exec --experimental-json`
- Apply settings:
  - approval/sandbox (`--full-auto` / `--dangerously-...` or `-c approval_policy=...`, `-c sandbox_mode=...`)
  - `--skip-git-repo-check` unless explicitly disabled
  - reasoning + verbosity config (`-c model_reasoning_*`, `-c model_verbosity=...`)
  - `--profile`, `--oss`, `-c tools.web_search=true`
  - MCP config keys under `mcp_servers.*` and `features.rmcp_client=true`
  - `--color` if provided
  - `-m <model>`
  - `--add-dir <dir>` for each validated addDir
  - `-c <key>=<value>` for flattened `configOverrides`
- Structured output:
  - write schema JSON file, pass `--output-schema <path>`
- Images:
  - decode each `data:` URL to `<runTemp>/imgN.<ext>`, pass `--image <path>`
  - if images present, insert `--` separator before final prompt text
- Always pass `--output-last-message <runTemp>/last-message.txt`
- Prompt is the final positional arg (not stdin).

### Streaming

- Stream Codex stdout to HTTP response as bytes (passthrough).
- Optionally parse stdout lines in parallel to:
  - detect `thread.started` and capture thread id (for run.json)
  - detect any `assistant_message` event (to decide if fallback is needed)
- Optionally stream Codex stderr as `server.stderr` JSONL events.

### Persisting results

After Codex exits:

1. Fallback assistant message:
   - if no assistant message was observed, read last-message file and emit synthetic `item.completed assistant_message`.
2. Git persistence:
   - if `git status --porcelain` is non-empty:
     - `git add -A`
     - `git commit -m "codex run <runId>"` (ensure user.name/user.email are set via repo-local config or `-c`)
   - merge run branch into workspace branch
3. Emit `server.merge.result` and `server.exit`.

---

## Client Package (Remote Provider)

### Package recommendation

Create a new npm package (internal or publishable):

- Name suggestion: `ai-sdk-provider-codex-remote` (or `ai-sdk-provider-codex-cli-remote`)
- Keep provider id `provider = 'codex-cli'` so existing `providerOptions['codex-cli']` continue to work.

### Public API

Mirror local provider ergonomics:

```ts
import { codexRemote } from 'ai-sdk-provider-codex-remote';

const model = codexRemote('gpt-5.2-codex', {
  baseUrl: 'https://codex-remote.internal',
  apiKey: process.env.CODEX_REMOTE_API_KEY!,
  workspaceId: 'uuid',
  // plus normal CodexCliSettings that will be forwarded to server:
  approvalMode: 'on-failure',
  sandboxMode: 'workspace-write',
});
```

Suggested types:

- `CodexRemoteProviderSettings`:
  - `baseUrl` (required)
  - `apiKey` (required unless you support env fallback)
  - `defaultSettings?: CodexCliSettings` (forwarded to server)
  - optional `fetch?: typeof fetch` for test injection
- `CodexRemoteModelSettings extends CodexCliSettings`:
  - `workspaceId: string` (required)

Also provide a small “workspace client” helper (optional but ergonomic):

```ts
import { CodexRemoteClient } from 'ai-sdk-provider-codex-remote/client';
const client = new CodexRemoteClient({ baseUrl, apiKey });
const { workspaceId } = await client.createWorkspace({ repo: 'org/repo', ref: 'main' });
```

### Remote language model implementation

Implement `LanguageModelV3` similarly to `CodexCliLanguageModel` but replace spawn with HTTP:

- Use existing `mapMessagesToPrompt` on the client.
- Parse `providerOptions['codex-cli']` and merge with constructor settings (reuse the same merge semantics).
- Build request body `{ model, prompt, images, responseFormat, settings }`.
- For `doStream`:
  - `fetch(POST /v1/workspaces/:id/runs)` with AbortSignal support
  - Read response body stream and split by newline (buffered) to parse JSONL
  - Reuse existing Codex event → AI SDK stream mapping:
    - tool events from `item.*` tool items
    - assistant message from `item.completed assistant_message`
    - usage from `turn.completed`
    - failures from `turn.failed` / `error`
  - Additionally, parse `server.exit`:
    - if non-zero exitCode: surface as `APICallError`
  - Attach `workspaceId`/`runId` (headers) + `sessionId` (thread id) to provider metadata.
- For `doGenerate`:
  - Consume the same JSONL stream to completion, extract final assistant text, usage, and return a normal `doGenerate` response.

Compatibility note:
- The client should ignore unknown event types; therefore server `server.*` events won’t break parsing.

---

## Bun Server Implementation Plan

### Suggested module breakdown

- `src/config.ts`: env parsing, defaults, required vars
- `src/auth.ts`: API key validation
- `src/router.ts`: route matching + responses
- `src/workspaces.ts`: workspace creation/loading, metadata IO
- `src/git.ts`: git command runner + lock helpers + worktree/merge helpers
- `src/codex.ts`: codex argument builder + process runner + streaming passthrough
- `src/paths.ts`: safe path resolution under runRoot
- `src/types.ts`: request/response types (zod schemas optional)

### Git command runner

Use `Bun.spawn` (or `spawnSync`-style wrappers) for `git`, capturing output and exit codes.

### Codex runner

- Use Bun streaming to send NDJSON response.
- Parse stdout lines only to detect:
  - `thread_id` (session)
  - whether an assistant message was emitted
- Always emit a terminal `server.exit`.

---

## Testing Strategy

### Client package tests

- Unit-test JSONL parsing from a mocked `fetch` ReadableStream:
  - assistant message extraction
  - tool stream parts mapping
  - `server.exit` handling
  - headers → providerMetadata mapping

### Server tests

- Unit tests (fast):
  - repo string normalization (GitHub shorthand expansion)
  - safe path resolution (cwd/addDirs containment)
  - codex args builder (esp. `--` separator with images, schema flags)
  - git worktree/merge command generation
- Integration-ish tests:
  - start server on random port
  - replace codex binary with a fake script that emits deterministic JSONL
  - assert passthrough + server meta events + workspace/run filesystem effects

---

## Deployment (Manual VPS)

Minimal steps:

1. Install dependencies: `bun`, `git`, `@openai/codex` (or `codex` binary) on the VPS.
2. Run `codex login` once on the server (or provide `OPENAI_API_KEY` via service env).
3. Create service user and data dir:
   - `CODEX_REMOTE_DATA_DIR=/var/lib/codex-remote`
4. Set env:
   - `CODEX_REMOTE_API_KEY=...`
   - `PORT=...`
5. Run Bun server under systemd (recommended) with restart policy.

---

## Future Hardening / Next Phases

1. **Isolation**: container per run (Docker) or microVM; mount worktree as volume; network egress controls.
2. **Resource limits**: max runtime, max concurrent runs, max workspace size.
3. **Approval interactivity**: stream approval requests to client and support “approve/deny” endpoints.
4. **Repo updates**: `git fetch`/`pull` support; pinning by commit; workspace snapshots.
5. **Better merge UX**: conflict artifacts, PR creation, auto-rebase queue.

