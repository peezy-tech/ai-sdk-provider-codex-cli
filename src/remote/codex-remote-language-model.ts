import { randomUUID } from 'node:crypto';
import type { ReadableStreamDefaultController } from 'node:stream/web';
import type {
  LanguageModelV3,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
  SharedV3Warning,
} from '@ai-sdk/provider';
import { NoSuchModelError } from '@ai-sdk/provider';
import { generateId, parseProviderOptions } from '@ai-sdk/provider-utils';
import type { CodexCliProviderOptions, CodexCliSettings } from '../types.js';
import { getLogger, createVerboseLogger } from '../logger.js';
import { mapMessagesToPrompt } from '../message-mapper.js';
import { createAPICallError } from '../errors.js';
import { validateModelId } from '../validation.js';
import { codexCliProviderOptionsSchema } from '../codex-provider-options.js';
import { mergeCodexSettings } from '../merge-settings.js';
import {
  buildToolInputPayload,
  buildToolResultPayload,
  createEmptyCodexUsage,
  emitToolInvocation,
  emitToolResult,
  extractUsage,
  getItemType,
  getToolName,
  mapCodexCliFinishReason,
  parseExperimentalJsonEvent,
} from '../codex-jsonl.js';
import { buildUrl, parseErrorResponse } from './http-utils.js';

interface CodexRemoteLanguageModelOptions {
  id: string;
  baseUrl: string;
  apiKey: string;
  workspaceId: string;
  settings?: CodexCliSettings;
  fetchImpl: typeof fetch;
}

interface ActiveToolItem {
  toolCallId: string;
  toolName: string;
  inputPayload?: unknown;
  hasEmittedCall: boolean;
}

export class CodexRemoteLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = 'v3' as const;
  readonly provider = 'codex-cli';
  readonly defaultObjectGenerationMode = 'json' as const;
  readonly supportsImageUrls = false;
  readonly supportedUrls = {};
  readonly supportsStructuredOutputs = true;

  readonly modelId: string;
  readonly baseUrl: string;
  readonly workspaceId: string;
  readonly settings: CodexCliSettings;

  private apiKey: string;
  private fetchImpl: typeof fetch;
  private sessionId?: string;
  private logger = getLogger();

  constructor(options: CodexRemoteLanguageModelOptions) {
    this.modelId = options.id;
    this.baseUrl = options.baseUrl;
    this.workspaceId = options.workspaceId;
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl;
    this.settings = options.settings ?? {};
    const baseLogger = getLogger(this.settings.logger);
    this.logger = createVerboseLogger(baseLogger, this.settings.verbose ?? false);
    if (!this.modelId || this.modelId.trim() === '') {
      throw new NoSuchModelError({ modelId: this.modelId, modelType: 'languageModel' });
    }
    const warn = validateModelId(this.modelId);
    if (warn) this.logger.warn(`Codex CLI model: ${warn}`);
  }

  private mapWarnings(options: Parameters<LanguageModelV3['doGenerate']>[0]): SharedV3Warning[] {
    const unsupported: SharedV3Warning[] = [];
    const add = (setting: unknown, name: string) => {
      if (setting !== undefined)
        unsupported.push({
          type: 'unsupported',
          feature: name,
          details: `Codex remote does not support ${name}; it will be ignored.`,
        });
    };
    add(options.temperature, 'temperature');
    add(options.topP, 'topP');
    add(options.topK, 'topK');
    add(options.presencePenalty, 'presencePenalty');
    add(options.frequencyPenalty, 'frequencyPenalty');
    add(options.stopSequences?.length ? options.stopSequences : undefined, 'stopSequences');
    add((options as { seed?: unknown }).seed, 'seed');
    return unsupported;
  }

  private filterRemoteSettings(settings: CodexCliSettings): Partial<CodexCliSettings> {
    const allowed = new Set<keyof CodexCliSettings>([
      'cwd',
      'addDirs',
      'approvalMode',
      'sandboxMode',
      'fullAuto',
      'dangerouslyBypassApprovalsAndSandbox',
      'skipGitRepoCheck',
      'color',
      'reasoningEffort',
      'reasoningSummary',
      'reasoningSummaryFormat',
      'modelVerbosity',
      'profile',
      'oss',
      'webSearch',
      'mcpServers',
      'rmcpClient',
      'configOverrides',
    ]);

    const filtered: Partial<CodexCliSettings> = {};
    for (const [key, value] of Object.entries(settings)) {
      if (!allowed.has(key as keyof CodexCliSettings)) continue;
      if (value !== undefined) {
        (filtered as Record<string, unknown>)[key] = value;
      }
    }
    return filtered;
  }

  private async runRemoteRequest(
    promptText: string,
    images: ReturnType<typeof mapMessagesToPrompt>['images'],
    responseFormat: { type: 'json'; schema: unknown } | undefined,
    settings: CodexCliSettings,
    abortSignal?: AbortSignal,
  ): Promise<Response> {
    const body = {
      model: this.modelId,
      prompt: promptText,
      ...(images.length ? { images } : {}),
      ...(responseFormat ? { responseFormat } : {}),
      settings: this.filterRemoteSettings(settings),
    };

    const url = buildUrl(this.baseUrl, `/v1/workspaces/${this.workspaceId}/runs`);
    return this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: abortSignal,
    });
  }

  async doGenerate(
    options: Parameters<LanguageModelV3['doGenerate']>[0],
  ): Promise<Awaited<ReturnType<LanguageModelV3['doGenerate']>>> {
    this.logger.debug(`[codex-remote] Starting doGenerate request with model: ${this.modelId}`);

    const { promptText, images, warnings: mappingWarnings } = mapMessagesToPrompt(options.prompt);
    const promptExcerpt = promptText.slice(0, 200);
    const warnings = [
      ...this.mapWarnings(options),
      ...(mappingWarnings?.map((m) => ({ type: 'other', message: m })) || []),
    ] as SharedV3Warning[];

    const providerOptions = await parseProviderOptions<CodexCliProviderOptions>({
      provider: this.provider,
      providerOptions: options.providerOptions,
      schema: codexCliProviderOptionsSchema,
    });
    const effectiveSettings = mergeCodexSettings(this.settings, providerOptions);

    const responseFormat =
      options.responseFormat?.type === 'json'
        ? { type: 'json' as const, schema: options.responseFormat.schema }
        : undefined;

    const res = await this.runRemoteRequest(
      promptText,
      images,
      responseFormat,
      effectiveSettings,
      options.abortSignal,
    );

    if (!res.ok) {
      const message = await parseErrorResponse(res);
      throw createAPICallError({
        message,
        exitCode: res.status,
        promptExcerpt,
      });
    }

    const workspaceHeader = res.headers.get('x-workspace-id') ?? undefined;
    const runHeader = res.headers.get('x-run-id') ?? undefined;

    if (!res.body) {
      throw createAPICallError({
        message: 'Remote server returned an empty response body.',
        promptExcerpt,
      });
    }

    let text = '';
    let usage: LanguageModelV3Usage = createEmptyCodexUsage();
    const finishReason: LanguageModelV3FinishReason = mapCodexCliFinishReason(undefined);
    let turnFailureMessage: string | undefined;
    let serverErrorMessage: string | undefined;
    let exitCode: number | undefined;
    let exitSignal: string | null | undefined;

    for await (const line of readJsonLines(res.body)) {
      const event = parseExperimentalJsonEvent(line);
      if (!event) continue;
      const eventType = event.type;

      if (eventType === 'server.exit') {
        const payload = event as Record<string, unknown>;
        exitCode =
          typeof payload.exitCode === 'number'
            ? (payload.exitCode as number)
            : typeof payload.exit_code === 'number'
              ? (payload.exit_code as number)
              : undefined;
        exitSignal =
          typeof payload.signal === 'string' || payload.signal === null
            ? (payload.signal as string | null)
            : undefined;
        continue;
      }

      if (eventType === 'server.error') {
        const payload = event as Record<string, unknown>;
        if (typeof payload.message === 'string') serverErrorMessage = payload.message;
        continue;
      }

      if (eventType === 'thread.started' && typeof event.thread_id === 'string') {
        this.sessionId = event.thread_id;
        continue;
      }

      if (eventType === 'session.created' && typeof event.session_id === 'string') {
        this.sessionId = event.session_id;
        continue;
      }

      if (eventType === 'turn.completed') {
        const usageEvent = extractUsage(event);
        if (usageEvent) usage = usageEvent;
        continue;
      }

      if (
        eventType === 'item.completed' &&
        getItemType(event.item) === 'assistant_message' &&
        typeof event.item?.text === 'string'
      ) {
        text = event.item.text;
        continue;
      }

      if (eventType === 'turn.failed') {
        const errorText =
          (event.error && typeof event.error.message === 'string' && event.error.message) ||
          (typeof event.message === 'string' ? event.message : undefined);
        turnFailureMessage = errorText ?? turnFailureMessage ?? 'Codex turn failed';
        continue;
      }

      if (eventType === 'error') {
        const errorText = typeof event.message === 'string' ? event.message : undefined;
        turnFailureMessage = errorText ?? turnFailureMessage ?? 'Codex error';
      }
    }

    if (exitCode === undefined) {
      throw createAPICallError({
        message: 'Remote server closed without a server.exit event.',
        promptExcerpt,
      });
    }

    if (exitCode !== 0) {
      const suffix = exitSignal ? ` (signal: ${exitSignal})` : '';
      throw createAPICallError({
        message: `Remote Codex exited with code ${exitCode}${suffix}`,
        exitCode,
        promptExcerpt,
      });
    }

    if (serverErrorMessage || turnFailureMessage) {
      throw createAPICallError({
        message: serverErrorMessage ?? turnFailureMessage ?? 'Remote Codex error',
        promptExcerpt,
      });
    }

    const providerMetadataEntries: Record<string, string> = {};
    if (this.sessionId) providerMetadataEntries.sessionId = this.sessionId;
    if (workspaceHeader) providerMetadataEntries.workspaceId = workspaceHeader;
    if (runHeader) providerMetadataEntries.runId = runHeader;

    const content: LanguageModelV3Content[] = [{ type: 'text', text }];
    return {
      content,
      usage,
      finishReason,
      warnings,
      response: { id: generateId(), timestamp: new Date(), modelId: this.modelId },
      request: { body: promptText },
      providerMetadata: {
        'codex-cli': providerMetadataEntries,
      },
    };
  }

  async doStream(
    options: Parameters<LanguageModelV3['doStream']>[0],
  ): Promise<Awaited<ReturnType<LanguageModelV3['doStream']>>> {
    this.logger.debug(`[codex-remote] Starting doStream request with model: ${this.modelId}`);

    const { promptText, images, warnings: mappingWarnings } = mapMessagesToPrompt(options.prompt);
    const promptExcerpt = promptText.slice(0, 200);
    const warnings = [
      ...this.mapWarnings(options),
      ...(mappingWarnings?.map((m) => ({ type: 'other', message: m })) || []),
    ] as SharedV3Warning[];

    const providerOptions = await parseProviderOptions<CodexCliProviderOptions>({
      provider: this.provider,
      providerOptions: options.providerOptions,
      schema: codexCliProviderOptionsSchema,
    });
    const effectiveSettings = mergeCodexSettings(this.settings, providerOptions);

    const responseFormat =
      options.responseFormat?.type === 'json'
        ? { type: 'json' as const, schema: options.responseFormat.schema }
        : undefined;

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: async (controller) => {
        controller.enqueue({ type: 'stream-start', warnings });

        if (options.abortSignal?.aborted) {
          controller.error(options.abortSignal.reason ?? new Error('Request aborted'));
          return;
        }

        let abortHandler: (() => void) | undefined;

        try {
          const res = await this.runRemoteRequest(
            promptText,
            images,
            responseFormat,
            effectiveSettings,
            options.abortSignal,
          );

          if (!res.ok) {
            const message = await parseErrorResponse(res);
            controller.error(
              createAPICallError({
                message,
                exitCode: res.status,
                promptExcerpt,
              }),
            );
            return;
          }

          if (!res.body) {
            controller.error(
              createAPICallError({
                message: 'Remote server returned an empty response body.',
                promptExcerpt,
              }),
            );
            return;
          }

          const workspaceHeader = res.headers.get('x-workspace-id') ?? undefined;
          const runHeader = res.headers.get('x-run-id') ?? undefined;
          const baseMetadata: Record<string, string> = {};
          if (workspaceHeader) baseMetadata.workspaceId = workspaceHeader;
          if (runHeader) baseMetadata.runId = runHeader;

          let baseMetadataSent = false;
          let sessionMetadataSent = false;
          let accumulatedText = '';
          let lastUsage: LanguageModelV3Usage | undefined;
          let turnFailureMessage: string | undefined;
          let serverErrorMessage: string | undefined;
          let exitCode: number | undefined;
          let exitSignal: string | null | undefined;
          const activeTools = new Map<string, ActiveToolItem>();

          const sendMetadata = (meta?: Record<string, string>) => {
            const payload = meta && Object.keys(meta).length ? meta : undefined;
            if (!payload) return;
            controller.enqueue({
              type: 'response-metadata',
              id: randomUUID(),
              timestamp: new Date(),
              modelId: this.modelId,
              providerMetadata: { 'codex-cli': payload },
            });
          };

          if (Object.keys(baseMetadata).length) {
            baseMetadataSent = true;
            sendMetadata(baseMetadata);
          }

          if (options.abortSignal) {
            abortHandler = () => {
              controller.error(options.abortSignal?.reason ?? new Error('Request aborted'));
            };
            options.abortSignal.addEventListener('abort', abortHandler, { once: true });
          }

          for await (const line of readJsonLines(res.body)) {
            const event = parseExperimentalJsonEvent(line);
            if (!event) continue;
            const eventType = event.type;

            if (eventType === 'server.exit') {
              const payload = event as Record<string, unknown>;
              exitCode =
                typeof payload.exitCode === 'number'
                  ? (payload.exitCode as number)
                  : typeof payload.exit_code === 'number'
                    ? (payload.exit_code as number)
                    : undefined;
              exitSignal =
                typeof payload.signal === 'string' || payload.signal === null
                  ? (payload.signal as string | null)
                  : undefined;
              break;
            }

            if (eventType === 'server.error') {
              const payload = event as Record<string, unknown>;
              if (typeof payload.message === 'string') {
                serverErrorMessage = payload.message;
                sendMetadata({
                  ...baseMetadata,
                  ...(this.sessionId ? { sessionId: this.sessionId } : {}),
                  error: payload.message,
                });
              }
              continue;
            }

            if (eventType === 'thread.started' && typeof event.thread_id === 'string') {
              this.sessionId = event.thread_id;
              if (!sessionMetadataSent) {
                sessionMetadataSent = true;
                sendMetadata({
                  ...baseMetadata,
                  sessionId: this.sessionId,
                });
              }
              continue;
            }

            if (eventType === 'session.created' && typeof event.session_id === 'string') {
              this.sessionId = event.session_id;
              if (!sessionMetadataSent) {
                sessionMetadataSent = true;
                sendMetadata({
                  ...baseMetadata,
                  sessionId: this.sessionId,
                });
              }
              continue;
            }

            if (eventType === 'turn.completed') {
              const usageEvent = extractUsage(event);
              if (usageEvent) {
                lastUsage = usageEvent;
              }
              continue;
            }

            if (eventType === 'turn.failed') {
              const errorText =
                (event.error && typeof event.error.message === 'string' && event.error.message) ||
                (typeof event.message === 'string' ? event.message : undefined);
              turnFailureMessage = errorText ?? turnFailureMessage ?? 'Codex turn failed';
              sendMetadata({
                ...baseMetadata,
                ...(this.sessionId ? { sessionId: this.sessionId } : {}),
                error: turnFailureMessage,
              });
              continue;
            }

            if (eventType === 'error') {
              const errorText = typeof event.message === 'string' ? event.message : undefined;
              const effective = errorText ?? 'Codex error';
              turnFailureMessage = turnFailureMessage ?? effective;
              sendMetadata({
                ...baseMetadata,
                ...(this.sessionId ? { sessionId: this.sessionId } : {}),
                error: effective,
              });
              continue;
            }

            if (
              eventType === 'item.completed' &&
              getItemType(event.item) === 'assistant_message' &&
              typeof event.item?.text === 'string'
            ) {
              accumulatedText = event.item.text;
              continue;
            }

            if (eventType && eventType.startsWith('item.')) {
              const item = event.item;
              if (!item) continue;

              const toolName = getToolName(item);
              if (!toolName) continue;

              const mapKey = typeof item.id === 'string' && item.id.length > 0 ? item.id : randomUUID();
              let toolState = activeTools.get(mapKey);
              const latestInput = buildToolInputPayload(item);

              if (!toolState) {
                toolState = {
                  toolCallId: mapKey,
                  toolName,
                  inputPayload: latestInput,
                  hasEmittedCall: false,
                };
                activeTools.set(mapKey, toolState);
              } else {
                toolState.toolName = toolName;
                if (latestInput !== undefined) {
                  toolState.inputPayload = latestInput;
                }
              }

              if (!toolState.hasEmittedCall) {
                emitToolInvocation(
                  controller,
                  toolState.toolCallId,
                  toolState.toolName,
                  toolState.inputPayload,
                );
                toolState.hasEmittedCall = true;
              }

              if (eventType === 'item.completed') {
                const { result, metadata } = buildToolResultPayload(item);
                emitToolResult(
                  controller,
                  toolState.toolCallId,
                  toolState.toolName,
                  item,
                  result,
                  metadata,
                );
                activeTools.delete(mapKey);
              }
            }
          }

          if (!baseMetadataSent && Object.keys(baseMetadata).length) {
            sendMetadata(baseMetadata);
          }

          if (exitCode === undefined) {
            controller.error(
              createAPICallError({
                message: 'Remote server closed without a server.exit event.',
                promptExcerpt,
              }),
            );
            return;
          }

          if (exitCode !== 0) {
            const suffix = exitSignal ? ` (signal: ${exitSignal})` : '';
            controller.error(
              createAPICallError({
                message: `Remote Codex exited with code ${exitCode}${suffix}`,
                exitCode,
                promptExcerpt,
              }),
            );
            return;
          }

          if (serverErrorMessage || turnFailureMessage) {
            controller.error(
              createAPICallError({
                message: serverErrorMessage ?? turnFailureMessage ?? 'Remote Codex error',
                promptExcerpt,
              }),
            );
            return;
          }

          if (accumulatedText) {
            const textId = randomUUID();
            controller.enqueue({ type: 'text-start', id: textId });
            controller.enqueue({ type: 'text-delta', id: textId, delta: accumulatedText });
            controller.enqueue({ type: 'text-end', id: textId });
          }

          const usageSummary: LanguageModelV3Usage = lastUsage ?? createEmptyCodexUsage();
          controller.enqueue({
            type: 'finish',
            finishReason: mapCodexCliFinishReason(undefined),
            usage: usageSummary,
          });
          controller.close();
        } catch (error) {
          controller.error(error);
        } finally {
          if (options.abortSignal && abortHandler) {
            options.abortSignal.removeEventListener('abort', abortHandler);
          }
        }
      },
      cancel: () => {},
    });

    return { stream, request: { body: promptText } } as Awaited<
      ReturnType<LanguageModelV3['doStream']>
    >;
  }
}

async function* readJsonLines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      if (line) yield line;
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
    }
  }

  buffer += decoder.decode();
  const finalLine = buffer.trim();
  if (finalLine) yield finalLine;
}
