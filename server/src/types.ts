export type MergeStatus = 'merged' | 'conflict' | 'skipped';

export interface WorkspaceMeta {
  workspaceId: string;
  repoUrl: string;
  ref?: string;
  createdAt: string;
  lastRunAt?: string;
  workspaceHead?: string;
}

export interface RunMeta {
  runId: string;
  workspaceId: string;
  startedAt: string;
  completedAt?: string;
  threadId?: string;
  exitCode?: number;
  mergeStatus?: MergeStatus;
  workspaceHead?: string;
}

export interface RunRequestBody {
  model?: string;
  prompt?: string;
  images?: Array<{ data: string; mimeType?: string }>;
  responseFormat?: { type?: string; schema?: unknown };
  settings?: Record<string, unknown>;
}

export interface ServerConfig {
  dataDir: string;
  apiKey: string;
  port: number;
  codexPath?: string;
}
