import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeRepoUrl } from '../normalize-repo.js';
import { resolvePathWithinRoot } from '../paths.js';
import { buildCodexArgs } from '../codex-args.js';
import {
  buildWorktreeAddArgs,
  buildWorktreeRemoveArgs,
  buildBranchDeleteArgs,
  buildMergeArgs,
} from '../git.js';

describe('server utilities', () => {
  it('normalizes GitHub shorthand repos', () => {
    expect(normalizeRepoUrl('org/repo')).toBe('https://github.com/org/repo.git');
    expect(normalizeRepoUrl('https://github.com/org/repo.git')).toBe(
      'https://github.com/org/repo.git',
    );
    expect(normalizeRepoUrl('git@github.com:org/repo.git')).toBe('git@github.com:org/repo.git');
  });

  it('rejects paths that escape the run root', () => {
    const root = '/tmp/codex-root';
    expect(() => resolvePathWithinRoot(root, '../escape')).toThrow(/escapes run root/);
  });

  it('builds codex args with image separator and schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-args-test-'));
    try {
      const result = buildCodexArgs({
        model: 'gpt-5',
        prompt: 'Hello',
        images: [
          {
            data: 'data:image/png;base64,AA==',
            mimeType: 'image/png',
          },
        ],
        responseFormat: { type: 'json', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } },
        settings: {},
        runTempDir: dir,
      });

      const imageIndex = result.args.indexOf('--image');
      const separatorIndex = result.args.indexOf('--');
      expect(imageIndex).toBeGreaterThan(-1);
      expect(separatorIndex).toBeGreaterThan(imageIndex);
      expect(result.args).toContain('--output-schema');
      expect(result.args).toContain('--output-last-message');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds git command arguments for worktrees and merges', () => {
    expect(buildWorktreeAddArgs('/repo', '/repo/run', 'run-1')).toEqual([
      '-C',
      '/repo',
      'worktree',
      'add',
      '-b',
      'run/run-1',
      '/repo/run',
      'workspace',
    ]);
    expect(buildWorktreeRemoveArgs('/repo', '/repo/run')).toEqual([
      '-C',
      '/repo',
      'worktree',
      'remove',
      '--force',
      '/repo/run',
    ]);
    expect(buildBranchDeleteArgs('/repo', 'run-1')).toEqual([
      '-C',
      '/repo',
      'branch',
      '-D',
      'run/run-1',
    ]);
    expect(buildMergeArgs('/repo', 'run-1')).toEqual([
      '-C',
      '/repo',
      'merge',
      '--no-ff',
      'run/run-1',
    ]);
  });
});
