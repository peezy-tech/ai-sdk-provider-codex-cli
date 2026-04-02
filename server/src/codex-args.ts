import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface RunSettings {
  cwd?: string;
  addDirs?: string[];
  approvalMode?: 'untrusted' | 'on-failure' | 'on-request' | 'never';
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  fullAuto?: boolean;
  dangerouslyBypassApprovalsAndSandbox?: boolean;
  skipGitRepoCheck?: boolean;
  color?: 'always' | 'never' | 'auto';
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  reasoningSummary?: 'auto' | 'detailed';
  reasoningSummaryFormat?: 'none' | 'experimental';
  modelVerbosity?: 'low' | 'medium' | 'high';
  profile?: string;
  oss?: boolean;
  webSearch?: boolean;
  mcpServers?: Record<string, Record<string, unknown>>;
  rmcpClient?: boolean;
  configOverrides?: Record<string, string | number | boolean | object>;
}

export interface ImageData {
  data: string;
  mimeType?: string;
}

export interface ResponseFormat {
  type: 'json';
  schema: unknown;
}

export interface CodexArgsResult {
  cmd: string;
  args: string[];
  cwd?: string;
  lastMessagePath: string;
  schemaPath?: string;
  imagePaths: string[];
}

export function buildCodexArgs(params: {
  model: string;
  prompt: string;
  images: ImageData[];
  responseFormat?: ResponseFormat;
  settings: RunSettings;
  runTempDir: string;
  codexPath?: string;
}): CodexArgsResult {
  const args: string[] = ['exec', '--experimental-json'];

  if (params.settings.fullAuto) {
    args.push('--full-auto');
  } else if (params.settings.dangerouslyBypassApprovalsAndSandbox) {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else {
    const approval = params.settings.approvalMode ?? 'on-failure';
    args.push('-c', `approval_policy=${approval}`);
    const sandbox = params.settings.sandboxMode ?? 'workspace-write';
    args.push('-c', `sandbox_mode=${sandbox}`);
  }

  if (params.settings.skipGitRepoCheck !== false) {
    args.push('--skip-git-repo-check');
  }

  if (params.settings.reasoningEffort) {
    args.push('-c', `model_reasoning_effort=${params.settings.reasoningEffort}`);
  }
  if (params.settings.reasoningSummary) {
    args.push('-c', `model_reasoning_summary=${params.settings.reasoningSummary}`);
  }
  if (params.settings.reasoningSummaryFormat) {
    args.push('-c', `model_reasoning_summary_format=${params.settings.reasoningSummaryFormat}`);
  }
  if (params.settings.modelVerbosity) {
    args.push('-c', `model_verbosity=${params.settings.modelVerbosity}`);
  }

  if (params.settings.profile) {
    args.push('--profile', params.settings.profile);
  }
  if (params.settings.oss) {
    args.push('--oss');
  }
  if (params.settings.webSearch) {
    args.push('-c', 'tools.web_search=true');
  }

  applyMcpSettings(args, params.settings);

  if (params.settings.color) {
    args.push('--color', params.settings.color);
  }

  if (params.model) {
    args.push('-m', params.model);
  }

  if (params.settings.addDirs?.length) {
    for (const dir of params.settings.addDirs) {
      if (typeof dir === 'string' && dir.trim().length > 0) {
        args.push('--add-dir', dir);
      }
    }
  }

  if (params.settings.configOverrides) {
    for (const [key, value] of Object.entries(params.settings.configOverrides)) {
      addConfigOverride(args, key, value);
    }
  }

  let schemaPath: string | undefined;
  if (params.responseFormat?.type === 'json' && params.responseFormat.schema) {
    const schema = typeof params.responseFormat.schema === 'object' ? params.responseFormat.schema : {};
    const sanitized = sanitizeJsonSchema(schema) as Record<string, unknown>;
    const hasProperties = Object.keys(sanitized).length > 0;
    if (hasProperties) {
      mkdirSync(params.runTempDir, { recursive: true });
      schemaPath = join(params.runTempDir, 'schema.json');
      const schemaWithAdditional = { ...sanitized, additionalProperties: false };
      writeFileSync(schemaPath, JSON.stringify(schemaWithAdditional, null, 2));
      args.push('--output-schema', schemaPath);
    }
  }

  const imagePaths: string[] = [];
  params.images.forEach((img, index) => {
    const path = writeImageToFile(img, params.runTempDir, index);
    imagePaths.push(path);
    args.push('--image', path);
  });

  const lastMessagePath = join(params.runTempDir, 'last-message.txt');
  args.push('--output-last-message', lastMessagePath);

  if (imagePaths.length > 0) {
    args.push('--');
  }
  args.push(params.prompt);

  return {
    cmd: params.codexPath ?? 'codex',
    args,
    cwd: params.settings.cwd,
    lastMessagePath,
    schemaPath,
    imagePaths,
  };
}

function applyMcpSettings(args: string[], settings: RunSettings): void {
  if (settings.rmcpClient) {
    addConfigOverride(args, 'features.rmcp_client', true);
  }
  if (!settings.mcpServers) return;

  for (const [rawName, server] of Object.entries(settings.mcpServers)) {
    const name = rawName.trim();
    if (!name) continue;
    const prefix = `mcp_servers.${name}`;
    const data = server as Record<string, unknown>;

    if (data.enabled !== undefined) addConfigOverride(args, `${prefix}.enabled`, data.enabled as boolean);
    if (data.startupTimeoutSec !== undefined)
      addConfigOverride(args, `${prefix}.startup_timeout_sec`, data.startupTimeoutSec as number);
    if (data.toolTimeoutSec !== undefined)
      addConfigOverride(args, `${prefix}.tool_timeout_sec`, data.toolTimeoutSec as number);
    if (data.enabledTools !== undefined)
      addConfigOverride(args, `${prefix}.enabled_tools`, data.enabledTools as string[]);
    if (data.disabledTools !== undefined)
      addConfigOverride(args, `${prefix}.disabled_tools`, data.disabledTools as string[]);

    if (data.transport === 'stdio') {
      addConfigOverride(args, `${prefix}.command`, data.command as string);
      if (data.args !== undefined) addConfigOverride(args, `${prefix}.args`, data.args as string[]);
      if (data.env !== undefined) addConfigOverride(args, `${prefix}.env`, data.env as object);
      if (data.cwd) addConfigOverride(args, `${prefix}.cwd`, data.cwd as string);
    } else {
      addConfigOverride(args, `${prefix}.url`, data.url as string);
      if (data.bearerToken !== undefined)
        addConfigOverride(args, `${prefix}.bearer_token`, data.bearerToken as string);
      if (data.bearerTokenEnvVar)
        addConfigOverride(args, `${prefix}.bearer_token_env_var`, data.bearerTokenEnvVar as string);
      if (data.httpHeaders !== undefined)
        addConfigOverride(args, `${prefix}.http_headers`, data.httpHeaders as object);
      if (data.envHttpHeaders !== undefined)
        addConfigOverride(args, `${prefix}.env_http_headers`, data.envHttpHeaders as object);
    }
  }
}

function addConfigOverride(
  args: string[],
  key: string,
  value: string | number | boolean | object,
): void {
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      args.push('-c', `${key}={}`);
      return;
    }
    for (const [childKey, childValue] of entries) {
      addConfigOverride(args, `${key}.${childKey}`, childValue as string | number | boolean | object);
    }
    return;
  }
  const serialized = serializeConfigValue(value);
  args.push('-c', `${key}=${serialized}`);
}

function serializeConfigValue(value: string | number | boolean | object): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

function sanitizeJsonSchema(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonSchema(item));
  }

  const obj = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(obj)) {
    if (key === 'properties' && typeof val === 'object' && val !== null && !Array.isArray(val)) {
      const props = val as Record<string, unknown>;
      const sanitizedProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(props)) {
        sanitizedProps[propName] = sanitizeJsonSchema(propSchema);
      }
      result[key] = sanitizedProps;
      continue;
    }

    if (
      key === '$schema' ||
      key === '$id' ||
      key === '$ref' ||
      key === '$defs' ||
      key === 'definitions' ||
      key === 'title' ||
      key === 'examples' ||
      key === 'default' ||
      key === 'format' ||
      key === 'pattern'
    ) {
      continue;
    }

    result[key] = sanitizeJsonSchema(val);
  }

  return result;
}

function writeImageToFile(image: ImageData, dir: string, index: number): string {
  if (!image.data.startsWith('data:')) {
    throw new Error('Image data must be a data URL');
  }
  const match = image.data.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    throw new Error('Invalid data URL image payload');
  }
  const mimeType = image.mimeType ?? match[1];
  const ext = extensionForMimeType(mimeType);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `img${index}.${ext}`);
  const buffer = Buffer.from(match[2], 'base64');
  writeFileSync(filePath, buffer);
  return filePath;
}

function extensionForMimeType(mimeType?: string): string {
  if (!mimeType) return 'png';
  const mapping: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/svg+xml': 'svg',
  };
  return mapping[mimeType.toLowerCase()] || mimeType.split('/')[1] || 'png';
}
