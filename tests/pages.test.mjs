import test from 'node:test';
import assert from 'node:assert/strict';
import { configurePages, githubRepository } from '../scripts/pages.mjs';

const options = { repository: 'example/sharx', token: 'test-only-token', siteURL: 'https://example.github.io/sharx/' };
const source = { branch: 'main', path: '/docs' };
function fixture({ pages, admin = true, homepage = null, failure } = {}) {
  const calls = [];
  const request = async (url, init) => {
    const endpoint = new URL(url).pathname.replace('/repos/example/sharx', '') || '/repository';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, endpoint, body });
    assert.equal(init.headers.Authorization, 'Bearer test-only-token');
    if (failure) return new Response('{}', { status: failure });
    if (init.method === 'GET') {
      if (endpoint === '/repository') return Response.json({ permissions: { admin }, homepage });
      return pages ? Response.json(pages) : Response.json({}, { status: 404 });
    }
    if (init.method === 'PUT') return new Response(null, { status: 204 });
    return Response.json(body, { status: init.method === 'POST' ? 201 : 200 });
  };
  return { calls, request };
}

test('GitHub remote parsing supports HTTPS and SSH, but rejects unsafe or unrelated URLs', () => {
  for (const remote of ['https://github.com/example/sharx.git', 'git+https://github.com/example/sharx.git', 'git@github.com:example/sharx.git', 'ssh://git@github.com/example/sharx.git', 'https://github.com/example/sharx/']) {
    assert.equal(githubRepository(remote), 'example/sharx');
  }
  assert.equal(githubRepository('https://github.com/example/.github.git'), 'example/.github');
  for (const remote of ['https://gitlab.com/example/sharx', 'https://user:password@github.com/example/sharx', 'https://github.com/example/sharx?token=x', 'https://github.com/example/sharx#x', 'https://github.com/example/../sharx', 'https://github.com/example/..', 'file:///example/sharx']) {
    assert.throws(() => githubRepository(remote));
  }
});

test('Pages setup creates branch-based publishing and the repository website link', async () => {
  const { calls, request } = fixture();
  const result = await configurePages({ ...options, request });
  assert.equal(result.configured, true);
  assert.equal(result.changed, true);
  assert.deepEqual(result.source, source);
  assert.deepEqual(calls.filter(call => call.method !== 'GET'), [
    { method: 'POST', endpoint: '/pages', body: { build_type: 'legacy', source } },
    { method: 'PATCH', endpoint: '/repository', body: { homepage: options.siteURL } },
  ]);
});

test('Pages setup is idempotent and check mode never changes GitHub settings', async () => {
  const existing = { source, build_type: 'legacy', html_url: options.siteURL, status: 'built' };
  const ready = fixture({ pages: existing, homepage: options.siteURL });
  assert.equal((await configurePages({ ...options, request: ready.request })).changed, false);
  assert.ok(ready.calls.every(call => call.method === 'GET'));
  const missing = fixture({ admin: false });
  const checked = await configurePages({ ...options, request: missing.request, check: true });
  assert.equal(checked.configured, false);
  assert.equal(checked.status, 'not configured');
  assert.ok(missing.calls.every(call => call.method === 'GET'));
});

test('Pages setup changes a different publishing source without disabling Actions', async () => {
  const { calls, request } = fixture({ pages: { source: { branch: 'gh-pages', path: '/' }, build_type: 'workflow' }, homepage: options.siteURL });
  await configurePages({ ...options, request });
  assert.deepEqual(calls.filter(call => call.method !== 'GET'), [
    { method: 'PUT', endpoint: '/pages', body: { build_type: 'legacy', source } },
  ]);
  assert.ok(calls.every(call => !call.endpoint.includes('actions')));
});

test('Pages setup refuses missing permissions and does not leak provider errors or tokens', async () => {
  const denied = fixture({ admin: false });
  await assert.rejects(configurePages({ ...options, request: denied.request }), /admin access/);
  assert.ok(denied.calls.every(call => call.method === 'GET'));
  const failed = fixture({ failure: 403 });
  await assert.rejects(configurePages({ ...options, request: failed.request }), /HTTP 403/);
  await assert.rejects(configurePages({ ...options, request: async () => { throw new Error('test-only-token in provider output'); } }), error => {
    assert.ok(!error.message.includes('test-only-token'));
    return /Unable to reach GitHub/.test(error.message);
  });
});

test('Pages setup preserves existing custom domains and rejects unsafe site URLs', async () => {
  const custom = fixture({ pages: { cname: 'custom.example', source, build_type: 'legacy' } });
  await assert.rejects(configurePages({ ...options, request: custom.request }), /custom Pages domain/);
  assert.ok(custom.calls.every(call => call.method === 'GET'));
  for (const siteURL of ['http://example.github.io/sharx/', 'https://user:password@example.github.io/', 'https://example.github.io/?token=x', 'https://example.github.io/#x']) {
    await assert.rejects(configurePages({ ...options, siteURL, request: custom.request }), /HTTPS URL/);
  }
});
