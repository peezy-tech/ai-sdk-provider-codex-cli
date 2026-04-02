import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { ReadableStreamDefaultController } from 'node:stream/web';
import { toNdjsonLine } from './http.js';
import { commitRunChanges, mergeRunBranch, removeWorktree } from './git.js';
import { updateRunMeta, updateWorkspaceMeta } from './workspaces.js';
import type { MergeStatus, RunMeta, WorkspaceMeta } from './types.js';

interface SpawnResult {
  stdout: ReadableStream<Uint8Array> | Readable;
  stderr: ReadableStream<Uint8Array> | Readable;
  exited: Promise<number>;
}

export async function streamCodexRun(params: {
  cmd: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  runId: string;
  workspaceId: string;
  lastMessagePath: string;
  runDir: string;
  worktreeDir: string;
  repoDir: string;
  workspaceDir: string;
  gitLockPath: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
}): Promise<void> {
  const {
    cmd,
    args,
    cwd,
    env,
    runId,
    workspaceId,
    lastMessagePath,
    runDir,
    worktreeDir,
    repoDir,
    workspaceDir,
    gitLockPath,
    controller,
  } = params;

  const encoder = new TextEncoder();

  const send = (payload: unknown) => controller.enqueue(toNdjsonLine(payload));

  send({ type: 'server.run.started', workspaceId, runId });

  let assistantMessageSeen = false;
  let threadId: string | undefined;
  let exitCode = 1;

  try {
    const proc = spawnProcess(cmd, args, { cwd, env });

    const stdoutTask = readLines(proc.stdout, (line) => {
      controller.enqueue(encoder.encode(line + '\n'));
      const event = safeJsonParse(line);
      if (!event || typeof event.type !== 'string') return;
      if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
        threadId = event.thread_id;
      }
      if (event.type === 'session.created' && typeof event.session_id === 'string') {
        threadId = event.session_id;
      }
      if (
        event.type === 'item.completed' &&
        getItemType(event.item) === 'assistant_message' &&
        typeof event.item?.text === 'string'
      ) {
        assistantMessageSeen = true;
      }
    });

    const stderrTask = readLines(proc.stderr, (line) => {
      send({ type: 'server.stderr', delta: line });
    });

    exitCode = await proc.exited;
    await stdoutTask;
    await stderrTask;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    send({ type: 'server.error', message });
    send({ type: 'server.exit', exitCode: 1, signal: null });
    await updateRunMeta(runDir, {
      completedAt: new Date().toISOString(),
      exitCode: 1,
    });
    controller.close();
    return;
  }

  if (!assistantMessageSeen) {
    const fallback = readLastMessage(lastMessagePath);
    if (fallback) {
      controller.enqueue(
        encoder.encode(
          `${JSON.stringify({
            type: 'item.completed',
            item: { item_type: 'assistant_message', text: fallback },
          })}\n`,
        ),
      );
    }
  }

  let mergeStatus: MergeStatus = 'skipped';
  let workspaceHead: string | undefined;

  try {
    const committed = await commitRunChanges(worktreeDir, runId, gitLockPath);
    if (committed) {
      const mergeResult = await mergeRunBranch(repoDir, runId, gitLockPath);
      mergeStatus = mergeResult.status;
      workspaceHead = mergeResult.workspaceHead;
      if (mergeStatus === 'merged') {
        await removeWorktree(repoDir, worktreeDir, runId, gitLockPath);
      }
    } else {
      await removeWorktree(repoDir, worktreeDir, runId, gitLockPath);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    send({ type: 'server.error', message });
  }

  const runPatch: Partial<RunMeta> = {
    completedAt: new Date().toISOString(),
    exitCode,
    mergeStatus,
    ...(workspaceHead ? { workspaceHead } : {}),
    ...(threadId ? { threadId } : {}),
  };
  await updateRunMeta(runDir, runPatch);

  const workspacePatch: Partial<WorkspaceMeta> = {
    lastRunAt: new Date().toISOString(),
    ...(workspaceHead ? { workspaceHead } : {}),
  };
  await updateWorkspaceMeta(workspaceDir, workspacePatch);

  if (mergeStatus !== 'skipped') {
    send({
      type: 'server.merge.result',
      status: mergeStatus,
      ...(workspaceHead ? { workspaceHead } : {}),
    });
  }

  send({ type: 'server.exit', exitCode, signal: null });
  controller.close();
}

function spawnProcess(
  cmd: string,
  args: string[],
  options: { cwd: string; env?: Record<string, string> },
): SpawnResult {
  const bunRuntime = (globalThis as { Bun?: any }).Bun;
  if (bunRuntime) {
    const proc = bunRuntime.spawn([cmd, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      stdout: proc.stdout,
      stderr: proc.stderr,
      exited: proc.exited,
    };
  }

  const child = spawn(cmd, args, { cwd: options.cwd, env: options.env });
  const exited = new Promise<number>((resolve) => {
    child.on('close', (code) => resolve(code ?? 0));
  });
  return {
    stdout: child.stdout as Readable,
    stderr: child.stderr as Readable,
    exited,
  };
}

async function readLines(
  stream: ReadableStream<Uint8Array> | Readable,
  onLine: (line: string) => void,
): Promise<void> {
  let buffer = '';
  const decoder = new TextDecoder();

  if (typeof (stream as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (stream as ReadableStream<Uint8Array>).getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = flushLines(buffer, onLine);
    }
    buffer += decoder.decode();
    flushLines(buffer, onLine);
    return;
  }

  for await (const chunk of stream as Readable) {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString();
    buffer = flushLines(buffer, onLine);
  }
  flushLines(buffer, onLine);
}

function flushLines(buffer: string, onLine: (line: string) => void): string {
  let idx = buffer.indexOf('\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    if (line.trim()) onLine(line);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
  }
  return buffer;
}

function safeJsonParse(line: string): any | undefined {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function getItemType(item?: Record<string, unknown>): string | undefined {
  if (!item) return undefined;
  const legacy = typeof item.item_type === 'string' ? (item.item_type as string) : undefined;
  const current = typeof item.type === 'string' ? (item.type as string) : undefined;
  return legacy ?? current;
}

function readLastMessage(path: string): string | undefined {
  try {
    const text = readFileSync(path, 'utf8');
    return text.trim();
  } catch {
    return undefined;
  }
}
