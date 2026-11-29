import assert from 'node:assert/strict';
import test from 'node:test';
import { COMMENT_TOOLS, isCommentTool, runCommentTool, threads } from '../src/comments.js';

// Figma's comment records, trimmed to the fields the tools read
const FIGMA = [
  { id: '3', parent_id: '1', user: { handle: 'B' }, message: 'second reply', created_at: '2026-01-03T00:00:00Z' },
  { id: '1', parent_id: null, order_id: '1', user: { handle: 'A' }, message: 'open', created_at: '2026-01-01T00:00:00Z', page_id: '1:1', client_meta: { node_id: '5:6', page_id: '1:1' }, resolved_at: null },
  { id: '2', parent_id: '1', user: { handle: 'A' }, message_meta: [{ t: 'first ' }, { t: 'reply' }], created_at: '2026-01-02T00:00:00Z' },
  { id: '4', parent_id: null, order_id: '2', user: { handle: 'B' }, message: 'done', created_at: '2026-01-04T00:00:00Z', page_id: '9:9', client_meta: { x: 1, y: 2 }, resolved_at: '2026-01-05T00:00:00Z' },
  { id: '5', parent_id: null, message: 'gone', created_at: '2026-01-06T00:00:00Z', deleted_at: '2026-01-07T00:00:00Z' },
  { id: '6', parent_id: '1', message: 'gone reply', created_at: '2026-01-06T00:00:00Z', is_deleted: true },
];

test('threads: roots with their replies in order, deleted ones left out', () => {
  const all = threads(FIGMA);
  assert.deepEqual(all.map((t) => t.id), ['1', '4']);
  assert.deepEqual(all[0], {
    id: '1', author: 'A', message: 'open', createdAt: '2026-01-01T00:00:00Z', number: '1', pageId: '1:1', nodeId: '5:6', resolvedAt: null,
    replies: [
      { id: '2', author: 'A', message: 'first reply', createdAt: '2026-01-02T00:00:00Z' },
      { id: '3', author: 'B', message: 'second reply', createdAt: '2026-01-03T00:00:00Z' },
    ],
  });
  assert.equal(all[1].nodeId, null, 'a comment pinned to the canvas has no node');
});

test('threads: filters by page, node and resolved state', () => {
  const ids = (/** @type {any} */ f) => threads(FIGMA, f).map((t) => t.id);
  assert.deepEqual(ids({ pageId: '9:9' }), ['4']);
  assert.deepEqual(ids({ nodeId: '5:6' }), ['1']);
  assert.deepEqual(ids({ resolved: true }), ['4']);
  assert.deepEqual(ids({ resolved: false }), ['1']);
  assert.deepEqual(ids({ pageId: '1:1', resolved: true }), []);
});

/** A fake web API that records requests and answers with `reply` */
const fakeApi = (/** @type {{ status: number, data: any }} */ reply) => {
  /** @type {any[]} */
  const sent = [];
  return { sent, api: async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => (sent.push([method, path, body]), reply) };
};
const parse = (/** @type {any} */ result) => JSON.parse(result.content[0].text);

test('get_comments: GETs the file comments and applies filters (URL-style node ids too)', async () => {
  const { api, sent } = fakeApi({ status: 200, data: { error: false, meta: FIGMA } });
  const result = await runCommentTool('get_comments', 'KEY', { pageId: '1-1', resolved: false }, api);
  assert.deepEqual(sent, [['GET', '/api/file/KEY/comments', undefined]]);
  assert.deepEqual(parse(result).map((/** @type {any} */ t) => t.id), ['1']);
});

test('reply_to_comment: POSTs to the thread as the editor does', async () => {
  const { api, sent } = fakeApi({ status: 200, data: { meta: { id: '7', user: { handle: 'A' }, message: 'thanks', created_at: 't' } } });
  const result = await runCommentTool('reply_to_comment', 'KEY', { commentId: '1', message: ' thanks ' }, api);
  const [method, path, body] = sent[0];
  assert.equal(method, 'POST');
  assert.equal(path, '/api/file/KEY/comments/1');
  assert.deepEqual({ ...body, uuid: undefined }, { file_key: 'KEY', uuid: undefined, message_meta: [{ t: 'thanks' }], attachments: [] });
  assert.match(body.uuid, /^[0-9a-f-]{36}$/);
  assert.deepEqual(parse(result), { id: '7', author: 'A', message: 'thanks', createdAt: 't', threadId: '1' });
  assert.ok((await runCommentTool('reply_to_comment', 'KEY', { commentId: '1', message: '  ' }, api)).isError);
  assert.equal(sent.length, 1, 'an empty reply is not sent');
});

test('resolve_comment: PUTs resolved_at "true", or "false" to reopen', async () => {
  const { api, sent } = fakeApi({ status: 200, data: { meta: { resolved_at: '2026-01-05T00:00:00Z' } } });
  assert.deepEqual(parse(await runCommentTool('resolve_comment', 'KEY', { commentId: 4 }, api)), { id: '4', resolvedAt: '2026-01-05T00:00:00Z', resolved: true });
  await runCommentTool('resolve_comment', 'KEY', { commentId: '4', resolved: false }, api);
  assert.deepEqual(sent, [
    ['PUT', '/api/file/KEY/comments/4', { resolved_at: 'true' }],
    ['PUT', '/api/file/KEY/comments/4', { resolved_at: 'false' }],
  ]);
});

test("comment tools: bad ids aren't sent; Figma's refusals come back in its words", async () => {
  const { api, sent } = fakeApi({ status: 404, data: { error: true, message: 'Sorry, this comment is unavailable.' } });
  assert.ok((await runCommentTool('resolve_comment', 'KEY', { commentId: '../x' }, api)).isError);
  assert.ok((await runCommentTool('reply_to_comment', 'KEY', { message: 'hi' }, api)).isError);
  assert.equal(sent.length, 0);
  const refused = await runCommentTool('reply_to_comment', 'KEY', { commentId: '9', message: 'hi' }, api);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Sorry, this comment is unavailable\./);
});

test('comment tools: listed with read/write hints', () => {
  assert.deepEqual(COMMENT_TOOLS.map((t) => t.name), ['get_comments', 'reply_to_comment', 'resolve_comment']);
  assert.ok(isCommentTool('get_comments') && !isCommentTool('get_node'));
  assert.equal(/** @type {any} */ (COMMENT_TOOLS[0].annotations).readOnlyHint, true);
  assert.equal(/** @type {any} */ (COMMENT_TOOLS[1].annotations).readOnlyHint, false);
});
