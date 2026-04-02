import { loadConfig } from './config.js';
import { handleRequest } from './router.js';

const config = loadConfig();

const server = Bun.serve({
  port: config.port,
  fetch: (req) => handleRequest(req, config),
});

console.log(`[codex-remote] listening on http://localhost:${server.port}`);
