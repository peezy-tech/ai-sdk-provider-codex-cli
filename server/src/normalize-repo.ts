export function normalizeRepoUrl(repo: string): string {
  const trimmed = repo.trim();
  if (!trimmed) {
    throw new Error('repo is required');
  }

  if (trimmed.includes('://') || trimmed.startsWith('git@')) {
    return trimmed;
  }

  if (/^[\w.-]+\/[\w.-]+$/.test(trimmed)) {
    return `https://github.com/${trimmed}.git`;
  }

  throw new Error('Invalid repo URL');
}
