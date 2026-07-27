/**
 * httpClient.test.ts
 *
 * Tests for issue #162 — T1 HTTP connection pool.
 *
 * Verifies that:
 *   - `fetchWithKeepalive` injects a `dispatcher` into every fetch call
 *   - the **same** dispatcher (Agent singleton) is reused across calls
 *     (this is what eliminates repeated TCP+TLS handshakes)
 *   - the singleton Agent is configured with `keepAliveTimeout: 30000`
 *   - other RequestInit fields (method, headers, body, signal) are passed
 *     through untouched — the wrapper is a drop-in
 *   - the response is returned as-is, so streaming callers can read
 *     `response.body` without buffering
 *
 * Strategy: inject fake `fetch` + `Agent` via `__setHttpClientDeps` (the
 * module's test seam). No real sockets are opened and no module-level mocking
 * is required. We assert dispatcher identity (===) across calls.
 */

import {describe, it, beforeEach} from 'node:test';
import assert from 'node:assert/strict';

import {
  fetchWithKeepalive,
  getKeepaliveAgent,
  resetKeepaliveAgent,
  __setHttpClientDeps,
  KEEPALIVE_TIMEOUT_MS,
  type DispatcherFetch,
  type AgentFactory,
} from '../httpClient.ts';

// Sentinel object returned by the fake Agent factory. Identity is asserted
// later — the same reference must reach every fetch call's `dispatcher`.
const fakeAgentInstance = {__fakeAgent: true, closed: false, destroyed: false};

let agentOptions: Record<string, unknown> | undefined;
const fakeAgentFactory: AgentFactory = (opts) => {
  agentOptions = opts;
  return fakeAgentInstance;
};

interface RecordedCall {
  url: unknown;
  init: Record<string, unknown> | undefined;
}
let fetchCalls: RecordedCall[];

const makeFakeFetch = (): DispatcherFetch => {
  fetchCalls = [];
  const impl = (url: unknown, init?: Record<string, unknown>): Promise<Response> => {
    fetchCalls.push({url, init});
    const fakeResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      body: new ReadableStream({start(c) { c.close(); }}),
      async json() { return {ok: true}; },
      async text() { return ''; },
    };
    return Promise.resolve(fakeResponse as unknown as Response);
  };
  return impl as unknown as DispatcherFetch;
};

describe('httpClient — issue #162 connection pool', () => {
  let fakeFetch: DispatcherFetch;

  beforeEach(() => {
    fakeFetch = makeFakeFetch();
    __setHttpClientDeps({fetch: fakeFetch, createAgent: fakeAgentFactory});
    resetKeepaliveAgent();
    agentOptions = undefined;
  });

  it('exports KEEPALIVE_TIMEOUT_MS = 30000', () => {
    assert.equal(KEEPALIVE_TIMEOUT_MS, 30000);
  });

  it('creates exactly one Agent (lazy singleton) on first use', async () => {
    let agentCreated = 0;
    __setHttpClientDeps({
      fetch: fakeFetch,
      createAgent: (opts) => {
        agentCreated += 1;
        agentOptions = opts;
        return fakeAgentInstance;
      },
    });

    assert.equal(agentCreated, 0, 'no Agent before first call');
    await fetchWithKeepalive('https://example.com/a', {method: 'GET'});
    assert.equal(agentCreated, 1, 'first call lazily creates the Agent');
    await fetchWithKeepalive('https://example.com/b', {method: 'GET'});
    assert.equal(agentCreated, 1, 'second call reuses the same Agent');
  });

  it('configures the Agent with keepAliveTimeout: 30000', async () => {
    await fetchWithKeepalive('https://example.com', {method: 'GET'});
    assert.equal(agentOptions?.keepAliveTimeout, 30000);
  });

  it('passes the same dispatcher to every fetch call (connection reuse)', async () => {
    await fetchWithKeepalive('https://example.com/one', {method: 'POST', body: 'a'});
    await fetchWithKeepalive('https://example.com/two', {method: 'POST', body: 'b'});
    await fetchWithKeepalive('https://api.deepseek.com/chat/completions', {
      method: 'POST',
    });

    assert.equal(fetchCalls.length, 3);
    const dispatchers = fetchCalls.map((c) => c.init?.dispatcher);
    assert.equal(dispatchers.length, 3);
    // Identity matters: same object reference => undici reuses the pool.
    assert.equal(dispatchers[0], fakeAgentInstance, 'first call gets the singleton Agent');
    assert.equal(dispatchers[1], fakeAgentInstance, 'second call reuses the singleton Agent');
    assert.equal(dispatchers[2], fakeAgentInstance, 'third call reuses the singleton Agent');
  });

  it('getKeepaliveAgent() returns the same instance used as dispatcher', async () => {
    await fetchWithKeepalive('https://example.com', {method: 'GET'});
    const agent = getKeepaliveAgent();
    assert.equal(agent, fakeAgentInstance, 'exposed getter must match the dispatcher');
  });

  it('is a drop-in: passes through method, headers, body, signal', async () => {
    const controller = new AbortController();
    await fetchWithKeepalive('https://example.com/chat', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer secret'},
      body: JSON.stringify({hello: 'world'}),
      signal: controller.signal,
    });

    assert.equal(fetchCalls.length, 1);
    const init = fetchCalls[0]?.init;
    assert.equal(init?.method, 'POST');
    assert.deepEqual(init?.headers, {
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret',
    });
    assert.equal(init?.body, JSON.stringify({hello: 'world'}));
    assert.equal(init?.signal, controller.signal);
  });

  it('lets caller override dispatcher explicitly if they really want to', async () => {
    const customDispatcher = {__custom: true};
    await fetchWithKeepalive('https://example.com', {
      method: 'GET',
      dispatcher: customDispatcher as never,
    });

    assert.equal(fetchCalls.length, 1);
    assert.equal(
      fetchCalls[0]?.init?.dispatcher,
      customDispatcher,
      'explicit dispatcher override should be passed through',
    );
  });

  it('returns the raw Response so streaming callers can read response.body', async () => {
    const res = await fetchWithKeepalive('https://example.com', {method: 'GET'});
    // The fake fetch returns a Response-like object with a `body` ReadableStream
    // — the wrapper must return it verbatim, NOT buffer or unwrap it.
    assert.equal(res.ok, true);
    assert.equal(typeof res.body?.getReader, 'function', 'body stream preserved for streaming');
  });

  it('rebuilds the Agent after resetKeepaliveAgent()', async () => {
    let created = 0;
    __setHttpClientDeps({
      fetch: fakeFetch,
      createAgent: (opts) => {
        created += 1;
        agentOptions = opts;
        return {...fakeAgentInstance, n: created};
      },
    });

    await fetchWithKeepalive('https://example.com', {method: 'GET'});
    const first = fetchCalls[0]?.init?.dispatcher;
    resetKeepaliveAgent();
    await fetchWithKeepalive('https://example.com', {method: 'GET'});
    const second = fetchCalls[1]?.init?.dispatcher;

    assert.equal(created, 2, 'Agent rebuilt after reset');
    assert.notEqual(first, second, 'new Agent instance after reset');
  });
});
