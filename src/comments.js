// File comments: the Plugin API can't see them, so these tools use figma.com's own web API (the calls the editor's
// comment panel makes) with the signed-in session. No editor page is needed.
import { randomUUID } from 'node:crypto';
import { errorResult as fail } from './engine.js';
import { normalize } from './plugin-tools.js';

/** @typedef {(method: string, path: string, body?: object) => Promise<{ status: number, data: any }>} Api */

const COMMENT_ID = { type: 'string', description: "The thread's id (the `id` of a thread from get_comments); a reply's id stands for its thread." };

/** @type {import('./engine.js').Tool[]} */
export const COMMENT_TOOLS = [
  {
    name: 'get_comments',
    description:
      "The file's comment threads, oldest first: each with its id, number (#n in Figma), author, message, page and node it is pinned to, when it was resolved, and its replies. Filter by page, node or resolved state.",
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'Only threads on this page (e.g. 12:34).' },
        nodeId: {
          type: 'string',
          description: "Only threads pinned directly to this node (not to nodes inside it), or on this page if it is a page's id. A fileKey URL's node-id is used when pageId and nodeId are left out.",
        },
        resolved: { type: 'boolean', description: 'true: only resolved threads; false: only open ones. Default: both.' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'reply_to_comment',
    description: 'Replies in a comment thread, as the signed-in Figma account. Everyone in the file sees the reply.',
    inputSchema: {
      type: 'object',
      properties: { commentId: COMMENT_ID, message: { type: 'string', description: 'The reply, plain text.' } },
      required: ['commentId', 'message'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'resolve_comment',
    description: 'Resolves a comment thread (or reopens it with resolved: false).',
    inputSchema: {
      type: 'object',
      properties: { commentId: COMMENT_ID, resolved: { type: 'boolean', description: 'false reopens the thread. Default: true.' } },
      required: ['commentId'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

const NAMES = new Set(COMMENT_TOOLS.map((t) => t.name));
/** @param {string} name */
export const isCommentTool = (name) => NAMES.has(name);

/** A node or page id argument, URL spelling (12-34) accepted @param {unknown} id */
const idArg = (id) => (typeof id === 'string' && id.trim() ? String(normalize(id.trim())) : undefined);
const text = (/** @type {unknown} */ data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

/** One comment as the tools show it @param {any} c */
const comment = (c) => ({
  id: c.id,
  author: c.user?.handle ?? null,
  message: c.message ?? (c.message_meta ?? []).map((/** @type {any} */ m) => m?.t ?? '').join(''),
  createdAt: c.created_at,
});

/**
 * Figma's comments as threads (deleted ones left out): roots with their replies.
 * @param {any[]} comments @param {{ pageId?: string, nodeId?: string, resolved?: boolean }} filter
 */
export function threads(comments, filter = {}) {
  const live = comments.filter((c) => c && !c.deleted_at && !c.is_deleted);
  /** @type {Map<string, any[]>} */
  const replies = new Map();
  for (const c of live) if (c.parent_id) replies.set(String(c.parent_id), [...(replies.get(String(c.parent_id)) ?? []), c]);
  const byTime = (/** @type {any} */ a, /** @type {any} */ b) => String(a.created_at).localeCompare(String(b.created_at));
  return live
    .filter((c) => !c.parent_id)
    .filter((c) => filter.resolved === undefined || Boolean(c.resolved_at) === filter.resolved)
    .filter((c) => !filter.pageId || (c.page_id ?? c.client_meta?.page_id) === filter.pageId)
    .filter((c) => !filter.nodeId || c.client_meta?.node_id === filter.nodeId || (c.page_id ?? c.client_meta?.page_id) === filter.nodeId)
    .sort(byTime)
    .map((c) => ({
      ...comment(c),
      number: c.order_id ?? null,
      pageId: c.page_id ?? c.client_meta?.page_id ?? null,
      nodeId: c.client_meta?.node_id ?? null,
      resolvedAt: c.resolved_at ?? null,
      replies: (replies.get(String(c.id)) ?? []).sort(byTime).map(comment),
    }));
}

/**
 * Runs a comment tool on a file.
 * @param {string} tool @param {string} fileKey @param {Record<string, unknown>} args @param {Api} api
 * @returns {Promise<import('./engine.js').ToolResult>}
 */
export async function runCommentTool(tool, fileKey, args, api) {
  const base = `/api/file/${encodeURIComponent(fileKey)}/comments`;
  const id = typeof args.commentId === 'string' || typeof args.commentId === 'number' ? String(args.commentId).trim() : '';
  if (tool !== 'get_comments' && !/^\d+$/.test(id)) return fail('commentId must be the id of a thread (from get_comments).');
  /** Figma's answer, or its refusal in its words */
  const send = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {object | undefined} */ body = undefined) => {
    const { status, data } = await api(method, path, body);
    if (status >= 200 && status < 300 && !data?.error) return { data };
    const why = typeof data?.message === 'string' ? data.message : `HTTP ${status}`;
    return { error: fail(`Figma refused ${tool} (${why}).${status === 403 || status === 404 ? ' Check the file key, the comment id, and that this account can comment on the file.' : ''}`) };
  };

  const message = typeof args.message === 'string' ? args.message.trim() : '';
  if (tool === 'reply_to_comment' && !message) return fail('message must be the text of the reply.');

  const list = await send('GET', base);
  if (list.error) return list.error;
  /** @type {any[]} */
  const all = Array.isArray(list.data?.meta) ? list.data.meta : [];
  if (tool === 'get_comments') {
    return text(threads(all, {
      pageId: idArg(args.pageId),
      nodeId: idArg(args.nodeId),
      resolved: typeof args.resolved === 'boolean' ? args.resolved : undefined,
    }));
  }
  // Replies and resolutions belong to a thread: a reply's id stands for its thread.
  const target = all.find((c) => String(c?.id) === id && !c.deleted_at && !c.is_deleted);
  if (!target) return fail(`There is no comment ${id} in this file (get_comments lists its threads).`);
  const thread = String(target.parent_id ?? target.id);
  if (tool === 'reply_to_comment') {
    const r = await send('POST', `${base}/${thread}`, { file_key: fileKey, uuid: randomUUID(), message_meta: [{ t: message }], attachments: [] });
    if (r.error) return r.error;
    return text({ ...comment(r.data?.meta ?? {}), threadId: thread });
  }
  if (tool === 'resolve_comment') {
    const resolved = args.resolved !== false;
    // the editor sends the flag as a string; Figma stamps the time
    const r = await send('PUT', `${base}/${thread}`, { resolved_at: String(resolved) });
    if (r.error) return r.error;
    return text({ id: thread, resolvedAt: r.data?.meta?.resolved_at ?? null, resolved });
  }
  return fail(`Unknown tool: ${tool}`);
}
