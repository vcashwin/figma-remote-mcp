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

/** A fake web API that records requests: GET answers with FIGMA's comments, anything else with `write` */
const fakeApi = (/** @type {{ status: number, data: any }} */ write, /** @type {{ status: number, data: any }} */ list = { status: 200, data: { error: false, meta: FIGMA } }) => {
  /** @type {any[]} */
  const sent = [];
  return {
    sent,
    api: async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => (sent.push([method, path, body]), method === 'GET' ? list : write),
  };
};
const parse = (/** @type {any} */ result) => JSON.parse(result.content[0].text);
const GET = ['GET', '/api/file/KEY/comments', undefined];

test('get_comments: GETs the file comments and applies filters (URL-style node ids too)', async () => {
  const { api, sent } = fakeApi({ status: 500, data: null });
  const result = await runCommentTool('get_comments', 'KEY', { pageId: '1-1', resolved: false }, api);
  assert.deepEqual(sent, [GET]);
  assert.deepEqual(parse(result).map((/** @type {any} */ t) => t.id), ['1']);
  const ids = async (/** @type {any} */ args) => parse(await runCommentTool('get_comments', 'KEY', args, api)).map((/** @type {any} */ t) => t.id);
  assert.deepEqual(await ids({ nodeId: '9-9' }), ['4'], "a page's id as nodeId: the page's threads");
  assert.deepEqual(await ids({ nodeId: '5:6' }), ['1']);
});

test('reply_to_comment: POSTs to the thread as the editor does; a reply id stands for its thread', async () => {
  const { api, sent } = fakeApi({ status: 200, data: { meta: { id: '7', user: { handle: 'A' }, message: 'thanks', created_at: 't' } } });
  const result = await runCommentTool('reply_to_comment', 'KEY', { commentId: '3', message: ' thanks ' }, api);
  assert.deepEqual(sent[0], GET);
  const [method, path, body] = sent[1];
  assert.equal(method, 'POST');
  assert.equal(path, '/api/file/KEY/comments/1');
  assert.deepEqual({ ...body, uuid: undefined }, { file_key: 'KEY', uuid: undefined, message_meta: [{ t: 'thanks' }], attachments: [] });
  assert.match(body.uuid, /^[0-9a-f-]{36}$/);
  assert.deepEqual(parse(result), { id: '7', author: 'A', message: 'thanks', createdAt: 't', threadId: '1' });
  assert.ok((await runCommentTool('reply_to_comment', 'KEY', { commentId: '1', message: '  ' }, api)).isError);
  assert.equal(sent.length, 2, 'an empty reply sends nothing');
});

test('resolve_comment: PUTs resolved_at "true", or "false" to reopen', async () => {
  const { api, sent } = fakeApi({ status: 200, data: { meta: { resolved_at: '2026-01-05T00:00:00Z' } } });
  assert.deepEqual(parse(await runCommentTool('resolve_comment', 'KEY', { commentId: 4 }, api)), { id: '4', resolvedAt: '2026-01-05T00:00:00Z', resolved: true });
  await runCommentTool('resolve_comment', 'KEY', { commentId: '2', resolved: false }, api);
  assert.deepEqual(sent, [GET, ['PUT', '/api/file/KEY/comments/4', { resolved_at: 'true' }], GET, ['PUT', '/api/file/KEY/comments/1', { resolved_at: 'false' }]]);
});

test("comment tools: bad, unknown or deleted ids aren't sent; Figma's refusals come back in its words", async () => {
  const { api, sent } = fakeApi({ status: 404, data: { error: true, message: 'Sorry, this comment is unavailable.' } });
  assert.ok((await runCommentTool('resolve_comment', 'KEY', { commentId: '../x' }, api)).isError);
  assert.ok((await runCommentTool('reply_to_comment', 'KEY', { message: 'hi' }, api)).isError);
  assert.equal(sent.length, 0);
  for (const commentId of ['99', '5']) {
    const missing = await runCommentTool('resolve_comment', 'KEY', { commentId }, api);
    assert.match(missing.content[0].text, /no comment/);
  }
  assert.deepEqual(sent, [GET, GET], 'only looked up');
  const refused = await runCommentTool('reply_to_comment', 'KEY', { commentId: '1', message: 'hi' }, api);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Sorry, this comment is unavailable\./);
  const listRefused = await runCommentTool('get_comments', 'KEY', {}, fakeApi({ status: 0, data: null }, { status: 403, data: { error: true, message: 'Nope' } }).api);
  assert.match(listRefused.content[0].text, /Nope/);
});

test('comment tools: listed with read/write hints', () => {
  assert.deepEqual(COMMENT_TOOLS.map((t) => t.name), ['get_comments', 'reply_to_comment', 'resolve_comment']);
  assert.ok(isCommentTool('get_comments') && !isCommentTool('get_node'));
  assert.equal(/** @type {any} */ (COMMENT_TOOLS[0].annotations).readOnlyHint, true);
  assert.equal(/** @type {any} */ (COMMENT_TOOLS[1].annotations).readOnlyHint, false);
});

test('engine.comments: the session request, a URL node-id as filter, the file kept only on success, 401 as sign-out', async () => {
  const { createEngine } = await import('../src/engine.js');
  /** @type {any[]} */
  const fetched = [];
  let status = 200;
  const context = /** @type {any} */ ({
    addInitScript: async () => {},
    route: async () => {},
    on: () => {},
    request: {
      fetch: async (/** @type {string} */ url, /** @type {any} */ options) => (
        fetched.push([url, options]), { status: () => status, json: async () => ({ error: false, meta: FIGMA }) }
      ),
    },
  });
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const engine = await createEngine({ context, putAsset: () => '', log });
  const result = await engine.comments('get_comments', { fileKey: 'https://www.figma.com/design/AAAAAAAAAAAA/x?node-id=9-9' });
  assert.deepEqual(parse(result).map((/** @type {any} */ t) => t.id), ['4'], "the URL's node-id (a page) filters");
  assert.equal(fetched[0][0], 'https://www.figma.com/api/file/AAAAAAAAAAAA/comments');
  assert.equal(fetched[0][1].headers['x-csrf-bypass'], 'yes');
  assert.equal(engine.currentFile?.key, 'AAAAAAAAAAAA');
  status = 404;
  assert.ok((await engine.comments('get_comments', { fileKey: 'BBBBBBBBBBBB' })).isError);
  assert.equal(engine.currentFile?.key, 'AAAAAAAAAAAA', 'a refused file does not become the current one');
  status = 401;
  await assert.rejects(engine.comments('get_comments', {}), (/** @type {any} */ err) => err.code === 'auth');
});
