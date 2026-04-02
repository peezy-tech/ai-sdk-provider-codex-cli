import type {
  CodexRemoteProviderSettings,
  CodexRemoteWorkspaceCreateRequest,
  CodexRemoteWorkspaceResponse,
} from './types.js';
import { buildUrl, parseErrorResponse, resolveApiKey } from './http-utils.js';

export class CodexRemoteClient {
  private baseUrl: string;
  private apiKey: string;
  private fetchImpl: typeof fetch;

  constructor(options: Pick<CodexRemoteProviderSettings, 'baseUrl' | 'apiKey' | 'fetch'>) {
    if (!options.baseUrl) {
      throw new Error('CodexRemoteClient requires a baseUrl.');
    }
    this.baseUrl = options.baseUrl;
    this.apiKey = resolveApiKey(options.apiKey);
    this.fetchImpl = options.fetch ?? fetch;
  }

  async createWorkspace(
    request: CodexRemoteWorkspaceCreateRequest,
  ): Promise<CodexRemoteWorkspaceResponse> {
    return this.request<CodexRemoteWorkspaceResponse>('/v1/workspaces', {
      method: 'POST',
      body: JSON.stringify(request),
    });
  }

  async getWorkspace(workspaceId: string): Promise<CodexRemoteWorkspaceResponse> {
    if (!workspaceId) throw new Error('workspaceId is required');
    return this.request<CodexRemoteWorkspaceResponse>(`/v1/workspaces/${workspaceId}`, {
      method: 'GET',
    });
  }

  private async request<T>(
    path: string,
    init: { method: string; body?: string },
  ): Promise<T> {
    const res = await this.fetchImpl(buildUrl(this.baseUrl, path), {
      method: init.method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body,
    });

    if (!res.ok) {
      const message = await parseErrorResponse(res);
      throw new Error(message);
    }

    return (await res.json()) as T;
  }
}
