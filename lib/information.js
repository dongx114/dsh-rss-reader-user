/** Resolve the public Information address. Never take a target from the browser. */
import { fetchUrl, requestUrl } from "./fetch.js";
import { INFORMATION_URL } from "./defaults.js";

const readmes = [
  "https://raw.githubusercontent.com/dongx114/Information/main/README.md",
  "https://api.github.com/repos/dongx114/Information/contents/README.md?ref=main"
];
const tunnel = /^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com$/;
export const articleId = /^\d{8}-[a-f0-9]{10}$/;
const states = new WeakMap();
const pending = new WeakMap();
export const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });

export function siteStatus(feed) {
  return states.get(feed)?.status;
}

async function address(options) {
  for (const endpoint of readmes) {
    const url = new URL(endpoint);
    url.searchParams.set("_", Date.now());
    try {
      const result = await fetchUrl(url.href, {
        ...options, timeoutMs: 8000, maxBytes: 4096, redirect: "error",
        headers: { accept: "application/vnd.github.raw+json", "cache-control": "no-cache" }
      });
      const text = result.body.trim();
      if (text === "已停止") return "";
      const origin = text.replace(/\/$/, "");
      if (tunnel.test(origin)) return origin;
    } catch {
      if (options.signal?.aborted) break;
    }
  }
  throw failure(503, "无法从 GitHub 获取网站地址，请稍后重试。");
}

export async function siteRequest(origin, path, method = "GET", data, options = {}) {
  if (!tunnel.test(origin) || !path.startsWith("/")) throw failure(400, "无效的网站地址。");
  const binary = Buffer.isBuffer(data);
  const headers = { accept: "application/json", "cache-control": "no-cache" };
  if (data !== undefined) headers["content-type"] = binary ? "application/octet-stream" : "application/json";
  try {
    const result = await requestUrl(origin + path, {
      ...options, redirect: "error", headers, maxBytes: 8 * 1024 * 1024,
      timeoutMs: path.endsWith("/publish") ? 180000 : binary ? 120000 : 15000
    }, method, binary ? data : JSON.stringify(data));
    return JSON.parse(result.body);
  } catch (err) {
    if (err.status >= 400 && err.status < 500) {
      throw failure(err.status, err.status === 429 ? "请求过于频繁，请稍后重试。" :
        "网站未接受请求，请检查内容或重新获取网站（HTTP " + err.status + "）。");
    }
    throw failure(503, "网站暂时无法连接，请稍后重新获取。");
  }
}

function parseListing(origin, listing) {
  if (!Array.isArray(listing?.items)) throw failure(502, "无法读取网站文章列表。");
  const items = listing.items.map(row => {
    const date = row?.published_at?.replace(" ", "T") + ":00+08:00";
    if (!articleId.test(row?.id) || row.url !== "/articles/" + row.id ||
        typeof row.title !== "string" || !row.title.trim() || !Number.isFinite(Date.parse(date))) {
      throw failure(502, "网站文章列表不完整，请稍后重试。");
    }
    return { id: row.id, link: origin + row.url, title: row.title, author: String(row.author || ""),
      date: new Date(date).toISOString() };
  });
  return { format: "information", title: "Information", link: origin + "/", items };
}

function rebase(feed, url) {
  const old = feed.siteLink;
  if (!old || old === url || !tunnel.test(old.slice(0, -1)) || !old.endsWith("/")) return;
  for (const item of feed.items) {
    if (item.link?.startsWith(old)) item.link = url + item.link.slice(old.length);
    for (const body of [item, item.translation]) {
      if (body?.markdown) body.markdown = body.markdown.replaceAll("](" + old, "](" + url);
    }
  }
}

async function update(store, feed, options) {
  const current = () => store.get(feed.id) === feed && feed.url === INFORMATION_URL;
  if (!current()) throw failure(404, "找不到 Information 订阅。");
  const result = { feedId: feed.id, ok: true, added: 0, total: feed.items.length, notModified: false };
  const network = { env: options.env, signal: options.signal };
  let status;
  try {
    const origin = await address(network);
    if (!origin) {
      status = { message: "网站未开启" };
      if (current()) store.applyFetch(feed.id, { notModified: true });
      result.notModified = true;
    } else {
      const [health, info] = await Promise.all(["/health", "/api/v1/info"].map(
        path => siteRequest(origin, path, "GET", undefined, network)));
      if (health?.service !== "information" || health.status !== "ok" || info?.public_url !== origin) {
        throw failure(503, "网站地址已失效，请重新获取。");
      }
      const listing = await siteRequest(origin, "/api/v1/articles", "GET", undefined, network);
      const latest = parseListing(origin, listing);
      if (!current()) throw failure(404, "订阅已移除。");
      rebase(feed, latest.link);
      const { added, total } = store.applyFetch(feed.id, { feed: latest, url: INFORMATION_URL });
      Object.assign(result, { added, total });
      status = { url: origin };
    }
  } catch (err) {
    const message = err.statusCode ? err.message : "无法读取网站数据，请稍后重试。";
    status = { message };
    if (current()) store.applyError(feed.id, message);
    Object.assign(result, { ok: false, error: message, code: "information" });
  }
  states.set(feed, { status, checked: Date.now() });
  return result;
}

// Opening the source, scheduled refresh and manual refresh share a single lookup.
export function refreshInformation(store, feed, options = {}) {
  if (!pending.has(feed)) {
    pending.set(feed, update(store, feed, options).finally(() => pending.delete(feed)));
  }
  return pending.get(feed);
}

export async function currentSite(store, feed, force = false) {
  const state = states.get(feed);
  if (force || !state || pending.has(feed) || Date.now() - state.checked >= 45000) {
    await refreshInformation(store, feed);
  }
  const status = siteStatus(feed);
  if (!status?.url || store.get(feed.id) !== feed || feed.url !== INFORMATION_URL) {
    throw failure(503, status?.message || "请重新获取网站。");
  }
  return status.url;
}
