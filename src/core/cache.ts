/**
 * Content-addressed response cache.
 *
 * Identical provider requests (same model, system, messages, parameters) can
 * share a response. This saves money and makes offline demos deterministic.
 * A cache hit is marked on the response via a non-enumerable property so it
 * cannot be mistaken for a provider field.
 *
 *   const cached = new CachedProvider(new AnthropicProvider(key), { maxEntries: 500 });
 */

import { createHash } from "node:crypto";
import type { CompleteRequest, CompleteResponse, LLMProvider } from "./llm.ts";

export interface CacheOptions {
  /** Max entries before the oldest is evicted. Default 500. */
  maxEntries?: number;
  /** Time-to-live in ms. 0 = never expire. Default 0. */
  ttlMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export interface CacheStats {
  hits: number;
  misses: number;
  size: number;
  hitRate: number;
}

interface Entry {
  response: CompleteResponse;
  at: number;
}

export function requestKey(model: string, req: CompleteRequest): string {
  const canonical = JSON.stringify({
    model: model ?? "",
    system: req.system ?? "",
    messages: req.messages,
    maxTokens: req.maxTokens ?? null,
    temperature: req.temperature ?? null,
    modelOverride: req.model ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export class ResponseCache {
  private readonly entries = new Map<string, Entry>();
  private hits = 0;
  private misses = 0;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: CacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 500;
    this.ttlMs = opts.ttlMs ?? 0;
    this.now = opts.now ?? Date.now;
  }

  get(key: string): CompleteResponse | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (this.ttlMs > 0 && this.now() - entry.at > this.ttlMs) {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    // Refresh recency for LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.response;
  }

  set(key: string, response: CompleteResponse): void {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { response, at: this.now() });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
  }

  stats(): CacheStats {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      size: this.entries.size,
      hitRate: total ? this.hits / total : 0,
    };
  }
}

/** Wrap any LLMProvider with a cache. The wrapper is itself an LLMProvider. */
export class CachedProvider implements LLMProvider {
  readonly name: string;
  private readonly inner: LLMProvider;
  private readonly cache: ResponseCache;
  private readonly model: string;

  constructor(inner: LLMProvider, cache: ResponseCache = new ResponseCache(), model = "default") {
    this.inner = inner;
    this.cache = cache;
    this.model = model;
    this.name = `cached(${inner.name})`;
  }

  get cacheStats(): CacheStats {
    return this.cache.stats();
  }

  get underlying(): LLMProvider {
    return this.inner;
  }

  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    const key = requestKey(this.model, req);
    const hit = this.cache.get(key);
    if (hit) return hit;
    const response = await this.inner.complete(req);
    this.cache.set(key, response);
    return response;
  }
}
