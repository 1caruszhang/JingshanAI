/**
 * httpClient.ts — issue #162 (T1: HTTP connection pool)
 *
 * Provides a single shared undici `Agent` with keep-alive enabled so that all
 * LLM HTTP calls (DeepSeek, Doubao, and anything else that adopts this helper)
 * reuse the same TCP+TLS connections instead of handshaking on every request.
 * Removing one full TLS handshake per call saves ~100-300ms.
 *
 * Design notes:
 *   - We import `fetch` from `undici` rather than using the global `fetch`
 *     because the global fetch type (`lib.dom.d.ts` / `@types/node`) does not
 *     expose the `dispatcher` option. undici's `RequestInit` does, and its
 *     `fetch` is exactly what backs Node's global fetch under the hood.
 *   - The `Agent` is a **module-level lazy singleton**: one instance per
 *     process, created on first call. All callers share the same connection
 *     pool. `getKeepaliveAgent()` exposes it for tests/inspection, and
 *     `resetKeepaliveAgent()` exists only for tests.
 *   - The wrapper returns the raw `Response` (no buffering) so streaming
 *     callers can read `response.body` as before — drop-in compatible.
 *   - For testability the module exposes a small injectable seam
 *     (`__setHttpClientDeps`). Production code never touches it; tests use it
 *     instead of module-level mocking, which is fragile under Node's native
 *     ESM loader.
 */

import {Agent, fetch} from 'undici';

/**
 * Keep-alive idle timeout (ms). undici keeps idle connections open in a pool
 * for this long so subsequent requests to the same origin skip the
 * TCP+TLS handshake. 30s matches the issue spec and is well within typical
 * LLM-API idle tolerance.
 */
export const KEEPALIVE_TIMEOUT_MS = 30000;

/**
 * The shape of undici's `fetch` as used here. Re-declared locally so the
 * injectable seam (below) can substitute a fake in tests without depending on
 * undici's full exported type surface.
 */
export type DispatcherFetch = (
  url: string | URL,
  init?: Record<string, unknown>,
) => Promise<Response>;

/**
 * The opaque dispatcher object carried on undici's RequestInit. We use `unknown`
 * here (rather than undici's full `Dispatcher`) so tests can supply a minimal
 * sentinel — production code only ever passes it through to `fetch`, and tests
 * only assert identity.
 */
export type DispatcherLike = unknown;

/** Factory that builds a new keep-alive Agent. */
export type AgentFactory = (opts: {
  keepAliveTimeout: number;
}) => DispatcherLike;

interface HttpClientDeps {
  fetch: DispatcherFetch;
  createAgent: AgentFactory;
}

// Production defaults — real undici. Overridable only via `__setHttpClientDeps`.
const defaultDeps: HttpClientDeps = {
  fetch: fetch as unknown as DispatcherFetch,
  createAgent: (opts): DispatcherLike =>
    new Agent({keepAliveTimeout: opts.keepAliveTimeout}),
};

let deps: HttpClientDeps = defaultDeps;

/**
 * Test-only seam. Replaces the undici `fetch` and `Agent` with fakes.
 * Pass `null` to restore production behaviour. **Not for production use.**
 */
export function __setHttpClientDeps(next: HttpClientDeps | null): void {
  deps = next ?? defaultDeps;
  // Invalidate the singleton so the next call rebuilds with the new factory.
  agent = undefined;
}

let agent: DispatcherLike | undefined;

/**
 * Returns the process-wide keep-alive `Agent`, creating it on first use.
 * The same instance is reused for every `fetchWithKeepalive` call so undici
 * can pool and reuse connections by origin.
 */
export function getKeepaliveAgent(): DispatcherLike {
  if (!agent) {
    agent = deps.createAgent({keepAliveTimeout: KEEPALIVE_TIMEOUT_MS});
  }
  return agent;
}

/**
 * Resets the singleton Agent. **Test-only** — lets each test start from a
 * clean lazy-init state. Not intended for production use.
 */
export function resetKeepaliveAgent(): void {
  agent = undefined;
}

/**
 * Extended RequestInit that allows an explicit `dispatcher` override.
 *
 * undici's fetch accepts a `dispatcher` option on RequestInit. We re-expose it
 * here as an optional escape hatch; by default `fetchWithKeepalive` injects the
 * shared keep-alive Agent, and most callers should NOT set this.
 */
export type KeepaliveRequestInit = Omit<RequestInit, 'dispatcher'> & {
  dispatcher?: DispatcherLike;
};

/**
 * `fetch` wrapper that injects the shared keep-alive Agent as the dispatcher.
 *
 * Drop-in replacement for the global `fetch`: same arguments, same
 * `Promise<Response>` return type, streaming body access preserved. The only
 * addition is the implicit `dispatcher`, which enables connection pooling.
 *
 * If the caller passes their own `dispatcher`, it wins (rare — used to bypass
 * the pool for a specific request).
 */
export function fetchWithKeepalive(
  url: string | URL,
  init?: KeepaliveRequestInit,
): Promise<Response> {
  const {dispatcher: callerDispatcher, ...rest} = init ?? {};
  return deps.fetch(url, {
    ...rest,
    dispatcher: callerDispatcher ?? getKeepaliveAgent(),
  });
}
