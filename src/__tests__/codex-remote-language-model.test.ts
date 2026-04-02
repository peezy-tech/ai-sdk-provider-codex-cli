import { describe, it, expect, vi } from 'vitest';
import { CodexRemoteLanguageModel } from '../remote/codex-remote-language-model.js';
import { APICallError } from '@ai-sdk/provider';

function makeNdjsonStream(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line + '\n'));
      }
      controller.close();
    },
  });
}

function makeMockFetch(lines: string[], headers?: Record<string, string>) {
  return vi.fn(async () => {
    return new Response(makeNdjsonStream(lines), {
      status: 200,
      headers: headers ?? {},
    });
  });
}

describe('CodexRemoteLanguageModel', () => {
  it('doGenerate returns text and metadata from remote JSONL stream', async () => {
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-remote' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'Hello remote' },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 3 } }),
      JSON.stringify({ type: 'server.exit', exitCode: 0, signal: null }),
    ];
    const fetchImpl = makeMockFetch(lines, {
      'x-workspace-id': 'workspace-1',
      'x-run-id': 'run-1',
    });

    const model = new CodexRemoteLanguageModel({
      id: 'gpt-5',
      baseUrl: 'https://example.test',
      apiKey: 'test',
      workspaceId: 'workspace-1',
      settings: {},
      fetchImpl,
    });

    const res = await model.doGenerate({ prompt: [{ role: 'user', content: 'Say hi' }] as any });
    expect(res.content[0]).toMatchObject({ type: 'text', text: 'Hello remote' });
    expect(res.providerMetadata?.['codex-cli']).toMatchObject({
      sessionId: 'thread-remote',
      workspaceId: 'workspace-1',
      runId: 'run-1',
    });
    expect(res.usage).toMatchObject({
      inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 3, text: undefined, reasoning: undefined },
    });
  });

  it('doStream yields response metadata, text, and finish', async () => {
    const lines = [
      JSON.stringify({ type: 'server.run.started', workspaceId: 'workspace-2', runId: 'run-2' }),
      JSON.stringify({ type: 'thread.started', thread_id: 'thread-stream' }),
      JSON.stringify({
        type: 'item.completed',
        item: { item_type: 'assistant_message', text: 'Stream hello' },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 1 } }),
      JSON.stringify({ type: 'server.exit', exitCode: 0, signal: null }),
    ];
    const fetchImpl = makeMockFetch(lines, {
      'x-workspace-id': 'workspace-2',
      'x-run-id': 'run-2',
    });

    const model = new CodexRemoteLanguageModel({
      id: 'gpt-5',
      baseUrl: 'https://example.test',
      apiKey: 'test',
      workspaceId: 'workspace-2',
      settings: {},
      fetchImpl,
    });

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: 'Say hi' }] as any,
    });

    const received: any[] = [];
    for await (const part of stream as ReadableStream<any>) {
      received.push(part);
    }

    const types = received.map((p) => p.type);
    expect(types).toContain('response-metadata');
    expect(types).toContain('text-delta');
    expect(types).toContain('finish');

    const metadata = received.find((p) => p.type === 'response-metadata');
    expect(metadata?.providerMetadata?.['codex-cli']).toMatchObject({
      workspaceId: 'workspace-2',
      runId: 'run-2',
    });
  });

  it('doGenerate surfaces server exit errors', async () => {
    const lines = [JSON.stringify({ type: 'server.exit', exitCode: 2, signal: null })];
    const fetchImpl = makeMockFetch(lines);

    const model = new CodexRemoteLanguageModel({
      id: 'gpt-5',
      baseUrl: 'https://example.test',
      apiKey: 'test',
      workspaceId: 'workspace-3',
      settings: {},
      fetchImpl,
    });

    await expect(
      model.doGenerate({ prompt: [{ role: 'user', content: 'Boom' }] as any }),
    ).rejects.toBeInstanceOf(APICallError);
  });
});
