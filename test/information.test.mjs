import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeedStore } from "../lib/store.js";
import { DEFAULT_FEEDS, INFORMATION_URL } from "../lib/defaults.js";
import { normalizeFeedUrl } from "../lib/fetch.js";
import { refreshFeed } from "../lib/refresh.js";
import { informationRequest } from "../lib/information-api.js";

const first = "https://reader-fixture.trycloudflare.com";
const next = "https://changed-fixture.trycloudflare.com";
const id = "20260601-0123456789";
const row = { id, title: "Sample", author: "Test", published_at: "2026-06-01 14:00", url: "/articles/" + id };
const sid = "1".repeat(32), file = "2".repeat(32);

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "rss-user-"));
  const options = { file: join(dir, "feeds.json"), defaults: DEFAULT_FEEDS };
  const store = await new FeedStore(options).load();
  t.after(async () => {
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const feed = store.findByUrl(INFORMATION_URL);
  const data = { entry: first, rows: [row], calls: [] };
  const reply = body => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const { hostname, origin, pathname } = new URL(url);
    data.calls.push({ origin, pathname, ...opts });
    if (hostname === "raw.githubusercontent.com" && data.rawError) throw Error("unavailable");
    if (["raw.githubusercontent.com", "api.github.com"].includes(hostname)) return new Response(data.entry + "\n");
    if (pathname === "/health") return reply({ status: "ok", service: "information" });
    if (pathname === "/api/v1/info") return reply({ public_url: data.publicUrl ?? origin });
    if (pathname === "/api/v1/articles") return reply({ items: data.rows });
    if (pathname.endsWith("/comments")) return opts.method === "GET" ? reply({ items: [] }) : reply({ comment: { id: "1" } });
    if (pathname === "/api/v1/submissions") return reply({ id: sid, files: [{ id: file }] });
    if (pathname.endsWith("/parts/0")) return reply({ ok: true });
    if (pathname.endsWith("/publish")) return reply({ status: "published", article_id: id });
    throw Error("unexpected path");
  });
  const refresh = () => refreshFeed(store, feed.id, { env: {} });
  const request = (action, method = "GET", query = {}, body, headers = {}) => informationRequest(store, {
    method, url: "/?" + new URLSearchParams({ feedId: feed.id, action, ...query }),
    headers: { "sec-fetch-site": "same-origin", "x-rss-information": "1", ...headers },
    async *[Symbol.asyncIterator]() { yield body; }
  }, async () => body);
  const status = () => store.snapshot().feeds.find(f => f.information).site;
  return { options, store, feed, data, refresh, request, status };
}

test("first run seeds exactly 15 public subscriptions, never repopulates deletions", async t => {
  const { store, options, feed } = await fixture(t);
  assert.equal(store.list().length, 15);
  assert.equal(new Set(store.list().map(f => f.url)).size, 15);
  assert.equal(store.snapshot().feeds.filter(f => f.information).length, 1);
  assert.equal(feed.url, normalizeFeedUrl(INFORMATION_URL + "/blob/main/README.md"));
  assert.doesNotMatch(JSON.stringify(DEFAULT_FEEDS), /trycloudflare|[?@]|translation|token|password/i);
  for (const f of store.list()) store.remove(f.id);
  await store.flush();
  const reopened = await new FeedStore(options).load();
  assert.equal(reopened.list().length, 0);
  await reopened.dispose();
});

test("README lookup supports fallback, simultaneous requests, rotation and empty listings", async t => {
  const { feed, data, refresh, status } = await fixture(t);
  data.rawError = true;
  await Promise.all([refresh(), refresh()]);
  assert.equal(data.calls.filter(c => c.pathname === "/health").length, 1);
  assert.equal(feed.items[0].date, "2026-06-01T06:00:00.000Z");
  const text = "![](" + first + "/cover.jpg)";
  Object.assign(feed.items[0], { markdown: text, publisherBody: true, translation: { markdown: text } });
  data.entry = next + "/";
  assert.equal((await refresh()).added, 0);
  assert.equal(feed.url, INFORMATION_URL);
  assert.equal(status().url, next);
  assert.equal(feed.items[0].link, next + row.url);
  assert.equal(feed.items[0].markdown, "![](" + next + "/cover.jpg)");
  assert.equal(feed.items[0].translation.markdown, feed.items[0].markdown);
  data.rows = [];
  assert.equal((await refresh()).total, 0);
});

test("stopped, unverified and malformed sites keep the last list and block writes", async t => {
  const { data, request, feed, status, refresh } = await fixture(t);
  await refresh();
  data.entry = "已停止";
  await request("status");
  assert.equal(status().message, "网站未开启");
  for (const entry of ["http://127.0.0.1", first + ".invalid", first + "/extra", first + "\n" + next]) {
    data.entry = entry;
    await assert.rejects(request("submit", "POST", {}, {}), /GitHub/);
  }
  data.entry = first;
  data.publicUrl = next;
  await assert.rejects(request("comments", "POST", { itemId: id }, { body: "hello" }), /失效/);
  data.publicUrl = first;
  data.rows = [{ ...row, url: "/wrong" }];
  assert.equal((await refresh()).ok, false);
  assert.equal(status().url, undefined);
  assert.equal(feed.items.length, 1);
  assert.ok(data.calls.every(c => c.method === "GET" && [first, "https://raw.githubusercontent.com", "https://api.github.com"].includes(c.origin)));
});

test("only the built-in source supports public actions, same-origin requests are required", async t => {
  const { store, request, data } = await fixture(t);
  const other = store.add({ url: first, format: "information" }).feed;
  await assert.rejects(request("status", "GET", { feedId: other.id }), { statusCode: 403 });
  await assert.rejects(request("status", "GET", {}, null, { "sec-fetch-site": "cross-site" }), { statusCode: 403 });
  for (const action of ["start", "stop", "manage", "delete", "hide", "list"]) {
    await assert.rejects(request(action, "POST"), { statusCode: 400 });
  }
  assert.equal(data.calls.length, 0);
});

test("comments and uploads use the verified address and never follow redirects", async t => {
  const { request, data, refresh } = await fixture(t);
  await refresh();
  assert.deepEqual(await request("comments", "GET", { itemId: id }), { items: [] });
  await request("comments", "POST", { itemId: id }, { body: "Hi", request_id: "a", extra: 1 });
  await request("submit", "POST", {}, { author: "A", body: "Text", images: [] });
  await request("part", "PUT", { submission: sid, file, index: "0" }, Buffer.from("test"));
  const result = await request("publish", "POST", { submission: sid });
  assert.ok(result.published);
  assert.ok(data.calls.every(c => c.redirect === "error"));
  const writes = data.calls.filter(c => c.method !== "GET");
  assert.equal(writes.length, 4);
  assert.ok(writes.every(c => c.origin === first));
  assert.deepEqual(JSON.parse(writes[0].body), { request_id: "a", body: "Hi" });
  assert.equal(writes[2].body.toString(), "test");
});

test("an upload cannot be resumed against a different tunnel", async t => {
  const { request, data, refresh } = await fixture(t);
  await request("submit", "POST", {}, { body: "Text" });
  data.entry = next;
  await refresh();
  await assert.rejects(request("part", "PUT", { submission: sid, file, index: "0" }, Buffer.from("test")), /地址已变化/);
  await assert.rejects(request("publish", "POST", { submission: sid }), /地址已变化/);
  assert.equal(data.calls.filter(c => c.method !== "GET").length, 1);
});
