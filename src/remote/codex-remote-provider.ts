import type { LanguageModelV3, ProviderV3 } from '@ai-sdk/provider';
import { NoSuchModelError } from '@ai-sdk/provider';
import { CodexRemoteLanguageModel } from './codex-remote-language-model.js';
import type { CodexRemoteModelSettings, CodexRemoteProviderSettings } from './types.js';
import { getLogger } from '../logger.js';
import { validateSettings } from '../validation.js';
import { resolveApiKey } from './http-utils.js';

export interface CodexRemoteProvider extends ProviderV3 {
  (modelId: string, settings?: CodexRemoteModelSettings): LanguageModelV3;
  languageModel(modelId: string, settings?: CodexRemoteModelSettings): LanguageModelV3;
  chat(modelId: string, settings?: CodexRemoteModelSettings): LanguageModelV3;
  embeddingModel(modelId: string): never;
  imageModel(modelId: string): never;
}

export function createCodexRemote(options: CodexRemoteProviderSettings): CodexRemoteProvider {
  if (!options?.baseUrl) {
    throw new Error('Codex remote provider requires a baseUrl.');
  }

  const logger = getLogger(options.defaultSettings?.logger);

  if (options.defaultSettings) {
    const v = validateSettings(options.defaultSettings);
    if (!v.valid) {
      throw new Error(`Invalid default settings: ${v.errors.join(', ')}`);
    }
    for (const w of v.warnings) logger.warn(`Codex remote provider: ${w}`);
  }

  const apiKey = resolveApiKey(options.apiKey);
  const fetchImpl = options.fetch ?? fetch;

  const createModel = (
    modelId: string,
    settings: CodexRemoteModelSettings = {} as CodexRemoteModelSettings,
  ): LanguageModelV3 => {
    const { workspaceId, ...modelSettings } = settings;
    if (!workspaceId) {
      throw new Error('workspaceId is required for codex remote models.');
    }
    const merged = { ...options.defaultSettings, ...modelSettings };
    const v = validateSettings(merged);
    if (!v.valid) throw new Error(`Invalid settings: ${v.errors.join(', ')}`);
    for (const w of v.warnings) logger.warn(`Codex remote: ${w}`);
    return new CodexRemoteLanguageModel({
      id: modelId,
      baseUrl: options.baseUrl,
      apiKey,
      workspaceId,
      settings: merged,
      fetchImpl,
    });
  };

  const provider = function (modelId: string, settings?: CodexRemoteModelSettings) {
    if (new.target) throw new Error('The Codex remote provider function cannot be called with new.');
    return createModel(modelId, settings ?? ({} as CodexRemoteModelSettings));
  } as CodexRemoteProvider;

  provider.languageModel = createModel;
  provider.chat = createModel;
  provider.embeddingModel = ((modelId: string) => {
    throw new NoSuchModelError({ modelId, modelType: 'embeddingModel' });
  }) as never;
  provider.imageModel = ((modelId: string) => {
    throw new NoSuchModelError({ modelId, modelType: 'imageModel' });
  }) as never;

  return provider;
}

export function codexRemote(
  modelId: string,
  settings: CodexRemoteModelSettings &
    Pick<CodexRemoteProviderSettings, 'baseUrl' | 'apiKey' | 'fetch'>,
): LanguageModelV3 {
  const { baseUrl, apiKey, fetch, ...modelSettings } = settings;
  const provider = createCodexRemote({ baseUrl, apiKey, fetch });
  return provider(modelId, modelSettings as CodexRemoteModelSettings);
}
