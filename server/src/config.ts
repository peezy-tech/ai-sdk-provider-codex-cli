import { resolve } from 'node:path';
import type { ServerConfig } from './types.js';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const apiKey = env.CODEX_REMOTE_API_KEY;
  if (!apiKey) {
    throw new Error('CODEX_REMOTE_API_KEY must be set.');
  }

  const dataDir = resolve(env.CODEX_REMOTE_DATA_DIR ?? './.codex-remote-data');
  const port = env.PORT ? Number(env.PORT) : 8787;
  const codexPath = env.CODEX_REMOTE_CODEX_PATH;

  if (Number.isNaN(port) || port <= 0) {
    throw new Error(`Invalid PORT value: ${env.PORT ?? ''}`);
  }

  return { apiKey, dataDir, port, codexPath };
}
