/** 搜索引擎与图搜共享的入参/出参形状。 */
export interface SearchResult {
  url: string;
  title?: string;
  snippet?: string;
  summary?: string;
  publishedAt?: string;
  score?: number;
}

export interface EngineSearchArgs {
  query: string;
  maxResults?: number;
  timeRange?: string;
  signal?: AbortSignal;
  proxyUrl?: string;
  timeoutMs?: number;
  apiKey?: string;
  bingMarket?: string;
}

export interface EngineSearchOutcome {
  results: SearchResult[];
  note?: string;
}

export interface EngineModule {
  id: string;
  label: string;
  envKey: string;
  supportsTimeRange: boolean;
  parseResults: (payload: unknown, maxResults?: number) => SearchResult[];
  search: (args: EngineSearchArgs) => Promise<EngineSearchOutcome>;
}
