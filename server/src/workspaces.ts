import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeRepoUrl } from './normalize-repo.js';
import { runGit, WORKSPACE_BRANCH } from './git.js';
import type { RunMeta, WorkspaceMeta } from './types.js';

export interface WorkspacePaths {
  workspaceDir: string;
  repoDir: string;
  runsDir: string;
  locksDir: string;
  gitLockPath: string;
}

export function getWorkspacePaths(dataDir: string, workspaceId: string): WorkspacePaths {
  const workspaceDir = join(dataDir, 'workspaces', workspaceId);
  return {
    workspaceDir,
    repoDir: join(workspaceDir, 'repo'),
    runsDir: join(workspaceDir, 'runs'),
    locksDir: join(workspaceDir, 'locks'),
    gitLockPath: join(workspaceDir, 'locks', 'git.lock'),
  };
}

export async function createWorkspace(
  dataDir: string,
  repo: string,
  ref?: string,
): Promise<WorkspaceMeta> {
  const workspaceId = randomUUID();
  const paths = getWorkspacePaths(dataDir, workspaceId);
  const repoUrl = normalizeRepoUrl(repo);

  await mkdir(paths.workspaceDir, { recursive: true });
  await mkdir(paths.runsDir, { recursive: true });
  await mkdir(paths.locksDir, { recursive: true });

  await runGit(['clone', '--', repoUrl, paths.repoDir]);
  if (ref) {
    await runGit(['-C', paths.repoDir, 'checkout', ref]);
  }
  await runGit(['-C', paths.repoDir, 'checkout', '-B', WORKSPACE_BRANCH]);

  const head = await runGit(['-C', paths.repoDir, 'rev-parse', 'HEAD']);
  const meta: WorkspaceMeta = {
    workspaceId,
    repoUrl,
    ref,
    createdAt: new Date().toISOString(),
    ...(head.stdout.trim() ? { workspaceHead: head.stdout.trim() } : {}),
  };
  await writeWorkspaceMeta(paths.workspaceDir, meta);
  return meta;
}

export async function readWorkspaceMeta(workspaceDir: string): Promise<WorkspaceMeta> {
  const raw = await readFile(join(workspaceDir, 'workspace.json'), 'utf8');
  return JSON.parse(raw) as WorkspaceMeta;
}

export async function writeWorkspaceMeta(workspaceDir: string, meta: WorkspaceMeta): Promise<void> {
  await writeFile(join(workspaceDir, 'workspace.json'), JSON.stringify(meta, null, 2));
}

export async function updateWorkspaceMeta(
  workspaceDir: string,
  patch: Partial<WorkspaceMeta>,
): Promise<WorkspaceMeta> {
  const current = await readWorkspaceMeta(workspaceDir);
  const next = { ...current, ...patch };
  await writeWorkspaceMeta(workspaceDir, next);
  return next;
}

export async function writeRunMeta(runDir: string, meta: RunMeta): Promise<void> {
  await writeFile(join(runDir, 'run.json'), JSON.stringify(meta, null, 2));
}

export async function updateRunMeta(runDir: string, patch: Partial<RunMeta>): Promise<RunMeta> {
  const raw = await readFile(join(runDir, 'run.json'), 'utf8');
  const current = JSON.parse(raw) as RunMeta;
  const next = { ...current, ...patch };
  await writeRunMeta(runDir, next);
  return next;
}
