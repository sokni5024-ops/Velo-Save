import test from 'node:test';
import assert from 'node:assert/strict';
import { formatHttpFailureMessage, parseApiResponse } from './http';

test('formatHttpFailureMessage distinguishes missing backend 404 from server errors', () => {
  assert.match(formatHttpFailureMessage(404), /HTTP 404/);
  assert.match(formatHttpFailureMessage(504), /HTTP 504/);
  assert.equal(formatHttpFailureMessage(422, 'រកមិនឃើញបញ្ជីភាគ'), 'រកមិនឃើញបញ្ជីភាគ');
});

test('parseApiResponse handles HTML 404 response without throwing JSON parse error', async () => {
  const res = new Response('<!doctype html><html><body>404 Not Found</body></html>', {
    status: 404,
    headers: { 'Content-Type': 'text/html' },
  });
  const parsed = await parseApiResponse<{ items: unknown[] }>(res);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.status, 404);
  assert.equal(parsed.data, null);
  assert.match(parsed.errorMessage || '', /HTTP 404/);
});

test('parseApiResponse extracts server error message on 422 JSON response', async () => {
  const res = new Response(JSON.stringify({ error: 'តំណភ្ជាប់មិនត្រឹមត្រូវទេ' }), {
    status: 422,
    headers: { 'Content-Type': 'application/json' },
  });
  const parsed = await parseApiResponse<{ episodes: unknown[] }>(res);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.status, 422);
  assert.equal(parsed.errorMessage, 'តំណភ្ជាប់មិនត្រឹមត្រូវទេ');
});

test('parseApiResponse parses valid 200 JSON payload', async () => {
  const res = new Response(JSON.stringify({ totalCount: 41, episodes: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const parsed = await parseApiResponse<{ totalCount: number; episodes: unknown[] }>(res);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data?.totalCount, 41);
  assert.equal(parsed.errorMessage, null);
});
