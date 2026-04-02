import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ServerConfig, RunRequestBody, RunMeta } from './types.js';
import { requireAuth } from './auth.js';
import { jsonError, jsonResponse, ndjsonHeaders } from './http.js';
import { createWorkspace, getWorkspacePaths, readWorkspaceMeta, writeRunMeta } from './workspaces.js';
import { createRunWorktree } from './git.js';
import { buildCodexArgs } from './codex-args.js';
import { resolveAddDirs, resolveCwd } from './paths.js';
import { streamCodexRun } from './codex-runner.js';

export async function handleRequest(req: Request, config: ServerConfig): Promise<Response> {
  const authError = requireAuth(req, config.apiKey);
  if (authError) return authError;

  const url = new URL(req.url);
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'POST' && url.pathname === '/v1/workspaces') {
    return handleCreateWorkspace(req, config);
  }

  if (parts.length === 2 && parts[0] === 'v1' && parts[1].startsWith('workspaces')) {
    return jsonError(404, 'Not found');
  }

  if (parts.length === 3 && parts[0] === 'v1' && parts[1] === 'workspaces') {
    return handleGetWorkspace(parts[2], config);
  }

  if (parts.length === 4 && parts[0] === 'v1' && parts[1] === 'workspaces' && parts[3] === 'runs') {
    return handleRun(parts[2], req, config);
  }

  return jsonError(404, 'Not found');
}

async function handleCreateWorkspace(req: Request, config: ServerConfig): Promise<Response> {
  let body: { repo?: string; ref?: string } | undefined;
  try {
    body = (await req.json()) as { repo?: string; ref?: string };
  } catch {
    return jsonError(400, 'Invalid JSON body');
  }

  if (!body?.repo || typeof body.repo !== 'string') {
    return jsonError(400, 'repo is required');
  }

  try {
    const meta = await createWorkspace(config.dataDir, body.repo, body.ref);
    return jsonResponse(201, meta);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(500, message);
  }
}

async function handleGetWorkspace(workspaceId: string, config: ServerConfig): Promise<Response> {
  if (!isSafeId(workspaceId)) return jsonError(400, 'Invalid workspaceId');
  const paths = getWorkspacePaths(config.dataDir, workspaceId);
  try {
    const meta = await readWorkspaceMeta(paths.workspaceDir);
    return jsonResponse(200, meta);
  } catch {
    return jsonError(404, 'Workspace not found');
  }
}

async function handleRun(
  workspaceId: string,
  req: Request,
  config: ServerConfig,
): Promise<Response> {
  if (!isSafeId(workspaceId)) return jsonError(400, 'Invalid workspaceId');

  const paths = getWorkspacePaths(config.dataDir, workspaceId);
  try {
    await readWorkspaceMeta(paths.workspaceDir);
  } catch {
    return jsonError(404, 'Workspace not found');
  }

  let body: RunRequestBody | undefined;
  try {
    body = (await req.json()) as RunRequestBody;
  } catch {
    return jsonError(400, 'Invalid JSON body');
  }

  if (!body?.model || typeof body.model !== 'string') {
    return jsonError(400, 'model is required');
  }
  if (!body.prompt || typeof body.prompt !== 'string') {
    return jsonError(400, 'prompt is required');
  }

  const images = Array.isArray(body.images)
    ? body.images.filter((img) => img && typeof img.data === 'string')
    : [];

  const responseFormat =
    body.responseFormat && body.responseFormat.type === 'json'
      ? { type: 'json' as const, schema: body.responseFormat.schema }
      : undefined;

  const settings =
    body.settings && typeof body.settings === 'object'
      ? (body.settings as Record<string, unknown>)
      : {};
  const approvalMode = settings.approvalMode as string | undefined;
  const fullAuto = settings.fullAuto === true;
  const dangerous = settings.dangerouslyBypassApprovalsAndSandbox === true;
  if (!fullAuto && !dangerous && (approvalMode === 'on-request' || approvalMode === 'untrusted')) {
    return jsonError(400, 'approvalMode requires interactive approvals and is not supported');
  }

  const runId = randomUUID();
  const runDir = join(paths.runsDir, runId);
  const worktreeDir = join(runDir, 'worktree');
  const tmpDir = join(runDir, 'tmp');

  try {
    await mkdir(runDir, { recursive: true });
    await mkdir(tmpDir, { recursive: true });
    await createRunWorktree(paths.repoDir, worktreeDir, runId, paths.gitLockPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(500, message);
  }

  const runMeta: RunMeta = {
    runId,
    workspaceId,
    startedAt: new Date().toISOString(),
  };
  await writeRunMeta(runDir, runMeta);

  let argsResult;
  try {
    let runSettings = settings as Record<string, unknown>;
    const resolvedCwd =
      resolveCwd(worktreeDir, runSettings.cwd as string | undefined) ?? worktreeDir;
    const resolvedAddDirs = resolveAddDirs(
      worktreeDir,
      Array.isArray(runSettings.addDirs) ? (runSettings.addDirs as string[]) : undefined,
    );
    runSettings = {
      ...runSettings,
      cwd: resolvedCwd,
      ...(resolvedAddDirs ? { addDirs: resolvedAddDirs } : {}),
    };

    argsResult = buildCodexArgs({
      model: body.model,
      prompt: body.prompt,
      images,
      responseFormat,
      settings: runSettings as any,
      runTempDir: tmpDir,
      codexPath: config.codexPath,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(400, message);
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamCodexRun({
        cmd: argsResult.cmd,
        args: argsResult.args,
        cwd: argsResult.cwd ?? worktreeDir,
        runId,
        workspaceId,
        lastMessagePath: argsResult.lastMessagePath,
        runDir,
        worktreeDir,
        repoDir: paths.repoDir,
        workspaceDir: paths.workspaceDir,
        gitLockPath: paths.gitLockPath,
        controller,
      }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        controller.enqueue(
          new TextEncoder().encode(
            `${JSON.stringify({ type: 'server.error', message })}\n${JSON.stringify({
              type: 'server.exit',
              exitCode: 1,
              signal: null,
            })}\n`,
          ),
        );
        controller.close();
      });
    },
  });

  return new Response(stream, {
    status: 200,
    headers: ndjsonHeaders({
      'x-workspace-id': workspaceId,
      'x-run-id': runId,
    }),
  });
}

function isSafeId(value: string): boolean {
  if (!value) return false;
  if (value.includes('..')) return false;
  if (value.includes('/') || value.includes('\\')) return false;
  return true;
}
