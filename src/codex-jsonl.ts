import type {
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
  JSONObject,
} from '@ai-sdk/provider';
import type { ReadableStreamDefaultController } from 'node:stream/web';

// Experimental JSON event format from --experimental-json
export interface ExperimentalJsonEvent {
  type?: string;
  session_id?: string;
  thread_id?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cached_input_tokens?: number;
  };
  item?: {
    id?: string;
    item_type?: string;
    text?: string;
    [k: string]: unknown;
  };
  message?: string;
  error?: {
    message?: string;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

export type ExperimentalJsonItem = NonNullable<ExperimentalJsonEvent['item']>;

/**
 * Creates a zero-initialized usage object for AI SDK v6 stable.
 */
export function createEmptyCodexUsage(): LanguageModelV3Usage {
  return {
    inputTokens: {
      total: 0,
      noCache: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: {
      total: 0,
      text: undefined,
      reasoning: undefined,
    },
    raw: undefined,
  };
}

/**
 * Maps Codex CLI finish states to AI SDK v6 stable finish reason format.
 */
export function mapCodexCliFinishReason(reason?: string): LanguageModelV3FinishReason {
  switch (reason) {
    case 'stop':
    case 'end_turn':
    case undefined:
      return { unified: 'stop', raw: reason };
    case 'length':
    case 'max_tokens':
      return { unified: 'length', raw: reason };
    case 'content_filter':
      return { unified: 'content-filter', raw: reason };
    case 'tool_calls':
      return { unified: 'tool-calls', raw: reason };
    case 'error':
      return { unified: 'error', raw: reason };
    default:
      return { unified: 'other', raw: reason };
  }
}

export function parseExperimentalJsonEvent(line: string): ExperimentalJsonEvent | undefined {
  try {
    return JSON.parse(line) as ExperimentalJsonEvent;
  } catch {
    return undefined;
  }
}

export function extractUsage(evt: ExperimentalJsonEvent): LanguageModelV3Usage | undefined {
  const reported = evt.usage;
  if (!reported) return undefined;
  const inputTotal = reported.input_tokens ?? 0;
  const outputTotal = reported.output_tokens ?? 0;
  const cachedInputTokens = reported.cached_input_tokens ?? 0;
  return {
    inputTokens: {
      total: inputTotal,
      noCache: inputTotal - cachedInputTokens,
      cacheRead: cachedInputTokens,
      cacheWrite: 0,
    },
    outputTokens: {
      total: outputTotal,
      text: undefined,
      reasoning: undefined,
    },
    raw: reported as JSONObject,
  };
}

// Codex JSONL items use `type` for the item discriminator, but some
// earlier fixtures (and defensive parsing) might still surface `item_type`.
// This helper returns whichever is present.
export function getItemType(item?: ExperimentalJsonItem): string | undefined {
  if (!item) return undefined;
  const data = item as Record<string, unknown>;
  const legacy = typeof data.item_type === 'string' ? (data.item_type as string) : undefined;
  const current = typeof data.type === 'string' ? (data.type as string) : undefined;
  return legacy ?? current;
}

export function getToolName(item?: ExperimentalJsonItem): string | undefined {
  if (!item) return undefined;
  const itemType = getItemType(item);
  switch (itemType) {
    case 'command_execution':
      return 'exec';
    case 'file_change':
      return 'patch';
    case 'mcp_tool_call': {
      const tool = (item as Record<string, unknown>).tool;
      if (typeof tool === 'string' && tool.length > 0) return tool;
      return 'mcp_tool';
    }
    case 'web_search':
      return 'web_search';
    default:
      return undefined;
  }
}

export function buildToolInputPayload(item?: ExperimentalJsonItem): unknown {
  if (!item) return undefined;
  const data = item as Record<string, unknown>;
  switch (getItemType(item)) {
    case 'command_execution': {
      const payload: Record<string, unknown> = {};
      if (typeof data.command === 'string') payload.command = data.command;
      if (typeof data.status === 'string') payload.status = data.status;
      if (typeof data.cwd === 'string') payload.cwd = data.cwd;
      return Object.keys(payload).length ? payload : undefined;
    }
    case 'file_change': {
      const payload: Record<string, unknown> = {};
      if (Array.isArray(data.changes)) payload.changes = data.changes;
      if (typeof data.status === 'string') payload.status = data.status;
      return Object.keys(payload).length ? payload : undefined;
    }
    case 'mcp_tool_call': {
      const payload: Record<string, unknown> = {};
      if (typeof data.server === 'string') payload.server = data.server;
      if (typeof data.tool === 'string') payload.tool = data.tool;
      if (typeof data.status === 'string') payload.status = data.status;
      if (data.arguments !== undefined) payload.arguments = data.arguments;
      return Object.keys(payload).length ? payload : undefined;
    }
    case 'web_search': {
      const payload: Record<string, unknown> = {};
      if (typeof data.query === 'string') payload.query = data.query;
      return Object.keys(payload).length ? payload : undefined;
    }
    default:
      return undefined;
  }
}

export function buildToolResultPayload(item?: ExperimentalJsonItem): {
  result: unknown;
  metadata?: Record<string, string>;
} {
  if (!item) return { result: {} };
  const data = item as Record<string, unknown>;
  const metadata: Record<string, string> = {};
  const itemType = getItemType(item);
  if (typeof itemType === 'string') metadata.itemType = itemType;
  if (typeof item.id === 'string') metadata.itemId = item.id;
  if (typeof data.status === 'string') metadata.status = data.status;

  const buildResult = (result: Record<string, unknown>) => ({
    result,
    metadata: Object.keys(metadata).length ? metadata : undefined,
  });

  switch (itemType) {
    case 'command_execution': {
      const result: Record<string, unknown> = {};
      if (typeof data.command === 'string') result.command = data.command;
      if (typeof data.aggregated_output === 'string') result.aggregatedOutput = data.aggregated_output;
      if (typeof data.exit_code === 'number') result.exitCode = data.exit_code;
      if (typeof data.status === 'string') result.status = data.status;
      return buildResult(result);
    }
    case 'file_change': {
      const result: Record<string, unknown> = {};
      if (Array.isArray(data.changes)) result.changes = data.changes;
      if (typeof data.status === 'string') result.status = data.status;
      return buildResult(result);
    }
    case 'mcp_tool_call': {
      const result: Record<string, unknown> = {};
      if (typeof data.server === 'string') {
        result.server = data.server;
        metadata.server = data.server;
      }
      if (typeof data.tool === 'string') result.tool = data.tool;
      if (typeof data.status === 'string') result.status = data.status;
      if (data.result !== undefined) result.result = data.result;
      if (data.error !== undefined) result.error = data.error;
      return buildResult(result);
    }
    case 'web_search': {
      const result: Record<string, unknown> = {};
      if (typeof data.query === 'string') result.query = data.query;
      if (typeof data.status === 'string') result.status = data.status;
      return buildResult(result);
    }
    default: {
      const result = { ...data };
      return buildResult(result);
    }
  }
}

function safeStringify(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

export function emitToolInvocation(
  controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>,
  toolCallId: string,
  toolName: string,
  inputPayload: unknown,
): void {
  const inputString = safeStringify(inputPayload);
  controller.enqueue({ type: 'tool-input-start', id: toolCallId, toolName });
  if (inputString) {
    controller.enqueue({ type: 'tool-input-delta', id: toolCallId, delta: inputString });
  }
  controller.enqueue({ type: 'tool-input-end', id: toolCallId });
  controller.enqueue({
    type: 'tool-call',
    toolCallId,
    toolName,
    input: inputString,
    providerExecuted: true,
  });
}

export function emitToolResult(
  controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>,
  toolCallId: string,
  toolName: string,
  item: ExperimentalJsonItem,
  resultPayload: unknown,
  metadata?: Record<string, string>,
): void {
  const providerMetadataEntries: Record<string, string> = {
    ...(metadata ?? {}),
  };
  const itemType = getItemType(item);
  if (itemType && providerMetadataEntries.itemType === undefined) {
    providerMetadataEntries.itemType = itemType;
  }
  if (item.id && providerMetadataEntries.itemId === undefined) {
    providerMetadataEntries.itemId = item.id;
  }

  let isError: boolean | undefined;
  if (itemType === 'command_execution') {
    const data = item as Record<string, unknown>;
    const exitCode = typeof data.exit_code === 'number' ? (data.exit_code as number) : undefined;
    const status = typeof data.status === 'string' ? (data.status as string) : undefined;
    if ((exitCode !== undefined && exitCode !== 0) || status === 'failed') {
      isError = true;
    }
  }

  controller.enqueue({
    type: 'tool-result',
    toolCallId,
    toolName,
    result: (resultPayload ?? {}) as NonNullable<import('@ai-sdk/provider').JSONValue>,
    ...(isError ? { isError: true } : {}),
    ...(Object.keys(providerMetadataEntries).length
      ? { providerMetadata: { 'codex-cli': providerMetadataEntries } }
      : {}),
  });
}
