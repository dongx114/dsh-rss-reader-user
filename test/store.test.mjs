/**
 * dsh-rss-reader-user — store, refresh orchestration, and API surface tests.
 *
 * The network is never touched: `globalThis.fetch` is replaced per test so the
 * full refresh path (conditional GET, error recording, de-duplication) runs
 * deterministically.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { FeedStore, defaultStorePath } from "../lib/store.js";
import { RefreshCoordinator, mapWithConcurrency, refreshFeed, refreshFeeds } from "../lib/refresh.js";
import { FeedFetchError, normalizeFeedUrl } from "../lib/fetch.js";
import { API_PREFIX, createRoutes, isLocalUiRequest, readJsonBody, statusForError } from "../lib/api.js";

/** Create a scratch directory that is removed when the process exits. */
const scratchDirs = [];
const stores = [];
async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "rss-reader-user-test-"));
  scratchDirs.push(dir);
  return dir;
}
after(async () => {
  await Promise.all(stores.map(store => store.dispose()));
  for (const dir of scratchDirs) await rm(dir, { recursive: true, force: true, maxRetries: 4 });
});

/** Build a store backed by a temporary file. */
async function makeStore(options = {}) {
  const dir = await scratch();
  const store = new FeedStore({ file: join(dir, "feeds.json"), ...options });
  stores.push(store);
  await store.load();
  return store;
}

const SAMPLE = `<rss version="2.0"><channel><title>Sample</title><link>https://s.test/</link>
  <item><title>One</title><link>https://s.test/1</link><pubDate>Wed, 01 May 2024 10:00:00 GMT</pubDate><description>first</description></item>
  <item><title>Two</title><link>https://s.test/2</link><pubDate>Thu, 02 May 2024 10:00:00 GMT</pubDate><description>second</description></item>
</channel></rss>`;

/** Install a fake fetch returning the given responses in order. */
function stubFetch(responses) {
  const original = globalThis.fetch;
  const calls = [];
  let index = 0;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers ?? {} });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (typeof next === "function") return next(String(url), init, calls.length);
    return next;
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    }
  };
}

/** Build a Response-like object with a real stream body. */
function response(body, { status = 200, headers = {}, url = "https://s.test/feed.xml" } = {}) {
  const bytes = new TextEncoder().encode(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 304 ? "Not Modified" : "OK",
    url,
    headers: new Headers({ "content-type": "application/rss+xml", ...headers }),
    body: new ReadableStream({
      start(controller) {
        if (bytes.length > 0) controller.enqueue(bytes);
        controller.close();
      }
    })
  };
}

// ── URL normalization ───────────────────────────────────────────────────────

test("normalizeFeedUrl assumes https for a bare host and rejects other schemes", () => {
  assert.equal(normalizeFeedUrl("example.com/feed"), "https://example.com/feed");
  assert.equal(normalizeFeedUrl("http://example.com/feed"), "http://example.com/feed");
  assert.equal(normalizeFeedUrl("  https://example.com/f#frag  "), "https://example.com/f");
  assert.throws(() => normalizeFeedUrl(""), /empty/);
  assert.throws(() => normalizeFeedUrl("ftp://example.com/f"), /unsupported URL scheme/);
  assert.throws(() => normalizeFeedUrl("https://"), /not a valid URL|no host|Invalid URL/);
});

// ── Store ───────────────────────────────────────────────────────────────────

test("store adds feeds, de-duplicates by URL, and persists to disk", async () => {
  const store = await makeStore();
  const first = store.add({ url: "https://a.test/feed", title: "A" });
  assert.equal(first.created, true);
  assert.equal(first.feed.title, "A");

  // The same URL must not create a second subscription.
  const again = store.add({ url: "https://a.test/feed", title: "A renamed" });
  assert.equal(again.created, false);
  assert.equal(store.list().length, 1);
  assert.equal(again.feed.title, "A");

  await store.flush();
  const reloaded = new FeedStore({ file: store.file });
  await reloaded.load();
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.list()[0].title, "A");
});

test("store rejects a missing URL and enforces the feed cap", async () => {
  const store = await makeStore({ maxFeeds: 1 });
  assert.throws(() => store.add({}), /URL is required/);
  store.add({ url: "https://a.test/feed" });
  assert.throws(() => store.add({ url: "https://b.test/feed" }), /subscription limit/);
});

test("store merges fetched items and preserves old on-disk metadata", async () => {
  const store = await makeStore();
  const { feed } = store.add({ url: "https://s.test/feed" });
  const first = store.applyFetch(feed.id, {
    feed: { title: "Sample", link: "https://s.test/", description: "d", image: "", format: "rss", items: [
      { id: "1", title: "One", link: "https://s.test/1", summary: "first", content: "", author: "", date: "2024-05-01T10:00:00.000Z", categories: [], enclosure: "" },
      { id: "2", title: "Two", link: "https://s.test/2", summary: "second", content: "", author: "", date: "2024-05-02T10:00:00.000Z", categories: [], enclosure: "" }
    ] },
    url: "https://s.test/feed",
    etag: 'W/"1"',
    lastModified: "Wed, 01 May 2024 10:00:00 GMT"
  });
  assert.equal(first.added, 2);
  assert.equal(feed.title, "Sample");
  assert.equal(feed.etag, 'W/"1"');

  // Mark one read; a later fetch must not resurrect it as unread.
  Object.assign(store.findItem(feed.id, "1").item, { read: true, starred: true });
  const second = store.applyFetch(feed.id, {
    feed: { title: "Sample", link: "https://s.test/", description: "d", image: "", format: "rss", items: [
      { id: "1", title: "One (edited)", link: "https://s.test/1", summary: "first", content: "", author: "", date: "2024-05-01T10:00:00.000Z", categories: [], enclosure: "" },
      { id: "3", title: "Three", link: "https://s.test/3", summary: "third", content: "", author: "", date: "2024-05-03T10:00:00.000Z", categories: [], enclosure: "" }
    ] },
    url: "https://s.test/feed",
    etag: "",
    lastModified: ""
  });
  assert.equal(second.added, 1, "only the genuinely new item counts");
  const item1 = feed.items.find((item) => item.id === "1");
  assert.equal(item1.read, true, "read flag survives a refresh");
  assert.equal(item1.starred, true);
  assert.equal(item1.title, "One (edited)", "presentation fields still refresh");
});

test("store keeps one row when a feed lists the same guid twice", async () => {
  const store = await makeStore();
  const { feed } = store.add({ url: "https://s.test/feed" });
  const STORY = "https://s.test/introducing-gpt-6-1-sol";
  const story = (date) => ({
    id: STORY,
    title: "Introducing GPT-6.1 Sol",
    link: STORY,
    summary: "Meet GPT-6.1 Sol",
    content: "",
    author: "",
    date,
    categories: [],
    enclosure: ""
  });
  const fetched = () => ({
    feed: { title: "S", link: "", description: "", image: "", format: "rss", items: [story("2026-09-29T17:00:00.000Z"), story("2026-09-29T10:00:00.000Z")] },
    url: "",
    etag: "",
    lastModified: ""
  });

  const first = store.applyFetch(feed.id, fetched());
  assert.equal(first.added, 1, "one story, however many times the feed lists it");
  assert.equal(feed.items.length, 1, "the second copy must not be stored");
  assert.equal(feed.items[0].date, "2026-09-29T17:00:00.000Z", "the newest copy is the one kept");
  const second = store.applyFetch(feed.id, fetched());
  assert.equal(second.added, 0, "a repeated guid is never a new item");
  assert.equal(feed.items.length, 1);
});

test("store repairs a duplicated item it reads off disk", async () => {
  const dir = await scratch();
  const file = join(dir, "feeds.json");
  const stored = (date, read) => ({
    id: "https://s.test/introducing-gpt-6-1-sol",
    title: "Introducing GPT-6.1 Sol",
    link: "https://s.test/introducing-gpt-6-1-sol",
    summary: "Meet GPT-6.1 Sol",
    summaryMarkdown: "",
    content: "",
    markdown: "",
    author: "",
    date,
    categories: [],
    enclosure: "",
    read,
    starred: false,
    translation: null
  });
  await writeFile(file, JSON.stringify({
    version: 1,
    feeds: [{
      id: "f1",
      url: "https://s.test/feed",
      title: "S",
      items: [stored("2026-09-29T17:00:00.000Z", true), stored("2026-09-29T10:00:00.000Z", false)]
    }]
  }), "utf8");

  const store = new FeedStore({ file });
  await store.load();
  const items = store.list()[0].items;
  assert.equal(items.length, 1, "a pair written before the fix is collapsed on load");
  // The reader did read this story: the copy carrying that flag is what remains.
  assert.equal(items[0].read, true);
});

test("store trims each feed to its retention cap, keeping the newest", async () => {
  const store = await makeStore({ maxItemsPerFeed: 3 });
  const { feed } = store.add({ url: "https://s.test/feed" });
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: `i${i}`, title: `T${i}`, link: `https://s.test/${i}`, summary: "", content: "",
    author: "", date: `2024-05-0${(i % 9) + 1}T00:00:00.000Z`, categories: [], enclosure: ""
  }));
  store.applyFetch(feed.id, { feed: { items, title: "S", link: "", description: "", image: "", format: "rss" }, url: "", etag: "", lastModified: "" });
  assert.equal(feed.items.length, 3);
  assert.deepEqual(feed.items.map((item) => item.id), ["i8", "i7", "i6"]);
});

test("the newest 100 are retained per source, even for unordered and partly undated inputs", async () => {
  const store = await makeStore();
  const urls = ["https://s.test/feed", "https://www.shuge.org/collection/calligraphy/feed/",
    "https://www.78621.org/artspanorama/calligraphyappreciation/feed/", "dsh://rss/english-exams"];
  const items = Array.from({length:135}, (_,i) => ({
    id:"i"+i, link:"https://s.test/"+i, title:"Article "+i,
    date: i ? new Date(Date.UTC(2025,0,i)).toISOString() : ""
  }));
  const ids = items.slice(-100).reverse().map(i=>i.id);
  for (const url of urls) {
    const { feed } = store.add({url});
    store.applyFetch(feed.id,{feed:{items}});
    assert.deepEqual(feed.items.map(i=>i.id),ids);
    store.applyFetch(feed.id,{notModified:true});
    assert.equal(store.findItem(feed.id,"i34"),undefined);
  }
  await store.flush();
  const saved = JSON.parse(await readFile(store.file,"utf8"));
  assert.ok(saved.feeds.every(f=>f.items.length===100));
  const loaded = await makeStore({file:store.file});
  assert.deepEqual(loaded.snapshot().limits,{general:100,exams:100});
  for (const feed of loaded.list()) assert.deepEqual(feed.items.map(i=>i.id),ids);
});

test("store records a fetch error without discarding cached items", async () => {
  const store = await makeStore();
  const { feed } = store.add({ url: "https://s.test/feed" });
  store.applyFetch(feed.id, { feed: { items: [{ id: "1", title: "One", link: "", summary: "", content: "", author: "", date: "", categories: [], enclosure: "" }], title: "S", link: "", description: "", image: "", format: "rss" }, url: "", etag: "", lastModified: "" });
  store.applyError(feed.id, "boom");
  assert.equal(feed.lastError, "boom");
  assert.equal(feed.items.length, 1, "cached items survive a failed refresh");

  // A later success clears the error.
  store.applyFetch(feed.id, { notModified: true });
  assert.equal(feed.lastError, "");
});

test("store recovers from a corrupt state file instead of crashing", async () => {
  const dir = await scratch();
  const file = join(dir, "feeds.json");
  await writeFile(file, "{ this is not json", "utf8");
  const store = new FeedStore({ file });
  await store.load();
  assert.equal(store.list().length, 0);
  // The unreadable file is preserved for inspection, not silently destroyed.
  const entries = await readdir(dir);
  assert.ok(entries.some((name) => name.includes("corrupt")), `expected a corrupt backup, got ${entries.join(",")}`);
});

test("store ignores unusable records in an otherwise valid file", async () => {
  const dir = await scratch();
  const file = join(dir, "feeds.json");
  await writeFile(file, JSON.stringify({
    version: 1,
    feeds: [
      null,
      "nonsense",
      { url: "" },
      { id: "keep", url: "https://keep.test/feed", title: "Keep", items: [{ id: "x", title: "t" }, null, 5] }
    ]
  }), "utf8");
  const store = new FeedStore({ file });
  await store.load();
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].id, "keep");
  assert.equal(store.list()[0].items.length, 1);
});

test("store writes atomically, leaving no temp file behind", async () => {
  const store = await makeStore();
  store.add({ url: "https://a.test/feed" });
  await store.flush();
  const entries = await readdir(join(store.file, ".."));
  assert.ok(!entries.some((name) => name.includes(".tmp-")), `temp file left behind: ${entries.join(",")}`);
  const written = JSON.parse(await readFile(store.file, "utf8"));
  assert.equal(written.feeds.length, 1);
});

test("defaultStorePath honours DSH_HOME and defaults to ~/.dsh", () => {
  // Generic roots, not a real machine's: the point is only that an absolute
  // `DSH_HOME` wins, and that a blank one falls back to the home directory.
  const fallback = join("<home>", ".dsh", "rss-reader-user", "feeds.json");
  assert.equal(defaultStorePath({ DSH_HOME: "   " }, "<home>"), fallback);
  assert.equal(
    defaultStorePath({ DSH_HOME: "/dsh-home" }, "<home>"),
    join("/dsh-home", "rss-reader-user", "feeds.json")
  );
});

// ── Concurrency helper ──────────────────────────────────────────────────────

test("mapWithConcurrency preserves input order and respects the limit", async () => {
  let active = 0;
  let peak = 0;
  const result = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return value * 2;
  });
  assert.deepEqual(result, [2, 4, 6, 8, 10, 12]);
  assert.ok(peak <= 2, `expected at most 2 concurrent workers, saw ${peak}`);
});

test("mapWithConcurrency handles an empty list and a limit above the item count", async () => {
  assert.deepEqual(await mapWithConcurrency([], 4, async () => 1), []);
  assert.deepEqual(await mapWithConcurrency([1, 2], 99, async (v) => v), [1, 2]);
});

// ── Refresh ─────────────────────────────────────────────────────────────────

test("refreshFeed stores items and replays the ETag on the next call", async () => {
  const store = await makeStore();
  const { feed } = store.add({ url: "https://s.test/feed" });
  const stub = stubFetch([response(SAMPLE, { headers: { etag: 'W/"abc"' } })]);
  try {
    const outcome = await refreshFeed(store, feed.id);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.added, 2);
    assert.equal(feed.etag, 'W/"abc"');

    // Second pass: the validator must be sent and a 304 must add nothing.
    stub.calls.length = 0;
    globalThis.fetch = async (url, init) => {
      stub.calls.push({ url: String(url), headers: init?.headers ?? {} });
      return response("", { status: 304 });
    };
    const second = await refreshFeed(store, feed.id);
    assert.equal(second.notModified, true);
    assert.equal(second.added, 0);
    assert.equal(stub.calls[0].headers["if-none-match"], 'W/"abc"');
  } finally {
    stub.restore();
  }
});

test("refreshFeed records an HTTP failure on the feed and reports it", async () => {
  const store = await makeStore();
  const { feed } = store.add({ url: "https://s.test/feed" });
  const stub = stubFetch([response("nope", { status: 500 })]);
  try {
    const outcome = await refreshFeed(store, feed.id);
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /HTTP 500/);
    assert.match(feed.lastError, /HTTP 500/);
  } finally {
    stub.restore();
  }
});

test("refreshFeed reports a friendly error for an HTML page with no feed", async () => {
  const store = await makeStore();
  const { feed } = store.add({ url: "https://site.test/page" });
  const stub = stubFetch([response("<html><body>no feed here</body></html>", { headers: { "content-type": "text/html" } })]);
  try {
    const outcome = await refreshFeed(store, feed.id, { discover: true });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /no RSS\/Atom feed advertised/);
  } finally {
    stub.restore();
  }
});

test("Information homepages can be subscribed from settings and retain cached posts on repeat or failed refresh", async () => {
  const { store, routes } = await makeRoutes();
  const url = "https://information.example/";
  const id = "20261211-eb31541611";
  const row = '<article data-article-id="' + id + '"><time>2026-12-11 01:16</time><span>Test</span>' +
    '<h3><a href="/articles/' + id + '">A &amp; B</a></h3></article>';
  const list = rows => '<html><head><title>Information</title></head><body><main><section id="article-feed">' +
    rows + '</section></main></body></html>';
  const html = body => response(body, {url, headers:{"content-type":"text/html"}});
  const stub = stubFetch([html(list(row+row)),html(list(row)),html(list(row.replace('/articles/', 'https://other.test/articles/'))),html(list(""))]);
  try {
    const res = await invoke(routes, API_PREFIX+"/feeds", {method:"POST",body:{url,note:"图文投稿"}});
    assert.equal(res.status,201);
    const feed = store.get(res.body.feedId);
    assert.equal(feed.format,"information");
    assert.equal(feed.items.length,1);
    const item = feed.items[0];
    assert.deepEqual([item.title,item.author,item.date,item.link],["A & B","Test","2026-12-10T17:16:00.000Z",url+"articles/"+id]);
    Object.assign(item,{publisherBody:true,content:"",markdown:"![Cover](/a.jpg)",translation:{title:"译文"}});
    const repeat = await refreshFeed(store,feed.id);
    assert.ok(repeat.ok && repeat.added === 0);
    assert.ok(feed.items[0].publisherBody);
    assert.equal(feed.items[0].translation.title,"译文");
    for(let i=0;i<2;i++) {
      assert.equal((await refreshFeed(store,feed.id)).ok,false);
      assert.equal(feed.items[0].markdown,item.markdown);
    }
    assert.ok(stub.calls.every(call=>call.url===url));
    await store.flush();
    const saved=await makeStore({file:store.file});
    assert.equal(saved.get(feed.id).note,"图文投稿");
    assert.equal(saved.get(feed.id).format,"information");
    assert.equal(saved.get(feed.id).items[0].markdown,item.markdown);
  } finally {
    stub.restore();
  }
});

test("refreshFeed follows an advertised feed when given a site URL", async () => {
  const store = await makeStore();
  const { feed } = store.add({ url: "https://site.test/" });
  const html = '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>';
  const stub = stubFetch([
    response(html, { headers: { "content-type": "text/html" }, url: "https://site.test/" }),
    response(SAMPLE)
  ]);
  try {
    const outcome = await refreshFeed(store, feed.id);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.added, 2);
    assert.equal(feed.items.length, 2);
  } finally {
    stub.restore();
  }
});

test("refreshFeed refuses to buffer a response past the size cap", async () => {
  const store = await makeStore();
  const { feed } = store.add({ url: "https://big.test/feed" });
  const big = "x".repeat(50_000);
  const stub = stubFetch([response(big)]);
  try {
    const outcome = await refreshFeed(store, feed.id, { maxBytes: 1024 });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /too large/);
  } finally {
    stub.restore();
  }
});

test("refreshFeed reports a timeout when the request never settles", async () => {
  const store = await makeStore();
  const { feed } = store.add({ url: "https://slow.test/feed" });
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    const error = new Error("timed out");
    error.name = "TimeoutError";
    throw error;
  };
  try {
    const outcome = await refreshFeed(store, feed.id, { timeoutMs: 1000 });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "timeout");
  } finally {
    globalThis.fetch = original;
  }
});

test("refreshFeed isolates one dead feed from the rest of a batch", async () => {
  const store = await makeStore();
  const a = store.add({ url: "https://good.test/feed" }).feed;
  const b = store.add({ url: "https://bad.test/feed" }).feed;
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("bad.test")) return response("no", { status: 404 });
    return response(SAMPLE);
  };
  try {
    const summary = await refreshFeeds(store, { concurrency: 2 });
    assert.equal(summary.refreshed, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.added, 2);
    assert.equal(a.lastError, "");
    assert.match(b.lastError, /HTTP 404/);
  } finally {
    globalThis.fetch = original;
  }
});

test("RefreshCoordinator reuses an in-flight pass instead of stacking requests", async () => {
  const store = await makeStore();
  store.add({ url: "https://s.test/feed" });
  let hits = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    hits += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return response(SAMPLE);
  };
  try {
    const coordinator = new RefreshCoordinator();
    const [first, second] = await Promise.all([coordinator.run(store), coordinator.run(store)]);
    assert.equal(hits, 1, "the second call joined the first pass");
    assert.equal(first, second, "both callers observe the same summary");
    assert.equal(coordinator.busy, false, "the guard clears once settled");
    // A later pass runs again.
    await coordinator.run(store);
    assert.equal(hits, 2);
  } finally {
    globalThis.fetch = original;
  }
});

// ── API ─────────────────────────────────────────────────────────────────────

/**
 * Invoke a route with a minimal request/response double.
 *
 * Route matching ignores the query string, mirroring the real webserver, which
 * matches on `pathname` and hands the handler the full `req.url`.
 */
async function invoke(routes, path, { method = "GET", body, headers = {}, url } = {}) {
  const pathname = path.split("?")[0];
  const route = routes.find((candidate) => candidate.path === pathname);
  assert.ok(route !== undefined, `no route for ${pathname}`);
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")];
  const req = {
    method,
    url: url ?? path,
    headers: {
      host: "127.0.0.1:3080",
      origin: "http://127.0.0.1:3080",
      "sec-fetch-site": "same-origin",
      ...headers
    },
    socket: { remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    }
  };
  let status = 0;
  let payload = "";
  const res = {
    writeHead(code) {
      status = code;
      return res;
    },
    end(text) {
      payload = text ?? "";
    }
  };
  await route.handler(req, res);
  return { status, body: payload.length > 0 ? JSON.parse(payload) : undefined };
}

/** Build a route table over a fresh store. */
async function makeRoutes() {
  const store = await makeStore();
  return { store, routes: createRoutes({ store, coordinator: new RefreshCoordinator() }) };
}

test("all API routes live under the plugin prefix", async () => {
  const { routes } = await makeRoutes();
  for (const route of routes) {
    assert.ok(route.path.startsWith(API_PREFIX), `${route.path} escapes the prefix`);
    assert.equal(route.kind, "exact");
    assert.equal(typeof route.handler, "function");
  }
});

test("API feed list returns the snapshot and a refresh flag", async () => {
  const { routes } = await makeRoutes();
  const res = await invoke(routes, `${API_PREFIX}/feeds`);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.state.feeds, []);
  assert.equal(res.body.refreshing, false);
});

test("API adds a feed, lists it, then deletes it", async () => {
  const { store, routes } = await makeRoutes();
  const stub = stubFetch([response(SAMPLE)]);
  try {
    const added = await invoke(routes, `${API_PREFIX}/feeds`, {
      method: "POST",
      body: { url: "https://s.test/feed" }
    });
    assert.equal(added.status, 201);
    assert.equal(added.body.created, true);
    assert.equal(added.body.outcome.ok, true);
    assert.equal(added.body.state.feeds.length, 1);
    const id = added.body.feedId;

    const listed = await invoke(routes, `${API_PREFIX}/feeds`);
    assert.equal(listed.body.state.feeds[0].items.length, 2);

    const removed = await invoke(routes, `${API_PREFIX}/feeds`, {
      method: "DELETE",
      url: `${API_PREFIX}/feeds?id=${id}`
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.state.feeds.length, 0);
    assert.equal(store.list().length, 0);
  } finally {
    stub.restore();
  }
});

test("API rejects an invalid feed URL with a 4xx and a readable message", async () => {
  const { routes } = await makeRoutes();
  const res = await invoke(routes, `${API_PREFIX}/feeds`, { method: "POST", body: { url: "ftp://x.test/f" } });
  // A caller's own bad input is a 400, not a 500 — the UI must be able to tell
  // "you typed this wrong" apart from "the plugin broke".
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);
  assert.match(res.body.error, /unsupported URL scheme/);

  const empty = await invoke(routes, `${API_PREFIX}/feeds`, { method: "POST", body: { url: "   " } });
  assert.equal(empty.status, 400);
  assert.match(empty.body.error, /empty/);
});

test("API returns 404 for an unknown feed on DELETE", async () => {
  const { routes } = await makeRoutes();
  const deleted = await invoke(routes, `${API_PREFIX}/feeds`, { method: "DELETE", url: `${API_PREFIX}/feeds?id=nope` });
  assert.equal(deleted.status, 404);
});

test("API reports an unreachable feed as a 502 without failing the request", async () => {
  const { routes } = await makeRoutes();
  const stub = stubFetch([response("nope", { status: 500 })]);
  try {
    const res = await invoke(routes, `${API_PREFIX}/feeds`, {
      method: "POST",
      body: { url: "https://down.test/feed" }
    });
    // The subscription itself succeeded; only its first fetch failed, and that
    // is reported inside the envelope rather than as a transport error.
    assert.equal(res.status, 201);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.outcome.ok, false);
    assert.match(res.body.outcome.error, /HTTP 500/);
    assert.equal(res.body.state.feeds.length, 1);
    assert.match(res.body.state.feeds[0].lastError, /HTTP 500/);
  } finally {
    stub.restore();
  }
});

test("API rejects a wrong method with 405", async () => {
  const { routes } = await makeRoutes();
  const res = await invoke(routes, `${API_PREFIX}/feeds`, { method: "PATCH" });
  assert.equal(res.status, 405);
  assert.match(res.body.error, /method not allowed/);
});

test("invalid subscriptions are removed without contacting external discovery services", async () => {
  // The user pasted a page that is not a feed: leaving a dead subscription
  // behind and showing only an error would be the worst outcome.
  const stub = stubFetch([response("<html><body>no feed here</body></html>")]);
  try {
    const store = await makeStore();
    const routes = createRoutes({ store, coordinator: new RefreshCoordinator() });

    const res = await invoke(routes, `${API_PREFIX}/feeds`, {
      method: "POST",
      body: { url: "https://site.test/not-a-feed" }
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.created, false, "the stub subscription is not left behind");
    assert.equal(res.body.removed, true);
    assert.equal(store.list().length, 0, "and it is gone from the sidebar");
    assert.equal(res.body.suggestions, undefined);
    assert.deepEqual(stub.calls.map(call => call.url), ["https://site.test/not-a-feed"]);
    assert.equal(res.body.outcome.ok, false);
    assert.match(res.body.outcome.error, /could not parse a feed|no RSS\/Atom feed advertised/);
  } finally {
    stub.restore();
  }
});

test("adding a real feed keeps it and offers no suggestions", async () => {
  const stub = stubFetch([response(BODY_FEED)]);
  try {
    const store = await makeStore();
    const routes = createRoutes({ store, coordinator: new RefreshCoordinator() });
    const res = await invoke(routes, `${API_PREFIX}/feeds`, {
      method: "POST",
      body: { url: "https://s.test/feed" }
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.suggestions, undefined);
    assert.equal(store.list().length, 1, "a working feed is kept");
  } finally {
    stub.restore();
  }
});

test("API rejects a malformed JSON body with 400", async () => {
  const { routes } = await makeRoutes();
  const route = routes.find((candidate) => candidate.path === `${API_PREFIX}/feeds`);
  const req = {
    method: "POST",
    url: `${API_PREFIX}/feeds`,
    headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080", "sec-fetch-site": "same-origin" },
    socket: { remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from("{ not json");
    }
  };
  let status = 0;
  let payload = "";
  await route.handler(req, {
    writeHead(code) { status = code; return this; },
    end(text) { payload = text ?? ""; }
  });
  assert.equal(status, 400);
  assert.match(JSON.parse(payload).error, /valid JSON/);
});

test("isLocalUiRequest accepts the local UI and refuses other callers", () => {
  const base = { headers: { host: "127.0.0.1:3080", "sec-fetch-site": "same-origin" }, socket: { remoteAddress: "127.0.0.1" } };
  assert.equal(isLocalUiRequest(base), true);
  assert.equal(isLocalUiRequest({ ...base, socket: { remoteAddress: "10.0.0.5" } }), false, "non-loopback socket");
  assert.equal(isLocalUiRequest({ ...base, headers: { ...base.headers, host: "evil.test" } }), false, "rebinding host");
  assert.equal(isLocalUiRequest({ ...base, headers: { ...base.headers, "sec-fetch-site": "cross-site" } }), false);
  assert.equal(isLocalUiRequest({ ...base, headers: { ...base.headers, origin: "https://evil.test" } }), false);
  // A bare curl sends no browser marker at all.
  assert.equal(isLocalUiRequest({ ...base, headers: { host: "127.0.0.1:3080" } }), false);
  // Referer is forgeable and some clients set it automatically, so on its own
  // it must NOT be accepted as evidence of a browser.
  assert.equal(
    isLocalUiRequest({ ...base, headers: { host: "127.0.0.1:3080", referer: "http://127.0.0.1:3080/" } }),
    false,
    "a bare Referer must not pass the fence"
  );
  // A same-origin Origin is accepted even without Fetch metadata.
  assert.equal(
    isLocalUiRequest({ ...base, headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" } }),
    true
  );
});

test("statusForError distinguishes bad input, upstream failure, and bugs", () => {
  // Caller's own malformed input -> 400.
  for (const code of ["empty-url", "invalid-url", "unsupported-scheme"]) {
    assert.equal(statusForError(new FeedFetchError("bad", { code })), 400, `${code} should be a 400`);
  }
  // Upstream problems -> 502, so the UI can say "the feed is down".
  for (const code of ["timeout", "network", "http-status", "parse-failed", "too-large", "not-a-feed"]) {
    assert.equal(statusForError(new FeedFetchError("bad", { code })), 502, `${code} should be a 502`);
  }
  // An explicit statusCode on the error wins.
  const explicit = new Error("nope");
  explicit.statusCode = 413;
  assert.equal(statusForError(explicit), 413);
  // Anything unclassified is a genuine 500.
  assert.equal(statusForError(new Error("boom")), 500);
  assert.equal(statusForError("a string"), 500);
});

test("API refuses a cross-origin caller with 403", async () => {
  const { routes } = await makeRoutes();
  const res = await invoke(routes, `${API_PREFIX}/feeds`, { headers: { origin: "https://evil.test" } });
  assert.equal(res.status, 403);
});

test("readJsonBody rejects an oversized body", async () => {
  const big = Buffer.alloc(1024 * 1024 + 10, 0x41);
  const req = {
    async *[Symbol.asyncIterator]() {
      yield big;
    }
  };
  await assert.rejects(() => readJsonBody(req), /too large/);
});

test("readJsonBody rejects a non-object JSON body", async () => {
  const req = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from("[1,2,3]");
    }
  };
  await assert.rejects(() => readJsonBody(req), /must be a JSON object/);
});

// ── Agent digest rendering ──────────────────────────────────────────────────

test("adding a feed with refresh persists the fetched items to disk", async () => {
  // Regression: the POST /feeds handler refreshed but never flushed, so the
  // items it reported in the response were lost on the next restart.
  const { store, routes } = await makeRoutes();
  const stub = stubFetch([response(SAMPLE)]);
  try {
    const added = await invoke(routes, `${API_PREFIX}/feeds`, {
      method: "POST",
      body: { url: "https://s.test/feed" }
    });
    assert.equal(added.body.outcome.added, 2);

    const reloaded = new FeedStore({ file: store.file });
    await reloaded.load();
    assert.equal(reloaded.list().length, 1, "the subscription must survive a reload");
    assert.equal(reloaded.list()[0].items.length, 2, "the fetched items must survive a reload");
    assert.equal(reloaded.list()[0].items[0].title, "Two", "newest first");
  } finally {
    stub.restore();
  }
});

test("a failed refresh is persisted so the error survives a restart", async () => {
  const { store, routes } = await makeRoutes();
  const stub = stubFetch([response("nope", { status: 500 })]);
  try {
    await invoke(routes, `${API_PREFIX}/feeds`, {
      method: "POST",
      body: { url: "https://bad.test/feed" }
    });
    const reloaded = new FeedStore({ file: store.file });
    await reloaded.load();
    assert.match(reloaded.list()[0].lastError, /HTTP 500/);
  } finally {
    stub.restore();
  }
});

// ── Startup race (regression) ───────────────────────────────────────────────

test("concurrent load() calls all observe the loaded data", async () => {
  // Regression: `load()` used to flip its flag before its first await, so a
  // second caller returned immediately and saw an empty store.
  const dir = await scratch();
  const file = join(dir, "feeds.json");
  const seeded = new FeedStore({ file });
  await seeded.load();
  seeded.add({ url: "https://a.test/feed", title: "A" });
  seeded.add({ url: "https://b.test/feed", title: "B" });
  await seeded.flush();

  const store = new FeedStore({ file });
  // Fire many loads at once, before any of them can finish.
  const results = await Promise.all(Array.from({ length: 8 }, () => store.load()));
  for (const result of results) {
    assert.equal(result.list().length, 2, "every concurrent caller must see both feeds");
  }
  assert.equal(store.list().length, 2);
});

test("flush() before load() does not overwrite existing data", async () => {
  // A write racing startup must not persist an empty list over a real one.
  const dir = await scratch();
  const file = join(dir, "feeds.json");
  const seeded = new FeedStore({ file });
  await seeded.load();
  seeded.add({ url: "https://keep.test/feed", title: "Keep" });
  await seeded.flush();

  const fresh = new FeedStore({ file });
  // Deliberately never call load(): flush() must do it.
  await fresh.flush();

  const reloaded = new FeedStore({ file });
  await reloaded.load();
  assert.equal(reloaded.list().length, 1, "the existing subscription must survive");
  assert.equal(reloaded.list()[0].title, "Keep");
});

test("the API answers with real data when the store was never loaded first", async () => {
  // The webserver starts accepting before startup loading finishes, so the API
  // must not depend on the caller having loaded the store.
  const dir = await scratch();
  const file = join(dir, "feeds.json");
  const seeded = new FeedStore({ file });
  await seeded.load();
  seeded.add({ url: "https://preseeded.test/feed", title: "Preseeded" });
  await seeded.flush();

  const store = new FeedStore({ file });
  const routes = createRoutes({ store, coordinator: new RefreshCoordinator() });
  const res = await invoke(routes, `${API_PREFIX}/feeds`);
  assert.equal(res.status, 200);
  assert.equal(res.body.state.feeds.length, 1, "an early request must see the stored feeds");
  assert.equal(res.body.state.feeds[0].title, "Preseeded");
});

// ── Translations ────────────────────────────────────────────────────────────

/**
 * A feed whose item carries a full Markdown body, an image, and a summary.
 *
 * `content:encoded` is the body; `<description>` is the summary. Feeds differ
 * in which one holds the article, so both paths are covered below.
 */
const BODY_FEED = `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel><title>Sample</title><link>https://s.test/</link>
  <item><title>One</title><link>https://s.test/1</link>
    <description>Short summary</description>
    <content:encoded><![CDATA[<p>Body <strong>bold</strong></p><img src="https://s.test/a.png" alt="pic">]]></content:encoded>
  </item>
</channel></rss>`;

/** An HTML page declaring one feed of its own. */
const PAGE_WITH_FEED = '<html><head><link rel="alternate" type="application/rss+xml" title="Own Feed" href="https://x.test/own.xml"></head><body>page</body></html>';

/** A feed whose item publishes the whole article in <description> instead. */
const DESCRIPTION_ONLY_FEED = `<rss version="2.0"><channel><title>Only</title><link>https://o.test/</link>
  <item><title>Solo</title><link>https://o.test/1</link>
    <description><![CDATA[<p>Whole article in the <em>description</em></p>]]></description>
  </item>
</channel></rss>`;

/** Seed one feed with one item; returns the resulting ids. */
async function seedOneItem(store) {
  const stub = stubFetch([response(BODY_FEED)]);
  try {
    const outcome = await refreshFeed(store, store.add({ url: "https://s.test/feed" }).feed.id);
    assert.equal(outcome.ok, true, outcome.error);
  } finally {
    stub.restore();
  }
  const feed = store.list()[0];
  return { feedId: feed.id, itemId: feed.items[0].id };
}

test("a fetched item carries both plain text and Markdown", async () => {
  const store = await makeStore();
  await seedOneItem(store);
  const item = store.list()[0].items[0];
  assert.match(item.content, /Body bold/, "plain text feeds the agent digest");
  assert.match(item.markdown, /\*\*bold\*\*/, "Markdown feeds the reading pane");
  assert.match(item.markdown, /!\[pic\]\(https:\/\/s\.test\/a\.png\)/, "images survive as Markdown");
  assert.equal(item.summary, "Short summary");
});

test("a feed that publishes its article in <description> still has a body", async () => {
  // This is very common, and the reading pane must not come up empty for it.
  const store = await makeStore();
  const stub = stubFetch([response(DESCRIPTION_ONLY_FEED)]);
  try {
    await refreshFeed(store, store.add({ url: "https://o.test/feed" }).feed.id);
  } finally {
    stub.restore();
  }
  const item = store.list()[0].items[0];
  assert.match(item.markdown, /Whole article in the \*description\*/);
  assert.match(item.summaryMarkdown, /\*description\*/, "the summary carries the article");

  // The detail projection must expose it, and the translator must receive it.
  const { feedId, itemId } = { feedId: store.list()[0].id, itemId: item.id };
  const translator = fakeTranslator();
  const routes = createRoutes({ store, coordinator: new RefreshCoordinator(), translator });
  const detail = await invoke(routes, `${API_PREFIX}/item?feedId=${feedId}&itemId=${encodeURIComponent(itemId)}`);
  assert.match(detail.body.item.summaryMarkdown, /description/);

  await invoke(routes, `${API_PREFIX}/translate`, { method: "POST", body: { feedId, itemId } });
  assert.match(translator.calls[0].markdown, /description/, "the model must receive the summary as the body");
});

test("a translation is stored, persisted, and preserved across a refresh", async () => {
  const store = await makeStore();
  const { feedId, itemId } = await seedOneItem(store);

  store.setItemTranslation(feedId, itemId, {
    title: "标题",
    markdown: "# 标题\n\n**正文**",
    target: "zh-CN",
    model: "p/m",
    at: "2024-05-01T00:00:00.000Z"
  });
  await store.flush();

  // Survives a reload from disk.
  const reloaded = new FeedStore({ file: store.file });
  await reloaded.load();
  assert.equal(reloaded.list()[0].items[0].translation.title, "标题");
  assert.equal(reloaded.list()[0].items[0].translation.target, "zh-CN");

  // Survives a routine refresh: a translation is expensive to produce, so
  // losing it on the next fetch would be a real regression.
  const stub = stubFetch([response(BODY_FEED)]);
  try {
    await refreshFeed(store, feedId);
  } finally {
    stub.restore();
  }
  assert.equal(store.list()[0].items[0].translation?.title, "标题", "the translation must survive a refresh");
});

test("a malformed translation is rejected rather than stored", async () => {
  const store = await makeStore();
  const { feedId, itemId } = await seedOneItem(store);

  store.setItemTranslation(feedId, itemId, { title: "t", markdown: "m", target: "zh-CN" });
  assert.notEqual(store.list()[0].items[0].translation, null);

  store.setItemTranslation(feedId, itemId, null);
  assert.equal(store.list()[0].items[0].translation, null, "clearing must work");

  store.setItemTranslation(feedId, itemId, { title: "", markdown: "   " });
  assert.equal(store.list()[0].items[0].translation, null, "an empty record is not a translation");
  store.setItemTranslation(feedId, itemId, "not an object");
  assert.equal(store.list()[0].items[0].translation, null);
});

test("the list snapshot omits bodies and translation data", async () => {
  const store = await makeStore();
  const { feedId, itemId } = await seedOneItem(store);
  store.setItemTranslation(feedId, itemId, { title: "t", markdown: "translated body", target: "zh-CN" });

  const list = store.snapshot();
  const item = list.feeds[0].items[0];
  // Bodies dominate the payload, so the list must not carry them.
  assert.equal(item.markdown, undefined, "the list must not ship bodies");
  assert.equal(item.content, undefined);
  assert.equal(item.translation, undefined);
});

test("findItem locates an item by id or by link", async () => {
  const store = await makeStore();
  const { feedId, itemId } = await seedOneItem(store);
  assert.ok(store.findItem(feedId, itemId) !== undefined);
  assert.ok(store.findItem(feedId, "https://s.test/1") !== undefined, "a link also identifies the item");
  assert.equal(store.findItem(feedId, "nope"), undefined);
  assert.equal(store.findItem("nope", itemId), undefined);
});

// ── Translation routes ──────────────────────────────────────────────────────

/** A translator double that records every call. */
function fakeTranslator(overrides = {}) {
  const calls = [];
  return {
    calls,
    describe: () => ({ available: true, provider: "p", model: "m", targets: { "zh-CN": "Chinese" } }),
    translate: async (input) => {
      calls.push(input);
      return {
        status: "ok",
        title: "标题",
        markdown: "# 标题",
        target: input.target ?? "zh-CN",
        model: "p/m",
        at: "2024-05-01T00:00:00.000Z"
      };
    },
    ...overrides
  };
}

/** Build routes over a seeded store, optionally with a translator. */
async function makeTranslateRoutes(translator) {
  const store = await makeStore();
  const { feedId, itemId } = await seedOneItem(store);
  return { store, feedId, itemId, routes: createRoutes({ store, coordinator: new RefreshCoordinator(), translator }) };
}

test("POST /translate stores the translation and returns it", async () => {
  const translator = fakeTranslator();
  const { store, feedId, itemId, routes } = await makeTranslateRoutes(translator);
  const res = await invoke(routes, `${API_PREFIX}/translate`, {
    method: "POST",
    body: { feedId, itemId, target: "zh-CN" }
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.cached, false);
  assert.equal(res.body.translation.title, "标题");
  // It must be persisted, not merely returned.
  assert.equal(store.list()[0].items[0].translation.title, "标题");
  // The model receives the item's Markdown, not its flattened text.
  assert.match(translator.calls[0].markdown, /bold/);
  assert.equal(translator.calls[0].title, "One");
});

test("POST /translate serves a cached translation without calling the model", async () => {
  const translator = fakeTranslator();
  const { routes, feedId, itemId } = await makeTranslateRoutes(translator);
  const first = await invoke(routes, `${API_PREFIX}/translate`, { method: "POST", body: { feedId, itemId, target: "zh-CN" } });
  assert.equal(first.body.cached, false);
  const second = await invoke(routes, `${API_PREFIX}/translate`, { method: "POST", body: { feedId, itemId, target: "zh-CN" } });
  assert.equal(second.status, 200);
  assert.equal(second.body.cached, true, "the second call must reuse the cache");
  assert.equal(translator.calls.length, 1, "the model must not be called twice");
});

test("POST /translate re-runs the model when the target language changes", async () => {
  const translator = fakeTranslator();
  const { routes, feedId, itemId } = await makeTranslateRoutes(translator);
  await invoke(routes, `${API_PREFIX}/translate`, { method: "POST", body: { feedId, itemId, target: "zh-CN" } });
  // A cached Chinese translation must not be served for a Japanese request.
  const japanese = await invoke(routes, `${API_PREFIX}/translate`, { method: "POST", body: { feedId, itemId, target: "ja" } });
  assert.equal(japanese.body.cached, false);
  assert.equal(translator.calls.length, 2);
  assert.equal(translator.calls[1].target, "ja");
});

test("POST /translate reports a model failure as a 502, not a bad request", async () => {
  const translator = fakeTranslator({
    translate: async () => ({ status: "failed", error: "the model returned no text" })
  });
  const { routes, feedId, itemId } = await makeTranslateRoutes(translator);
  const res = await invoke(routes, `${API_PREFIX}/translate`, { method: "POST", body: { feedId, itemId } });
  assert.equal(res.status, 502, "an upstream model failure is not the caller's fault");
  assert.match(res.body.error, /no text/);
});

test("POST /translate 404s for an unknown item and 503s without a translator", async () => {
  const { routes } = await makeTranslateRoutes(fakeTranslator());
  const missing = await invoke(routes, `${API_PREFIX}/translate`, {
    method: "POST",
    body: { feedId: "nope", itemId: "nope" }
  });
  assert.equal(missing.status, 404);

  const store = await makeStore();
  const bare = createRoutes({ store, coordinator: new RefreshCoordinator() });
  const unavailable = await invoke(bare, `${API_PREFIX}/translate`, { method: "POST", body: { feedId: "a", itemId: "b" } });
  assert.equal(unavailable.status, 503);
  assert.match(unavailable.body.error, /未启用/);
});

test("GET /item returns one item's body and its translation", async () => {
  const { routes, feedId, itemId } = await makeTranslateRoutes(fakeTranslator());
  await invoke(routes, `${API_PREFIX}/translate`, { method: "POST", body: { feedId, itemId, target: "zh-CN" } });

  const url = `${API_PREFIX}/item?feedId=${feedId}&itemId=${encodeURIComponent(itemId)}`;
  const res = await invoke(routes, url);
  assert.equal(res.status, 200);
  assert.match(res.body.item.markdown, /\*\*bold\*\*/, "the reading pane needs the Markdown body");
  assert.equal(res.body.item.translation.title, "标题");
});

test("GET /item 404s for an unknown item", async () => {
  const { routes } = await makeTranslateRoutes(fakeTranslator());
  const res = await invoke(routes, `${API_PREFIX}/item?feedId=nope&itemId=nope`);
  assert.equal(res.status, 404);
});

test("compact list omits Markdown and still opens the whole article", async () => {
  const {routes,feedId,itemId}=await makeTranslateRoutes(fakeTranslator());
  const snapshot=await invoke(routes,API_PREFIX+"/feeds");
  const row=snapshot.body.state.feeds[0].items[0];
  assert.equal(row.summaryMarkdown,undefined);
  assert.ok(row.summary.length<=180);
  const detail=await invoke(routes,API_PREFIX+"/item?feedId="+feedId+"&itemId="+encodeURIComponent(itemId));
  assert.match(detail.body.item.markdown,/bold/);
});

test("concurrent translate calls share one model request and obey configured target", async () => {
  const service=fakeTranslator({defaultTarget:"ja"});
  const {routes,feedId,itemId}=await makeTranslateRoutes(service);
  const run=()=>invoke(routes,API_PREFIX+"/translate",{method:"POST",body:{feedId,itemId}});
  const [a,b]=await Promise.all([run(),run()]);
  assert.equal(a.status,200);
  assert.equal(b.status,200);
  assert.equal(service.calls.length,1);
  assert.equal(service.calls[0].target,"ja");
  assert.equal((await invoke(routes,API_PREFIX+"/item?feedId="+feedId+"&itemId="+encodeURIComponent(itemId))).body.translationInfo.defaultTarget,"ja");
});

test("when the source changes in flight a stale translation cannot be cached", async () => {
  const service=fakeTranslator();
  const {store,routes,feedId,itemId}=await makeTranslateRoutes(service);
  service.translate=async()=> {
    store.findItem(feedId,itemId).item.markdown="Updated";
    return { status:"ok",markdown:"过期译文",target:"zh-CN" };
  };
  const res=await invoke(routes,API_PREFIX+"/translate",{method:"POST",body:{feedId,itemId}});
  assert.equal(res.status,409);
  assert.equal(store.findItem(feedId,itemId).item.translation,null);
});

test("a legacy file retains feed order and translation but publishes no old flags or preferences", async () => {
  const file=join(await scratch(),"feeds.json");
  const feeds=["a","b"].map(id=>({id,url:"https://"+id+".test/feed",group:"x",items:[
    {id:"1",title:"Sample",read:true,starred:true,markdown:"Text",
      translation:{target:"zh-CN",title:"示例",markdown:"正文"}}
  ]}));
  await writeFile(file,JSON.stringify({feeds,feedOrder:["b","a"],prefs:{showImages:false,translateProvider:"p",translateModel:"m"}}));
  const store=new FeedStore({file});
  const routes=createRoutes({store,coordinator:new RefreshCoordinator(),translator:fakeTranslator()});
  const state=(await invoke(routes,API_PREFIX+"/feeds")).body.state;
  assert.deepEqual(state.feeds.map(feed=>feed.id),["b","a"]);
  assert.deepEqual(store.prefs(),{translateProvider:"p",translateModel:"m"});
  assert.equal(state.feeds[0].group,undefined);
  assert.equal(state.feeds[0].items[0].starred,undefined);
  const {item,translationInfo}= (await invoke(routes,API_PREFIX+"/item?feedId=b&itemId=1")).body;
  assert.equal(item.translation.markdown,"正文");
  assert.equal(item.read,undefined);
  assert.equal(translationInfo.available,true);
  await store.flush();
  const reopened=new FeedStore({file});
  await reopened.load();
  assert.deepEqual(reopened.list().map(feed=>feed.id),["b","a"]);
  assert.equal(reopened.findItem("b","1").item.translation.markdown,"正文");
});

test("the feed list carries a short introduction and keeps the full source metadata on disk", async () => {
  const store = await makeStore();
  const description = "新闻与时事评论".repeat(40);
  store.add({ url: "https://example.org/news", description });
  const [source] = store.snapshot().feeds;
  assert.equal(source.description, description.slice(0, 100) + "…");
  assert.equal(store.get(source.id).description, description);
  store.applyFetch(source.id, {feed: { description: "更新后的源简介", items: [] }});
  assert.equal(store.snapshot().feeds[0].description, "更新后的源简介");
});

test("source settings omit articles, save notes separately and restore suggested text", async()=>{
  const {routes,store}=await makeRoutes();
  const stub=stubFetch([response(SAMPLE),response(SAMPLE),response(SAMPLE)]);
  try {
    const input={url:"https://s.test/feed",note:"  国际  新闻  "};
    const create=await invoke(routes,API_PREFIX+"/feeds",{method:"POST",body:input});
    const id=create.body.feedId;
    assert.equal(create.body.state.feeds[0].note,"国际 新闻");
    assert.equal(create.body.state.feeds[0].items.length,2);
    const list=await invoke(routes,API_PREFIX+"/feeds?view=sources");
    assert.equal(list.body.state.feeds[0].items,undefined);
    const edit=body=>invoke(routes,API_PREFIX+"/feeds?id="+id,{method:"PATCH",body});
    assert.equal((await edit({note:"自定义注释"})).status,200);
    await refreshFeed(store,id);
    assert.equal(store.get(id).note,"自定义注释");
    const duplicate=await invoke(routes,API_PREFIX+"/feeds",{method:"POST",body:input});
    assert.equal(duplicate.body.created,false);
    assert.equal(duplicate.body.state.feeds[0].note,"自定义注释");
    const restored=new FeedStore({file:store.file});
    await restored.load();
    assert.equal(restored.get(id).note,"自定义注释");
    for (const bad of [{note:"x",url:"https://evil.test"},{title:"x"},{note:null},{note:123},{note:"a".repeat(121)}])
      assert.equal((await edit(bad)).status,400);
    assert.equal((await invoke(routes,API_PREFIX+"/feeds?id=missing",{method:"PATCH",body:{note:"a"}})).status,404);
    assert.equal((await edit({note:""})).body.state.feeds[0].note,"");
    assert.equal(store.get(id).url,input.url);
  } finally {stub.restore()}
});

test("calligraphy is capped after merging history and keeps recent translations across restarts", async () => {
  const url = "https://www.shuge.org/collection/calligraphy/feed/";
  const dir = await scratch(), file = join(dir,"feeds.json");
  const items = Array.from({length:120},(_,i)=>({
    id:"post-"+i, link:"https://www.shuge.org/view/"+i+"/", title:"Work "+i,
    date:new Date(2022,0,i+1).toISOString(), publisherBody:true,
    markdown:"![work](https://www.shuge.org/image.jpg)", content:"A painting"
  }));
  await writeFile(join(dir,"calligraphy-v1.json"), JSON.stringify([{url,items:[
    ...items, {...items[0],id:"changed"}, {...items[0],id:"wrong",link:"https://other.example/"}
  ]}]));
  const store=await makeStore({file});
  const feed=store.add({url}).feed;
  assert.equal(feed.items.length,100);
  assert.equal(feed.items.at(-1).id,"post-20");
  assert.equal(feed.items[0].id,"post-119");
  const next={id:"new",link:"https://www.shuge.org/view/new/",title:"New",date:"2026-10-12"};
  const apply=items=>store.applyFetch(feed.id,{url,feed:{items}});
  apply([next,{id:items[119].id,title:items[119].title,link:items[119].link,content:"RSS"}]);
  assert.equal(feed.items.length,100);
  assert.equal(feed.items.at(-1).id,"post-21");
  assert.equal(feed.items[1].markdown,items[119].markdown);
  feed.items[1].translation={title:"译文",markdown:"画作"};
  apply([{...next,id:"newer",link:next.link+"2/",date:"2026-10-13"}]);
  await store.setLimits({general:3,exams:100});
  const restored=await makeStore({file});
  const saved=restored.get(feed.id).items;
  assert.equal(saved.length,3);
  assert.equal(saved[1].id,"new");
  assert.equal(saved[2].translation.markdown,"画作");
  restored.remove(feed.id);
  assert.equal(restored.list().length,0);
  assert.equal(restored.add({url}).feed.items[0].translation,null);
});

test("exam retention is independent of the regular feed limit, and zero is unlimited",async()=>{
  const {store,routes}=await makeRoutes();
  const exam=store.add({url:"dsh://rss/english-exams"}).feed;
  const news=store.add({url:"https://demo.example/rss"}).feed;
  const items=Array.from({length:130},(_,i)=>({id:String(i),title:"Paper "+i,link:"https://demo.example/"+i}));
  for(const feed of [exam,news])store.applyFetch(feed.id,{feed:{title:"Test",items}});
  assert.equal(exam.items.length,100);
  assert.equal(news.items.length,100);
  const patch=body=>invoke(routes,API_PREFIX+"/feeds?view=limits",{method:"PATCH",body});
  for(const exams of [null,-1,1.5,"100",1e23]) assert.equal((await patch({general:0,exams})).status,400);
  assert.equal((await patch({general:1,exams:2,bad:true})).status,400);
  assert.equal(exam.items.length,100);
  assert.equal((await patch({general:0,exams:125})).status,200);
  store.applyFetch(exam.id,{feed:{title:"Test",items}});
  store.applyFetch(news.id,{feed:{title:"Test",items}});
  assert.equal(news.items.length,130);
  assert.equal(exam.items.length,125);
  await store.flush();
  const restored=await makeStore({file:store.file});
  assert.deepEqual(restored.snapshot().limits,{general:0,exams:125});
  assert.equal(restored.get(news.id).items.length,130);
  assert.equal(restored.get(exam.id).items.length,125);
});

test("local papers are restored without copying the archive into the subscription file", async()=>{
  const dir=await scratch(),papers=join(dir,"english-papers-v1"),file=join(dir,"feeds.json");
  await mkdir(papers);
  const scan={id:"cet4-2020-07-1",examKey:"cet4",examYear:2020,title:"Scan",date:"2020-07-01",pages:1,markdown:"Scan"};
  const text={id:"kao-2025-1",examKey:"one",examYear:2025,title:"Text",date:"2025-01-01",markdown:"Question"};
  await writeFile(join(papers,"index.json"),JSON.stringify([scan,text,{...scan,id:"../file"}]));
  await writeFile(join(papers,scan.id+"-1.jpg"),"page");
  const store=await makeStore({file});
  const exam=store.add({url:"dsh://rss/english-exams"}).feed;
  assert.equal(exam.title,"英语考试题");
  assert.equal(exam.items.length,2);
  assert.equal((await store.examPage(exam.id,scan.id,1)).toString(),"page");
  for(const n of [0,1.5,2]) assert.equal(await store.examPage(exam.id,scan.id,n),undefined);
  assert.equal(await store.examPage(exam.id,"../file",1),undefined);
  assert.equal(await store.examPage("missing",scan.id,1),undefined);
  await store.setLimits({general:100,exams:1});
  assert.equal(exam.items[0].id,text.id);
  assert.equal(exam.items.length,1);
  assert.equal(await store.examPage(exam.id,scan.id,1),undefined);
  assert.equal(store.itemsForRefresh(exam).length,2);
  assert.equal(JSON.parse(await readFile(file,"utf8")).feeds[0].items.length,0);
  exam.items[0].translation={title:"考研",markdown:"题目"};
  await store.setLimits({general:100,exams:0});
  const restored=await makeStore({file});
  assert.equal(restored.get(exam.id).items.length,2);
  assert.equal(restored.get(exam.id).items[0].translation.markdown,"题目");
  assert.equal(restored.snapshot().feeds[0].items[1].examYear,2020);
});
