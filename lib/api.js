/**
 * dsh-rss-reader-user — HTTP API for the browser UI.
 *
 * Every route is registered on the harness webserver under
 * `/api/rss-reader-user/*`, so the panel talks to the host over the same origin it
 * was served from (no CORS, no separate port). Requests are additionally
 * fenced to the local UI:
 *
 * - only loopback sockets are served;
 * - the `Host` header must name a loopback address (a DNS-rebinding guard);
 * - a browser same-origin marker is required, so a page on another origin
 *   cannot drive the API through a simple form post.
 *
 * This is a convenience fence around a loopback-only server, not a substitute
 * for the harness's own authentication.
 *
 * @module dsh-rss-reader-user/api
 */

import { FeedFetchError, normalizeFeedUrl } from "./fetch.js";
import { refreshFeed } from "./refresh.js";
import { articleText, DEFAULT_TARGET, TARGET_LANGUAGES } from "./translate.js";
import { needsPublisher, readPublisher } from "./article.js";
import { informationRequest } from "./information-api.js";
import { currentSite } from "./information.js";
import { INFORMATION_URL } from "./defaults.js";

export function projectItemBody(item) {
  return {
    id: item.id,
    title: item.title,
    link: item.link,
    summary: item.summary,
    summaryMarkdown: item.summaryMarkdown ?? "",
    markdown: item.markdown ?? "",
    content: item.content ?? "",
    author: item.author,
    date: item.date,
    ...(item.pages ? { pages: item.pages } : {}),
    translation: item.translation ?? null
  };
}

/** Route prefix owned by this plugin. */
export const API_PREFIX = "/api/rss-reader-user";

/** JSON body cap. Binary image parts have their own bounded reader. */
const MAX_BODY_BYTES = 1024 * 1024;

/** Hostnames treated as loopback. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost", "[::1]"]);

/** Fetch-error codes caused by the caller's own input, not by the upstream. */
const CLIENT_ERROR_CODES = new Set(["empty-url", "invalid-url", "unsupported-scheme"]);

/**
 * Map a thrown error onto an HTTP status.
 *
 * A caller's malformed input is a 400, an unreachable or misbehaving upstream
 * is a 502, and anything unclassified is a 500 — so the UI can distinguish
 * "you typed this wrong" from "the feed is down" from "the plugin broke".
 *
 * @param {unknown} error - the thrown value.
 * @returns {number} the HTTP status to send.
 */
export function statusForError(error) {
  if (Number.isInteger(error?.statusCode)) return error.statusCode;
  if (error instanceof FeedFetchError) {
    return CLIENT_ERROR_CODES.has(error.code) ? 400 : 502;
  }
  return 500;
}

/**
 * Write a JSON response.
 * @param {import("node:http").ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable body.
 */
export function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

/**
 * Read and parse a JSON request body with a hard size cap.
 * @param {import("node:http").IncomingMessage} req - request.
 * @returns {Promise<object>} the parsed body ({} when empty).
 * @throws {Error} with `statusCode` set on malformed or oversized input.
 */
export async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const error = new Error("request body too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      const error = new Error("request body must be a JSON object");
      error.statusCode = 400;
      throw error;
    }
    return parsed;
  } catch (error) {
    if (error?.statusCode !== undefined) throw error;
    const wrapped = new Error("request body must be valid JSON");
    wrapped.statusCode = 400;
    throw wrapped;
  }
}

/**
 * Whether a request comes from the local UI.
 *
 * A bare `curl` is refused, while the browser panel passes: `fetch()` from a
 * page always sends `Sec-Fetch-Site`/`Sec-Fetch-Mode` plus an `Origin`, which
 * a non-browser client does not synthesize. Only those Fetch-metadata signals
 * and `Origin` are accepted — `Referer` is deliberately NOT one of them, since
 * it is trivially forged and some HTTP clients (PowerShell's included) set it
 * automatically.
 *
 * This is a tripwire, not an authority check: the real boundary is the
 * loopback bind plus the harness's own authentication.
 *
 * @param {import("node:http").IncomingMessage} req - request.
 * @returns {boolean} true when the request looks browser-initiated and local.
 */
export function isLocalUiRequest(req) {
  const remote = req.socket?.remoteAddress ?? "";
  const isLoopbackSocket = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!isLoopbackSocket) return false;

  const host = String(req.headers.host ?? "");
  const hostname = host.replace(/:\d+$/, "").toLowerCase();
  if (hostname.length > 0 && !LOOPBACK_HOSTS.has(hostname)) return false;

  if (req.headers["sec-fetch-site"] === "cross-site") return false;

  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0) {
    try {
      const originHost = new URL(origin).hostname.toLowerCase();
      if (!LOOPBACK_HOSTS.has(originHost)) return false;
    } catch {
      return false;
    }
    return true;
  }

  // No Origin: fall back to Fetch metadata, which browsers attach to every
  // same-origin fetch and non-browser clients do not send.
  return req.headers["sec-fetch-site"] === "same-origin" || req.headers["sec-fetch-mode"] !== undefined;
}

export function createRoutes({ store, coordinator, fetchOptions = {}, translator, modelCatalog }) {
  const translationInfo = () => translator?.describe() ?? { available: false, reason: "RSS 翻译已在插件配置中关闭。" };
  const modelSettings = async () => ({
    prefs: store.prefs(), active: translationInfo(), output: await translator.outputLimits?.()
  });
  const translations = new Map();
  const defaultTarget = translator?.defaultTarget || DEFAULT_TARGET;

  /** Wrap a handler with the local-UI fence and top-level error reporting. */
  const guard = (handler) => async (req, res) => {
    try {
      if (!isLocalUiRequest(req)) {
        sendJson(res, 403, { ok: false, error: "forbidden: this API is served to the local DSH UI only" });
        return;
      }
      // The store loads asynchronously at startup, and the webserver starts
      // accepting before that finishes. Without this, an early request would
      // read an empty store and could overwrite a real one with its snapshot.
      await store.load();
      await handler(req, res);
    } catch (error) {
      sendJson(res, statusForError(error), {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  };

  /** Reject a request whose method is not allowed. */
  const requireMethod = (req, res, method) => {
    if (req.method === method) return true;
    sendJson(res, 405, { ok: false, error: `method not allowed (use ${method})` });
    return false;
  };

  return [
    {
      kind: "exact",
      path: `${API_PREFIX}/information`,
      handler: guard(async (req, res) => {
        const result = await informationRequest(store, req, readJsonBody);
        sendJson(res, 200, { ok: true, result });
      })
    },
    {
      kind: "exact",
      path: `${API_PREFIX}/feeds`,
      handler: guard(async (req, res) => {
        const query = new URL(req.url ?? "/", "http://localhost").searchParams;
        const id = query.get("id") ?? "";
        if (req.method === "GET") {
          const state = store.snapshot({ sourcesOnly: query.get("view") === "sources" });
          sendJson(res, 200, { ok: true, state, refreshing: coordinator.busy });
          return;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const url = normalizeFeedUrl(body.url);
          const { feed, created } = store.add({ url, note: body.note });
          const outcome = await refreshFeed(store, feed.id, { ...fetchOptions, force: true });
          const invalid = !outcome.ok && (outcome.code === "not-a-feed" || outcome.code === "parse-failed");
          if (invalid && created) store.remove(feed.id);
          await store.flush();
          sendJson(res, created ? 201 : 200, {
            ok: true,
            created: created && !invalid,
            ...(invalid ? { removed: created } : {}),
            feedId: feed.id,
            outcome,
            state: store.snapshot()
          });
          return;
        }
        if (req.method === "PATCH" && !id && query.get("view") === "limits") {
          await store.setLimits(await readJsonBody(req));
          sendJson(res, 200, { ok:true, state:store.snapshot() });
          return;
        }
        if (req.method === "PATCH" && id) {
          const body = await readJsonBody(req);
          if (!Object.hasOwn(body, "note") || Object.keys(body).length !== 1) {
            sendJson(res, 400, { ok: false, error: "仅支持修改订阅注释。" });
            return;
          }
          await store.setNote(id, body.note);
          sendJson(res, 200, { ok: true, state: store.snapshot() });
          return;
        }
        if (req.method === "DELETE") {
          const removed = store.remove(id);
          if (!removed) {
            sendJson(res, 404, { ok: false, error: `feed not found: ${id}` });
            return;
          }
          await store.flush();
          sendJson(res, 200, { ok: true, state: store.snapshot() });
          return;
        }
        sendJson(res, 405, { ok: false, error: "method not allowed (use GET, POST, PATCH with id or DELETE)" });
      })
    },
    {
      kind: "exact",
      path: `${API_PREFIX}/refresh`,
      handler: guard(async (req, res) => {
        if (!requireMethod(req, res, "POST")) return;
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === "string" && id.length > 0) : undefined;
        const summary = await coordinator.run(store, { ...fetchOptions, ids, force: true });
        await store.flush();
        sendJson(res, 200, { ok: true, summary: { failed: summary.failed }, state: store.snapshot() });
      })
    },
    {
      kind: "exact",
      path: `${API_PREFIX}/item`,
      handler: guard(async (req, res) => {
        if (!requireMethod(req, res, "GET")) return;
        const url = new URL(req.url ?? "/", "http://localhost");
        const feedId = url.searchParams.get("feedId") || "";
        const itemId = url.searchParams.get("itemId") || "";
        if (url.searchParams.has("page")) {
          const image = await store.examPage(feedId,itemId,Number(url.searchParams.get("page")));
          if (!image) return sendJson(res,404,{ok:false,error:"未找到该页试卷。"});
          res.writeHead(200,{"content-type":"image/jpeg","content-length":image.length,
            "x-content-type-options":"nosniff","cache-control":"private, max-age=3600"});
          res.end(image);
          return;
        }
        // A cached article may be opened directly from All Feeds after a restart.
        const feed = store.get(feedId);
        let offline = "";
        if (feed?.url === INFORMATION_URL && store.findItem(feedId, itemId)) {
          try { await currentSite(store, feed); }
          catch (error) { offline = error.message; }
        }
        if (!offline && url.searchParams.get("full") === "auto") await readPublisher(store, feedId, itemId);
        const found = store.findItem(feedId, itemId);
        if (!found) {
          sendJson(res, 404, { ok: false, error: "文章不存在或已更新，请返回列表重试。" });
          return;
        }
        const item = projectItemBody(found.item);
        if (offline) {
          item.link = "";
          item.offline = offline;
        }
        sendJson(res, 200, {
          ok: true, item, canExpand: !!item.link && needsPublisher(found.item),
          translationInfo: { ...translationInfo(), targets: TARGET_LANGUAGES, defaultTarget }
        });
      })
    },
    {
      kind: "exact",
      path: `${API_PREFIX}/models`,
      handler: guard(async (req, res) => {
        if (!translator) {
          sendJson(res, 503, { ok: false, error: "翻译未启用。" });
          return;
        }
        if (req.method === "PATCH") {
          const values = await readJsonBody(req);
          if (!Object.keys(values).length) {
            sendJson(res, 400, { ok: false, error: "请选择翻译模型。" });
            return;
          }
          try {
            await store.setModelPrefs(values);
          } catch (err) {
            sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
            return;
          }
          sendJson(res, 200, { ok: true, ...await modelSettings() });
          return;
        }
        if (!requireMethod(req, res, "GET")) return;
        const result = await modelCatalog?.();
        sendJson(res, 200, {
          ok: true, ...await modelSettings(),
          catalog: { groups: result?.catalog?.groups ?? [] },
          ...(result?.ok ? {} : { warning: result?.error || "无法读取模型目录。" })
        });
      })
    },
    {
      kind: "exact",
      path: `${API_PREFIX}/translate`,
      handler: guard(async (req, res) => {
        if (!requireMethod(req, res, "POST")) return;
        if (translator === undefined) {
          sendJson(res, 503, { ok: false, error: "RSS 翻译未启用，请检查插件配置。" });
          return;
        }
        const body = await readJsonBody(req);
        const feedId = typeof body.feedId === "string" ? body.feedId : "";
        const itemId = typeof body.itemId === "string" ? body.itemId : "";
        const found = store.findItem(feedId, itemId);
        if (found === undefined) {
          sendJson(res, 404, { ok: false, error: "feed or item not found" });
          return;
        }
        const { item } = found;
        if (item.pages) return sendJson(res,400,{ok:false,error:"扫描试卷没有可翻译的文字层。"});
        const target = (typeof body.target === "string" && body.target.trim()) || defaultTarget;
        if (item.translation?.target === target) {
          sendJson(res, 200, { ok: true, cached: true, translation: item.translation });
          return;
        }

        const markdown = articleText(item);
        const title = item.title;
        const key = JSON.stringify([feedId, itemId, target]);
        let job = translations.get(key);
        if (!job) {
          job = Promise.resolve(translator.translate({ title, markdown, target }))
            .finally(() => translations.delete(key));
          translations.set(key, job);
        }
        const outcome = await job;
        if (outcome.status !== "ok") {
          // A model or configuration failure is an upstream problem, not the
          // caller's mistake, so it must not look like a bad request.
          sendJson(res, 502, { ok: false, error: outcome.error });
          return;
        }
        const latest = store.findItem(feedId, itemId)?.item;
        if (!latest || latest.title !== title || articleText(latest) !== markdown) {
          sendJson(res, 409, { ok: false, error: "文章已更新，请重新打开后翻译。" });
          return;
        }
        store.setItemTranslation(feedId, itemId, outcome);
        await store.flush();
        sendJson(res, 200, { ok: true, cached: false, translation: outcome });
      })
    },
  ];
}

export function registerApi(ctx, deps) {
  const disposers = [];
  for (const route of createRoutes(deps)) {
    disposers.push(ctx.webServer.register(route));
  }
  return disposers;
}
