import type { CodexCliSettings } from '../types.js';

export interface CodexRemoteProviderSettings {
  /** Base URL of the remote Codex server (e.g., https://codex-remote.internal). */
  baseUrl: string;

  /** Static API key for Authorization header. */
  apiKey?: string;

  /** Default Codex CLI settings forwarded to the server. */
  defaultSettings?: CodexCliSettings;

  /** Optional fetch implementation for test injection. */
  fetch?: typeof fetch;
}

export interface CodexRemoteModelSettings extends CodexCliSettings {
  /** Target workspace on the remote server. */
  workspaceId: string;
}

export interface CodexRemoteWorkspaceCreateRequest {
  repo: string;
  ref?: string;
}

export interface CodexRemoteWorkspaceResponse {
  workspaceId: string;
  repoUrl: string;
  ref?: string;
  createdAt: string;
  lastRunAt?: string;
  workspaceHead?: string;
}
