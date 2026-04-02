import type {
  CodexCliProviderOptions,
  CodexCliSettings,
  McpServerConfig,
  McpServerHttp,
  McpServerStdio,
} from './types.js';

export function mergeCodexSettings(
  base: CodexCliSettings,
  providerOptions?: CodexCliProviderOptions,
): CodexCliSettings {
  if (!providerOptions) return base;

  const mergedConfigOverrides =
    providerOptions.configOverrides || base.configOverrides
      ? {
          ...(base.configOverrides ?? {}),
          ...(providerOptions.configOverrides ?? {}),
        }
      : undefined;

  const mergedAddDirs =
    providerOptions.addDirs || base.addDirs
      ? [...(base.addDirs ?? []), ...(providerOptions.addDirs ?? [])]
      : undefined;

  const mergedMcpServers = mergeMcpServers(base.mcpServers, providerOptions.mcpServers);

  return {
    ...base,
    reasoningEffort: providerOptions.reasoningEffort ?? base.reasoningEffort,
    reasoningSummary: providerOptions.reasoningSummary ?? base.reasoningSummary,
    reasoningSummaryFormat: providerOptions.reasoningSummaryFormat ?? base.reasoningSummaryFormat,
    modelVerbosity: providerOptions.textVerbosity ?? base.modelVerbosity,
    configOverrides: mergedConfigOverrides,
    addDirs: mergedAddDirs,
    mcpServers: mergedMcpServers,
    rmcpClient: providerOptions.rmcpClient ?? base.rmcpClient,
  };
}

function mergeMcpServers(
  base?: Record<string, McpServerConfig>,
  override?: Record<string, McpServerConfig>,
): Record<string, McpServerConfig> | undefined {
  if (!base) return override;
  if (!override) return base;

  const merged: Record<string, McpServerConfig> = { ...base };
  for (const [name, incoming] of Object.entries(override)) {
    const existing = base[name];
    merged[name] = mergeSingleMcpServer(existing, incoming);
  }
  return merged;
}

function mergeSingleMcpServer(
  existing: McpServerConfig | undefined,
  incoming: McpServerConfig,
): McpServerConfig {
  if (!existing || existing.transport !== incoming.transport) {
    return { ...incoming };
  }

  if (incoming.transport === 'stdio') {
    const baseStdio = existing as McpServerStdio;
    const result: McpServerConfig = {
      transport: 'stdio',
      command: incoming.command,
      args: incoming.args ?? baseStdio.args,
      env: mergeStringRecord(baseStdio.env, incoming.env),
      cwd: incoming.cwd ?? baseStdio.cwd,
      enabled: incoming.enabled ?? existing.enabled,
      startupTimeoutSec: incoming.startupTimeoutSec ?? existing.startupTimeoutSec,
      toolTimeoutSec: incoming.toolTimeoutSec ?? existing.toolTimeoutSec,
      enabledTools: incoming.enabledTools ?? existing.enabledTools,
      disabledTools: incoming.disabledTools ?? existing.disabledTools,
    } as McpServerConfig;
    return result;
  }

  const baseHttp = existing as McpServerHttp;
  const hasIncomingAuth =
    incoming.bearerToken !== undefined || incoming.bearerTokenEnvVar !== undefined;
  const bearerToken = hasIncomingAuth ? incoming.bearerToken : baseHttp.bearerToken;
  const bearerTokenEnvVar = hasIncomingAuth
    ? incoming.bearerTokenEnvVar
    : baseHttp.bearerTokenEnvVar;

  const result: McpServerConfig = {
    transport: 'http',
    url: incoming.url,
    bearerToken,
    bearerTokenEnvVar,
    httpHeaders: mergeStringRecord(baseHttp.httpHeaders, incoming.httpHeaders),
    envHttpHeaders: mergeStringRecord(baseHttp.envHttpHeaders, incoming.envHttpHeaders),
    enabled: incoming.enabled ?? existing.enabled,
    startupTimeoutSec: incoming.startupTimeoutSec ?? existing.startupTimeoutSec,
    toolTimeoutSec: incoming.toolTimeoutSec ?? existing.toolTimeoutSec,
    enabledTools: incoming.enabledTools ?? existing.enabledTools,
    disabledTools: incoming.disabledTools ?? existing.disabledTools,
  };

  return result;
}

function mergeStringRecord(
  base?: Record<string, string>,
  override?: Record<string, string>,
): Record<string, string> | undefined {
  if (override !== undefined) {
    if (Object.keys(override).length === 0) return {};
    return { ...(base ?? {}), ...override };
  }
  if (base) return { ...base };
  return undefined;
}
