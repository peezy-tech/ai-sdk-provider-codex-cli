import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import type { MergeStatus } from './types.js';

const WORKSPACE_BRANCH = 'workspace';

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function runGit(args: string[], options: { cwd?: string } = {}): Promise<CommandResult> {
  const bunRuntime = (globalThis as { Bun?: any }).Bun;
  if (bunRuntime) {
    const proc = bunRuntime.spawn(['git', ...args], {
      cwd: options.cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  return new Promise<CommandResult>((resolve) => {
    const child = spawn('git', args, { cwd: options.cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('close', (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 0 });
    });
  });
}

export async function withWorkspaceLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  await acquireLock(lockPath);
  try {
    return await fn();
  } finally {
    await releaseLock(lockPath);
  }
}

async function acquireLock(lockPath: string): Promise<void> {
  while (true) {
    try {
      await mkdir(lockPath);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'EEXIST') throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

async function releaseLock(lockPath: string): Promise<void> {
  await rm(lockPath, { recursive: true, force: true });
}

export async function createRunWorktree(
  repoDir: string,
  worktreeDir: string,
  runId: string,
  lockPath: string,
): Promise<void> {
  await withWorkspaceLock(lockPath, async () => {
    await runGit(buildWorktreeAddArgs(repoDir, worktreeDir, runId));
  });
}

export async function commitRunChanges(
  worktreeDir: string,
  runId: string,
  lockPath: string,
): Promise<boolean> {
  const status = await runGit(['-C', worktreeDir, 'status', '--porcelain']);
  if (!status.stdout.trim()) return false;

  await withWorkspaceLock(lockPath, async () => {
    await runGit(['-C', worktreeDir, 'add', '-A']);
    await runGit([
      '-C',
      worktreeDir,
      '-c',
      'user.email=codex@local',
      '-c',
      'user.name=Codex',
      'commit',
      '-m',
      `codex run ${runId}`,
    ]);
  });

  return true;
}

export async function mergeRunBranch(
  repoDir: string,
  runId: string,
  lockPath: string,
): Promise<{ status: MergeStatus; workspaceHead?: string }> {
  const branchName = `run/${runId}`;
  return withWorkspaceLock(lockPath, async () => {
    await runGit(['-C', repoDir, 'checkout', WORKSPACE_BRANCH]);
    const mergeResult = await runGit(buildMergeArgs(repoDir, runId));
    if (mergeResult.exitCode !== 0) {
      await runGit(['-C', repoDir, 'merge', '--abort']);
      return { status: 'conflict' };
    }
    const headResult = await runGit(['-C', repoDir, 'rev-parse', 'HEAD']);
    const head = headResult.stdout.trim();
    return { status: 'merged', ...(head ? { workspaceHead: head } : {}) };
  });
}

export async function removeWorktree(
  repoDir: string,
  worktreeDir: string,
  runId: string,
  lockPath: string,
): Promise<void> {
  await withWorkspaceLock(lockPath, async () => {
    await runGit(buildWorktreeRemoveArgs(repoDir, worktreeDir));
    await runGit(buildBranchDeleteArgs(repoDir, runId));
  });
}

export { WORKSPACE_BRANCH };

export function buildWorktreeAddArgs(repoDir: string, worktreeDir: string, runId: string): string[] {
  const branchName = `run/${runId}`;
  return ['-C', repoDir, 'worktree', 'add', '-b', branchName, worktreeDir, WORKSPACE_BRANCH];
}

export function buildWorktreeRemoveArgs(repoDir: string, worktreeDir: string): string[] {
  return ['-C', repoDir, 'worktree', 'remove', '--force', worktreeDir];
}

export function buildBranchDeleteArgs(repoDir: string, runId: string): string[] {
  const branchName = `run/${runId}`;
  return ['-C', repoDir, 'branch', '-D', branchName];
}

export function buildMergeArgs(repoDir: string, runId: string): string[] {
  const branchName = `run/${runId}`;
  return ['-C', repoDir, 'merge', '--no-ff', branchName];
}
