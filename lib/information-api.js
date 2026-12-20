import { INFORMATION_URL } from "./defaults.js";
import { articleId, currentSite, failure, refreshInformation, siteRequest } from "./information.js";

const CHUNK = 8 * 1024 * 1024;
const uuid = /^[a-f0-9]{32}$/;
const uploads = new WeakMap();

async function imagePart(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > CHUNK) throw failure(413, "图片分块不能超过 8 MiB。");
    chunks.push(chunk);
  }
  if (!size) throw failure(400, "图片分块为空。");
  return Buffer.concat(chunks);
}

export async function informationRequest(store, req, readJson) {
  const q = new URL(req.url, "http://localhost").searchParams;
  const feed = store.get(q.get("feedId"));
  if (!feed || feed.url !== INFORMATION_URL || req.headers["sec-fetch-site"] !== "same-origin" ||
      req.headers["x-rss-information"] !== "1") {
    throw failure(403, "请从 RSS 阅读器的 Information 订阅操作。");
  }
  const action = q.get("action");
  const method = req.method;
  if (action === "status" && method === "GET") {
    await refreshInformation(store, feed);
    return { state: store.snapshot() };
  }
  if (action === "comments" && ["GET", "POST"].includes(method)) {
    const id = q.get("itemId");
    if (!articleId.test(id) || !store.findItem(feed.id, id)) throw failure(404, "找不到这篇文章。");
    const path = "/api/v1/articles/" + id + "/comments";
    const input = method === "POST" ? await readJson(req) : null;
    const origin = await currentSite(store, feed, method === "POST");
    if (!store.findItem(feed.id, id)) throw failure(404, "文章已移除。");
    return siteRequest(origin, path, method, input ? { request_id: input.request_id, body: input.body } : undefined);
  }
  if (action === "submit" && method === "POST") {
    const { request_id, author, body, images } = await readJson(req);
    const origin = await currentSite(store, feed, true);
    const session = await siteRequest(origin, "/api/v1/submissions", "POST", { request_id, author, body, images });
    if (!uuid.test(session?.id) || !Array.isArray(session.files) || !session.files.every(f => uuid.test(f.id))) {
      throw failure(502, "投稿信息不完整，请重试。");
    }
    if (!uploads.has(feed)) uploads.set(feed, new Map());
    const sessions = uploads.get(feed);
    sessions.set(session.id, { origin, files: new Set(session.files.map(f => f.id)) });
    if (sessions.size > 32) sessions.delete(sessions.keys().next().value);
    return session;
  }
  const sid = q.get("submission"), file = q.get("file"), index = q.get("index");
  const part = action === "part" && method === "PUT" && uuid.test(file) && /^\d{1,3}$/.test(index);
  const publish = action === "publish" && method === "POST";
  if (!uuid.test(sid) || (!part && !publish)) throw failure(400, "无效的 Information 操作。");

  // A change of tunnel must never forward a chunk to a different submission server.
  const session = uploads.get(feed)?.get(sid);
  if (!session || (part && !session.files.has(file))) throw failure(409, "投稿会话已过期，请重新提交。");
  const bytes = part ? await imagePart(req) : undefined;
  const origin = await currentSite(store, feed, publish);
  if (origin !== session.origin) throw failure(409, "网站地址已变化，请重新提交。");
  const path = "/api/v1/submissions/" + sid;
  if (part) return siteRequest(origin, path + "/files/" + file + "/parts/" + index, "PUT", bytes);
  const result = await siteRequest(origin, path + "/publish", "POST");
  if (result.status !== "published" || !articleId.test(result.article_id)) {
    throw failure(502, "发布结果未确认，请重试。");
  }
  uploads.get(feed).delete(sid);
  // A failed list reload must not turn a confirmed publication into a second post.
  if (store.get(feed.id) === feed) {
    await refreshInformation(store, feed);
    if (store.findItem(feed.id, result.article_id)) return { published: true, state: store.snapshot() };
  }
  return { published: true };
}
