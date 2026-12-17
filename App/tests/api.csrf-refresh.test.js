'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

class TestFormData {
  constructor() { this.entries = []; }
  append(name, value) { this.entries.push([name, value]); }
}

function response(status, data) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

function openApi() {
  const server = {
    cookie: '', sequence: 0, csrfReads: 0, writes: [], handlerExecutions: 0,
    forceCsrfRejection: false, handlerError: null, readError: null,
    throwAfterHandler: false, csrfUnavailable: false, csrfGate: null,
    expireCsrf() { this.cookie = ''; },
    rotateInAnotherTab() { this.cookie = `token-${++this.sequence}`; },
  };
  const fetch = jest.fn(async (url, options = {}) => {
    if (url === '/auth/csrf-token') {
      server.csrfReads += 1;
      if (server.csrfUnavailable) return response(503, { ok: false, error: 'CSRF_TOKEN_UNAVAILABLE' });
      // A real request captures its cookie when sent, not when the response arrives.
      const requestCookie = server.cookie;
      if (server.csrfGate) await server.csrfGate;
      await Promise.resolve();
      const token = requestCookie || `token-${++server.sequence}`;
      server.cookie = token;
      return response(200, { ok: true, csrfToken: token });
    }
    const method = options.method || 'GET';
    if (method === 'GET') return server.readError
      ? response(server.readError.status, { ok: false, error: server.readError.error })
      : response(200, { ok: true, data: [] });
    server.writes.push({
      url, method, body: options.body, credentials: options.credentials,
      headers: { ...options.headers },
    });
    if (server.forceCsrfRejection || options.headers?.['X-CSRF-Token'] !== server.cookie || !server.cookie) {
      return response(403, { ok: false, error: 'CSRF_TOKEN_INVALID' });
    }
    server.handlerExecutions += 1;
    if (server.throwAfterHandler) throw new Error('Network timeout; mutation outcome unknown');
    if (server.handlerError) return response(server.handlerError.status, { ok: false, error: server.handlerError.error });
    return response(200, { ok: true, data: { saved: true } });
  });
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/assets/js/api.js'), 'utf8'), {
    window, fetch, FormData: TestFormData,
    localStorage: { removeItem() {} },
    AbortController, setTimeout, clearTimeout, console,
  });
  return { api: window.SD_API, server, fetch };
}

describe('API CSRF recovery without duplicate business operations', () => {
  test('a normal POST reaches the handler once with cookies and JSON', async () => {
    const { api, server } = openApi();
    const result = await api.request('/api/r_asset', { method: 'POST', body: { name: 'test' } });
    expect(result.ok).toBe(true);
    expect(server.handlerExecutions).toBe(1);
    expect(server.writes).toHaveLength(1);
    expect(server.writes[0]).toMatchObject({
      credentials: 'include', body: JSON.stringify({ name: 'test' }),
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': server.cookie },
    });
  });

  test.each(['expireCsrf', 'rotateInAnotherTab'])('recovers a cached token after %s; only the accepted request changes data', async (change) => {
    const { api, server } = openApi();
    await api.request('/api/r_asset', { method: 'POST', body: { name: 'warmup' } });
    server[change]();
    const result = await api.request('/api/r_auction/201/bid', { method: 'POST', body: { value: 8100.25 } });
    expect(result.ok).toBe(true);
    expect(server.writes).toHaveLength(3);
    expect(server.handlerExecutions).toBe(2);
    expect(server.csrfReads).toBe(2);
    expect(server.writes[1].body).toBe(server.writes[2].body);
    expect(server.writes[1].headers['X-CSRF-Token']).not.toBe(server.writes[2].headers['X-CSRF-Token']);
  });

  test('recovers a FormData upload using the same unmodified body and browser multipart headers', async () => {
    const { api, server } = openApi();
    await api.request('/api/r_asset', { method: 'POST', body: { name: 'warmup' } });
    server.expireCsrf();
    const data = new TestFormData();
    const file = { name: 'offers.xlsx', content: 'test upload' };
    data.append('id_event', '301');
    data.append('file', file);
    await api.request('/api/r_buyer_offer/round1/upload', { method: 'POST', body: data });
    expect(server.handlerExecutions).toBe(2);
    expect(server.writes).toHaveLength(3);
    for (const attempt of server.writes.slice(1)) {
      expect(attempt.body).toBe(data);
      expect(attempt.headers['Content-Type']).toBeUndefined();
    }
    expect(data.entries).toEqual([['id_event', '301'], ['file', file]]);
  });

  test.each(['PUT', 'PATCH', 'DELETE'])('recovers %s without executing the business handler twice', async (method) => {
    const { api, server } = openApi();
    await api.request('/api/r_asset', { method: 'POST', body: { name: 'warmup' } });
    server.expireCsrf();
    await api.request('/api/r_asset/101', { method, body: method === 'DELETE' ? null : { name: 'changed' } });
    expect(server.handlerExecutions).toBe(2);
    expect(server.writes).toHaveLength(3);
    expect(server.writes[1].method).toBe(method);
    expect(server.writes[2].body).toBe(server.writes[1].body);
  });

  test('limits CSRF recovery to one retry when both attempts are rejected', async () => {
    const { api, server } = openApi();
    server.forceCsrfRejection = true;
    await expect(api.request('/api/r_asset', { method: 'POST', body: { name: 'test' } }))
      .rejects.toMatchObject({ status: 403, error: 'CSRF_TOKEN_INVALID' });
    expect(server.writes).toHaveLength(2);
    expect(server.csrfReads).toBe(2);
    expect(server.handlerExecutions).toBe(0);
  });

  test.each([
    [500, 'INTERNAL_ERROR'],
    [500, 'CSRF_TOKEN_INVALID'],
    [403, 'FORBIDDEN'],
    [409, 'SEALED_BID_ALREADY_SUBMITTED'],
    [401, 'Unauthorized'],
  ])('never retries business or authorization error %s %s', async (status, error) => {
    const { api, server } = openApi();
    server.handlerError = { status, error };
    await expect(api.request('/api/r_auction/201/bid', { method: 'POST', body: { value: 8100.25 } }))
      .rejects.toMatchObject({ status, error });
    expect(server.writes).toHaveLength(1);
    expect(server.csrfReads).toBe(1);
    expect(server.handlerExecutions).toBe(1);
  });

  test('never retries a timeout with an unknown mutation outcome', async () => {
    const { api, server } = openApi();
    server.throwAfterHandler = true;
    await expect(api.request('/api/r_auction/201/bid', { method: 'POST', body: { value: 8100.25 } }))
      .rejects.toThrow('Network timeout');
    expect(server.writes).toHaveLength(1);
    expect(server.handlerExecutions).toBe(1);
  });

  test('does not submit a mutation when obtaining CSRF fails', async () => {
    const { api, server } = openApi();
    server.csrfUnavailable = true;
    await expect(api.request('/api/r_asset', { method: 'POST', body: { name: 'test' } }))
      .rejects.toMatchObject({ status: 503, error: 'CSRF_TOKEN_UNAVAILABLE' });
    expect(server.writes).toHaveLength(0);
    expect(server.handlerExecutions).toBe(0);
  });

  test('does not repeat the mutation when renewing a stale token fails', async () => {
    const { api, server } = openApi();
    await api.request('/api/r_asset', { method: 'POST', body: { name: 'warmup' } });
    server.expireCsrf();
    server.csrfUnavailable = true;
    await expect(api.request('/api/r_auction/201/bid', { method: 'POST', body: { value: 8100.25 } }))
      .rejects.toMatchObject({ status: 503, error: 'CSRF_TOKEN_UNAVAILABLE' });
    expect(server.writes).toHaveLength(2);
    expect(server.handlerExecutions).toBe(1);
  });

  test('does not retry GET requests or request a CSRF token for them', async () => {
    const { api, server, fetch } = openApi();
    server.readError = { status: 403, error: 'CSRF_TOKEN_INVALID' };
    await expect(api.request('/api/r_asset')).rejects.toMatchObject({ status: 403, error: 'CSRF_TOKEN_INVALID' });
    expect(server.csrfReads).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('shares the initial CSRF request between concurrent writes', async () => {
    const { api, server } = openApi();
    await Promise.all([
      api.request('/api/r_asset', { method: 'POST', body: { name: 'one' } }),
      api.request('/api/r_event', { method: 'POST', body: { name: 'two' } }),
    ]);
    expect(server.handlerExecutions).toBe(2);
    expect(server.csrfReads).toBe(1);
    expect(server.writes).toHaveLength(2);
  });

  test('shares CSRF renewal when concurrent writes encounter the same expired token', async () => {
    const { api, server } = openApi();
    await api.request('/api/r_asset', { method: 'POST', body: { name: 'warmup' } });
    server.expireCsrf();
    await Promise.all([
      api.request('/api/r_asset/101', { method: 'PUT', body: { name: 'one' } }),
      api.request('/api/r_event/301', { method: 'PATCH', body: { name: 'two' } }),
    ]);
    expect(server.handlerExecutions).toBe(3);
    expect(server.csrfReads).toBe(2);
    expect(server.writes).toHaveLength(5);
  });

  test('profile hydration during a pending CSRF read does not cancel a legitimate write', async () => {
    const { api, server } = openApi();
    let releaseCsrf;
    server.csrfGate = new Promise((resolve) => { releaseCsrf = resolve; });
    const pendingWrite = api.request('/api/r_asset', { method: 'POST', body: { name: 'test' } });
    expect(server.csrfReads).toBe(1);
    expect(server.writes).toHaveLength(0);
    api.setSession({ user: { user: 'buyer.test', name: 'Buyer Test', roleName: 'Buyer' } });
    releaseCsrf();
    await expect(pendingWrite).resolves.toMatchObject({ ok: true });
    expect(server.handlerExecutions).toBe(1);
    expect(server.writes).toHaveLength(1);
    expect(api.getSession().user.user).toBe('buyer.test');
  });

  test('clearing the session cancels a pending CSRF read before any business write', async () => {
    const { api, server } = openApi();
    let releaseCsrf;
    server.csrfGate = new Promise((resolve) => { releaseCsrf = resolve; });
    const pendingWrite = api.request('/api/r_auction/201/bid', { method: 'POST', body: { value: 8100.25 } });
    const rejection = expect(pendingWrite).rejects.toMatchObject({ status: 401, error: 'SESSION_CHANGED' });
    expect(server.csrfReads).toBe(1);
    api.clearSession();
    releaseCsrf();
    await rejection;
    expect(server.writes).toHaveLength(0);
    expect(server.handlerExecutions).toBe(0);
    expect(api.getSession()).toBeNull();
  });
});
