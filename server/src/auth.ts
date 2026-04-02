import { jsonError } from './http.js';

export function requireAuth(req: Request, apiKey: string): Response | null {
  const auth = req.headers.get('authorization') ?? '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match || match[1] !== apiKey) {
    return jsonError(401, 'Unauthorized');
  }
  return null;
}
