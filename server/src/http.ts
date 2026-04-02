export function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...(headers ?? {}),
    },
  });
}

export function jsonError(status: number, message: string): Response {
  return jsonResponse(status, { error: message });
}

export function ndjsonHeaders(extra?: Record<string, string>): HeadersInit {
  return {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    ...(extra ?? {}),
  };
}

export function toNdjsonLine(payload: unknown): Uint8Array {
  const text = `${JSON.stringify(payload)}\n`;
  return new TextEncoder().encode(text);
}
