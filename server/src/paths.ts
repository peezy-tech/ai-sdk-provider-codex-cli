import { resolve, sep } from 'node:path';

export function resolvePathWithinRoot(root: string, input: string): string {
  const rootPath = resolve(root);
  const resolved = resolve(rootPath, input);
  if (resolved !== rootPath && !resolved.startsWith(rootPath + sep)) {
    throw new Error(`Path escapes run root: ${input}`);
  }
  return resolved;
}

export function resolveCwd(root: string, cwd?: string): string | undefined {
  if (!cwd) return undefined;
  return resolvePathWithinRoot(root, cwd);
}

export function resolveAddDirs(root: string, addDirs?: string[]): string[] | undefined {
  if (!addDirs || addDirs.length === 0) return undefined;
  const resolved: string[] = [];
  for (const dir of addDirs) {
    if (typeof dir !== 'string' || dir.trim().length === 0) continue;
    resolved.push(resolvePathWithinRoot(root, dir));
  }
  return resolved.length ? resolved : undefined;
}
