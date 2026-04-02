import { LoadAPIKeyError } from '@ai-sdk/provider';

export function resolveApiKey(explicit?: string): string {
  const key = explicit ?? process.env.CODEX_REMOTE_API_KEY;
  if (!key) {
    throw new LoadAPIKeyError({
      message: 'Missing CODEX_REMOTE_API_KEY for remote Codex server.',
    });
  }
  return key;
}

export function buildUrl(baseUrl: string, path: string): string {
  const trimmedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const normalizedPath = path.startsWith('/') ? path.slice(1) : path;
  return new URL(normalizedPath, trimmedBase).toString();
}

export async function parseErrorResponse(res: Response): Promise<string> {
  const text = await res.text();
  if (!text) return `${res.status} ${res.statusText}`;
  try {
    const data = JSON.parse(text) as { error?: string; message?: string };
    return data.error || data.message || text;
  } catch {
    return text;
  }
}
