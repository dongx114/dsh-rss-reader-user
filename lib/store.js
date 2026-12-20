/** RSS subscriptions and the local article cache. */
import { INFORMATION_URL } from "./defaults.js";
import { siteStatus } from "./information.js";
import { articleText, OUTPUT_MIN, OUTPUT_MAX } from "./translate.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { EXAM_TITLE, EXAM_URL } from "./exams.js";

const calligraphyFeeds = new Set([
  "https://www.shuge.org/collection/calligraphy/feed/",
  "https://www.78621.org/artspanorama/calligraphyappreciation/feed/"
]);

// Keep source order for ties and put undated articles after dated ones.
function newestFirst(a, b) {
  const left = Date.parse(a?.date), right = Date.parse(b?.date);
  if (Number.isNaN(left)) return Number.isNaN(right) ? 0 : 1;
  return Number.isNaN(right) ? -1 : right - left;
}

// Keep one copy per article even if a WordPress site changes a GUID or permalink.
function withHistory(items, history) {
  const ids = new Set(), links = new Set(), result = [];
  for (const item of [...items, ...history.values()]) {
    if ((item.id && ids.has(item.id)) || (item.link && links.has(item.link))) continue;
    ids.add(item.id);
    links.add(item.link);
    const saved = history.get(item.id);
    const same = saved && saved.link === item.link && !item.translation;
    const cover = same && !item.publisherBody && saved.summary === item.summary && !item.markdown?.includes("![");
    if (same && (saved.publisherBody || cover)) {
      result.push({ ...item, markdown: saved.markdown, content: saved.content, publisherBody: saved.publisherBody });
    } else result.push(item === saved ? { ...item } : item);
  }
  return result.sort(newestFirst);
}

function validLimits(v) {
  return v && Object.keys(v).length === 2 && ["general","exams"].every(k => Number.isSafeInteger(v[k]) && v[k]>=0);
}

/** Current on-disk schema version. */
export const STORE_VERSION = 1;

/** Default item retention per feed. */
export const DEFAULT_MAX_ITEMS = 100;

/** Default cap on subscriptions. */
export const DEFAULT_MAX_FEEDS = 200;

const MODEL_KEYS = ["translateProvider", "translateModel", "translateEffort"];

function validOutputLimit(value) {
  return Number.isSafeInteger(value) && value >= OUTPUT_MIN && value <= OUTPUT_MAX;
}

function normalizeNote(value) {
  if (typeof value !== "string" || value.length > 120) {
    throw Object.assign(new Error("订阅注释须为不超过 120 个字符的文本。"), { statusCode: 400 });
  }
  return value.replace(/\s+/g, " ").trim();
}

// Apply a model selection together, so a provider can never be saved halfway
// through a switch to another model.
function normalizeModelPrefs(input) {
  if (!input || Object.keys(input).some(key => key !== "translateMaxTokens" && !MODEL_KEYS.includes(key))) {
    throw new Error("只支持翻译模型设置。");
  }
  const values = {};
  for (const key of MODEL_KEYS) {
    const value = Object.hasOwn(input, key) ? input[key] : "";
    if (typeof value !== "string" || value.length > 300) throw new Error("模型设置无效。");
    if (value.trim()) values[key] = value.trim();
  }
  if (!!values.translateProvider !== !!values.translateModel) throw new Error("请选择模型服务和模型。");
  if (Object.hasOwn(input, "translateMaxTokens") && input.translateMaxTokens !== null) {
    if (!validOutputLimit(input.translateMaxTokens)) {
      throw new Error("模型输出上限须为 " + OUTPUT_MIN + " 到 " + OUTPUT_MAX + " 之间的整数。");
    }
    values.translateMaxTokens = input.translateMaxTokens;
  }
  return values;
}

/** Debounce window for coalescing disk writes. */
const FLUSH_DELAY_MS = 400;

/** Generate a short, collision-resistant id. */
function makeId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function dedupeItems(items) {
  const byKey = new Map();
  const out = [];
  for (const item of [...items].sort(newestFirst)) {
    // An item with neither id nor link carries no identity to match on, so it
    // cannot be a duplicate of anything.
    const key = item?.id || item?.link || "";
    if (key.length === 0) {
      out.push(item);
      continue;
    }
    const previous = byKey.get(key);
    if (previous === undefined) {
      byKey.set(key, item);
      out.push(item);
      continue;
    }
    if (previous.translation == null && item.translation != null) previous.translation = item.translation;
  }
  return out;
}

/**
 * Coerce a stored value into a well-formed feed record, dropping anything
 * unusable. Defensive because the file is user-editable and may predate a
 * schema change.
 *
 * @param {unknown} raw - candidate record.
 * @returns {object | null} the normalized record, or null when unusable.
 */
function normalizeFeed(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = /** @type {Record<string, unknown>} */ (raw);
  const url = typeof record.url === "string" ? record.url.trim() : "";
  if (url.length === 0) return null;
  const items = Array.isArray(record.items)
    ? record.items
        .filter((item) => item !== null && typeof item === "object" && !Array.isArray(item))
        .map((item) => {
          const entry = /** @type {Record<string, unknown>} */ (item);
          return {
            ...entry,
            id: typeof entry.id === "string" ? entry.id : "",
            title: typeof entry.title === "string" ? entry.title : "(untitled)",
            link: typeof entry.link === "string" ? entry.link : "",
            summary: typeof entry.summary === "string" ? entry.summary : "",
            summaryMarkdown: typeof entry.summaryMarkdown === "string" ? entry.summaryMarkdown : "",
            content: typeof entry.content === "string" ? entry.content : "",
            markdown: typeof entry.markdown === "string" ? entry.markdown : "",
            ...(entry.publisherBody === true ? { publisherBody: true } : {}),
            author: typeof entry.author === "string" ? entry.author : "",
            date: typeof entry.date === "string" ? entry.date : "",
            categories: Array.isArray(entry.categories)
              ? entry.categories.filter((c) => typeof c === "string").slice(0, 5)
              : [],
            enclosure: typeof entry.enclosure === "string" ? entry.enclosure : "",
            translation: normalizeTranslationRecord(entry.translation)
          };
        })
        .filter((item) => item.id.length > 0 || item.link.length > 0 || item.title.length > 0)
    : [];
  const unique = dedupeItems(items);

  return {
    ...record,
    id: typeof record.id === "string" && record.id.length > 0 ? record.id : makeId(),
    url,
    title: typeof record.title === "string" && record.title.length > 0 ? record.title : url,
    note: typeof record.note === "string" ? record.note.trim().slice(0, 120) : "",
    siteLink: typeof record.siteLink === "string" ? record.siteLink : "",
    description: typeof record.description === "string" ? record.description : "",
    image: typeof record.image === "string" ? record.image : "",
    format: typeof record.format === "string" ? record.format : "",
    addedAt: typeof record.addedAt === "string" ? record.addedAt : new Date().toISOString(),
    fetchedAt: typeof record.fetchedAt === "string" ? record.fetchedAt : "",
    lastError: typeof record.lastError === "string" ? record.lastError : "",
    etag: typeof record.etag === "string" ? record.etag : "",
    lastModified: typeof record.lastModified === "string" ? record.lastModified : "",
    items: unique
  };
}

/**
 * Validate a stored translation, dropping anything unusable.
 *
 * Translations are expensive to produce, so they are persisted; this keeps a
 * hand-edited or half-written file from poisoning the reader.
 *
 * @param {unknown} raw - candidate translation.
 * @returns {object | null} the normalized translation, or null.
 */
function normalizeTranslationRecord(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = /** @type {Record<string, unknown>} */ (raw);
  const markdown = typeof record.markdown === "string" ? record.markdown : "";
  const title = typeof record.title === "string" ? record.title : "";
  if (markdown.trim().length === 0 && title.trim().length === 0) return null;
  return {
    title,
    markdown,
    target: typeof record.target === "string" ? record.target : "",
    language: typeof record.language === "string" ? record.language : "",
    model: typeof record.model === "string" ? record.model : "",
    at: typeof record.at === "string" ? record.at : ""
  };
}

/**
 * A subscription store backed by a single JSON document.
 *
 * Writes are debounced; call {@link FeedStore#flush} (or `dispose`) when the
 * process is about to end.
 */
export class FeedStore {
  /**
   * @param {object} [options] - store options.
   * @param {string} options.file - absolute path of the JSON state file.
   * @param {number} [options.maxItemsPerFeed] - retention per feed.
   * @param {number} [options.maxFeeds] - subscription cap.
   * @param {object[]} [options.defaults] - initial subscriptions for a new store.
   */
  constructor(options = {}) {
    if (typeof options.file !== "string" || options.file.length === 0) {
      throw new Error("FeedStore requires a file path");
    }
    this.file = options.file;
    this.defaults = options.defaults ?? [];
    this.maxItemsPerFeed = Math.max(1, options.maxItemsPerFeed ?? DEFAULT_MAX_ITEMS);
    this.limits = { general: this.maxItemsPerFeed, exams: this.maxItemsPerFeed };
    this.papers = new Map();
    this.history = new Map();
    this.paperDir = join(dirname(this.file), "english-papers-v1");
    this.maxFeeds = Math.max(1, options.maxFeeds ?? DEFAULT_MAX_FEEDS);
    /** @type {Map<string, object>} */
    this.feeds = new Map();
    this.prefValues = {};
    this.loaded = false;
    /** In-flight load, shared by concurrent callers. */
    this.loadPromise = undefined;
    this.writeTimer = undefined;
    this.writeChain = Promise.resolve();
    this.lastWriteError = "";
  }

  /**
   * Load state from disk, tolerating a missing or corrupt file.
   *
   * Concurrent callers share one in-flight load: the flag alone is not enough,
   * because it would flip before the file was actually read and every later
   * caller would observe an empty store.
   *
   * @returns {Promise<FeedStore>} this store, once loaded.
   */
  async load() {
    if (this.loaded) return this;
    if (this.loadPromise !== undefined) return this.loadPromise;
    this.loadPromise = this.#load().finally(() => {
      this.loaded = true;
      this.loadPromise = undefined;
    });
    return this.loadPromise;
  }

  /** Perform the actual read; see {@link FeedStore#load}. */
  async #load() {
    try {
      const file = join(dirname(this.file), "calligraphy-v1.json");
      for (const raw of JSON.parse(await readFile(file, "utf8"))) {
        if (!calligraphyFeeds.has(raw?.url)) continue;
        const feed = normalizeFeed(raw);
        const prefix = new URL(feed.url).origin + "/";
        const items = feed.items.filter(i => i.id && i.link.startsWith(prefix));
        if (items.length) this.history.set(feed.url, new Map(items.map(i => [i.id, i])));
      }
    } catch (err) {
      if (err.code !== "ENOENT") this.lastWriteError = "本机书法历史文章读取失败，已保留缓存。";
    }
    try {
      const rows = JSON.parse(await readFile(join(this.paperDir,"index.json"), "utf8"));
      for (const item of rows) {
        const linked = typeof item?.id === "string" && item.id === item.link &&
          /^https:\/\/(?:ieltsliz\.com|www\.toeflresources\.com|www\.yingyuzhenti\.com)\//.test(item.link) && item.pages == null;
        if ((!linked && !/^(?:cet[46]|tem[48]|kao)(?:-\d+)+$/.test(item?.id)) ||
            !item.title || !item.examKey || typeof item.markdown !== "string" ||
            (item.pages != null && (!Number.isInteger(item.pages) || item.pages < 1 || item.pages > 200))) continue;
        this.papers.set(item.id, { ...item, translation:null });
      }
    } catch (err) {
      if (err.code !== "ENOENT") this.lastWriteError = "本机英语题库读取失败，请检查题库文件。";
    }
    let text;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        for (const source of this.defaults.slice(0, this.maxFeeds)) this.add(source);
      } else {
        this.lastWriteError = `could not read store: ${error instanceof Error ? error.message : String(error)}`;
      }
      return this;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Preserve the unreadable file rather than silently overwriting it.
      try {
        await rename(this.file, `${this.file}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      this.lastWriteError = "store file was not valid JSON; it has been moved aside";
      return this;
    }
    if (validLimits(parsed?.limits)) this.limits = parsed.limits;
    const list = Array.isArray(parsed?.feeds) ? parsed.feeds : [];
    for (const raw of list) {
      const record = normalizeFeed(raw);
      if (record !== null) {
        if (record.url === EXAM_URL) record.title = EXAM_TITLE;
        record.items = this.retain(record.url, record.items);
        this.feeds.set(record.id, record);
      }
    }
    // Honor existing files without exposing the old ordering controls.
    if (Array.isArray(parsed?.feedOrder)) {
      const order = new Set([...parsed.feedOrder, ...this.feeds.keys()]);
      const feeds = this.feeds;
      this.feeds = new Map([...order].filter(id => feeds.has(id)).map(id => [id, feeds.get(id)]));
    }
    const stored = parsed?.prefs;
    for (const key of MODEL_KEYS) {
      const value = stored?.[key];
      if (typeof value === "string" && value.length <= 300 && value.trim()) this.prefValues[key] = value.trim();
    }
    if (validOutputLimit(stored?.translateMaxTokens)) this.prefValues.translateMaxTokens = stored.translateMaxTokens;
    return this;
  }

  // Merge local records before applying the per-feed limit on every load and refresh.
  retain(url, items) {
    if (url !== EXAM_URL) {
      const sorted = calligraphyFeeds.has(url) ? withHistory(items, this.history.get(url) ?? new Map()) : items;
      return sorted.slice(0, this.limits.general || undefined);
    }
    const all = new Map(this.papers);
    for (const item of items) {
      const id = item.id || item.link;
      const original = this.papers.get(id);
      if (!original) all.set(id, item);
      else if (item.translation && articleText(item) === articleText(original)) {
        all.set(id, { ...original, translation: item.translation });
      }
    }
    return [...all.values()].sort((a,b) => newestFirst(a,b)
      || String(a.id).localeCompare(String(b.id)))
      .slice(0, this.limits.exams || undefined);
  }

  itemsForRefresh(feed) {
    if (feed.url !== EXAM_URL || !this.limits.exams) return feed.items;
    const known = new Map(this.papers);
    for (const i of feed.items) known.set(i.id || i.link, i);
    return [...known.values()];
  }

  async setLimits(input) {
    await this.load();
    if (!validLimits(input)) throw Object.assign(new Error("请填写非负整数，0 表示不限。"), {statusCode:400});
    const old = this.limits;
    const changes = [];
    this.limits = { ...input };
    for (const feed of this.feeds.values()) {
      const before = feed.items, next = this.retain(feed.url, before);
      changes.push({feed,before,next});
      feed.items = next;
    }
    await this.flush();
    if (this.lastWriteError) {
      if (this.limits.general === input.general && this.limits.exams === input.exams) {
        this.limits = old;
        for (const {feed,before,next} of changes) if (feed.items === next) feed.items = before;
      }
      throw Object.assign(new Error(this.lastWriteError), {statusCode:500});
    }
  }

  async examPage(feedId, itemId, page) {
    const paper = this.papers.get(itemId);
    if (!paper?.pages || !/^(?:cet[46]|tem[48]|kao)(?:-\d+)+$/.test(itemId) || this.get(feedId)?.url !== EXAM_URL || !this.findItem(feedId,itemId) ||
        !Number.isInteger(page) || page < 1 || page > (paper.pages || 0)) return;
    return readFile(join(this.paperDir, itemId + "-" + page + ".jpg")).catch(() => null);
  }

  /** The serializable state document. */
  toJSON() {
    return {
      version: STORE_VERSION,
      savedAt: new Date().toISOString(),
      prefs: { ...this.prefValues },
      limits: { ...this.limits },
      feeds: this.list().map(feed => feed.url === EXAM_URL ? { ...feed,
        items: feed.items.filter(i => !this.papers.has(i.id) || i.translation)
      } : feed)
    };
  }

  /** Schedule a debounced write; the promise resolves once it lands. */
  scheduleSave() {
    if (this.writeTimer !== undefined) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      void this.flush();
    }, FLUSH_DELAY_MS);
    // A pending timer must not hold the process open.
    this.writeTimer.unref?.();
    return this.writeChain;
  }

  /**
   * Write immediately, serializing behind any in-flight write.
   *
   * The pending load is awaited first: writing before the file has been read
   * would persist an empty subscription list over a real one.
   *
   * @returns {Promise<void>} resolves once this write (and any earlier one) lands.
   */
  flush() {
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer);
      this.writeTimer = undefined;
    }
    this.writeChain = this.writeChain
      .then(async () => {
        await this.load();
        const document = JSON.stringify(this.toJSON(), null, 2);
        await mkdir(dirname(this.file), { recursive: true });
        const temp = `${this.file}.tmp-${process.pid}`;
        await writeFile(temp, document, "utf8");
        await rename(temp, this.file);
        this.lastWriteError = "";
      })
      .catch((error) => {
        this.lastWriteError = `could not save store: ${error instanceof Error ? error.message : String(error)}`;
      });
    return this.writeChain;
  }

  /** Flush pending writes and release timers. */
  async dispose() {
    await this.flush();
  }

  list() {
    return [...this.feeds.values()];
  }

  /** Look up a feed by id. */
  get(id) {
    return typeof id === "string" ? this.feeds.get(id) : undefined;
  }

  /** Find a feed by its URL (normalized comparison). */
  findByUrl(url) {
    const wanted = typeof url === "string" ? url.trim() : "";
    if (wanted.length === 0) return undefined;
    for (const feed of this.feeds.values()) if (feed.url === wanted) return feed;
    return undefined;
  }

  /**
   * Add a subscription.
   * @param {object} input - feed fields (`url` required).
   * @returns {{feed: object, created: boolean}} the stored record.
   * @throws {Error} when the URL is missing or the cap is reached.
   */
  add(input) {
    const url = typeof input?.url === "string" ? input.url.trim() : "";
    if (url.length === 0) throw new Error("feed URL is required");
    const existing = this.findByUrl(url);
    if (existing) return { feed: existing, created: false };
    if (this.feeds.size >= this.maxFeeds) {
      throw new Error(`subscription limit reached (${this.maxFeeds} feeds)`);
    }
    const now = new Date().toISOString();
    const feed = {
      id: makeId(),
      url,
      title: url === INFORMATION_URL ? "Information" : url === EXAM_URL ? EXAM_TITLE : (typeof input.title === "string" && input.title.trim().length > 0 ? input.title.trim() : url),
      note: normalizeNote(input.note === undefined ? "" : input.note),
      siteLink: typeof input.siteLink === "string" ? input.siteLink : "",
      description: typeof input.description === "string" ? input.description : "",
      image: typeof input.image === "string" ? input.image : "",
      format: typeof input.format === "string" ? input.format : "",
      addedAt: now,
      fetchedAt: "",
      lastError: "",
      etag: "",
      lastModified: "",
      items: this.retain(url, [])
    };
    this.feeds.set(feed.id, feed);
    this.scheduleSave();
    return { feed, created: true };
  }

  /** Remove a feed by id; returns true when something was removed. */
  remove(id) {
    const existed = this.feeds.delete(id);
    if (existed) this.scheduleSave();
    return existed;
  }

  // Keep personal notes separate from the publisher's description on refresh.
  async setNote(id, value) {
    const feed = this.get(id);
    if (!feed) throw Object.assign(new Error("该订阅源已不存在。"), { statusCode: 404 });
    const before = feed.note;
    const note = normalizeNote(value);
    feed.note = note;
    await this.flush();
    if (this.lastWriteError) {
      if (feed.note === note) feed.note = before;
      throw new Error("注释保存失败，请检查本地存储后重试。");
    }
  }

  applyFetch(id, result) {
    const feed = this.feeds.get(id);
    if (feed === undefined) return undefined;

    if (result?.notModified === true) {
      feed.fetchedAt = new Date().toISOString();
      feed.lastError = "";
      if (typeof result.etag === "string" && result.etag.length > 0) feed.etag = result.etag;
      if (typeof result.lastModified === "string" && result.lastModified.length > 0) {
        feed.lastModified = result.lastModified;
      }
      this.scheduleSave();
      return { feed, added: 0, total: feed.items.length };
    }

    const incoming = dedupeItems(Array.isArray(result?.feed?.items) ? result.feed.items : []);
    const known = new Map();
    for (const item of feed.items) known.set(item.id || item.link, item);

    let added = 0;
    const merged = [];
    for (const item of incoming) {
      const key = item.id || item.link;
      const previous = known.get(key);
      if (previous === undefined) {
        added += 1;
        merged.push({ ...item, translation: null });
      } else {
        // Keep local metadata on existing entries. Only reuse an expanded
        // article for the same link and when it is still the longer version.
        const updated = { ...previous, ...item };
        const keepGallery = calligraphyFeeds.has(feed.url) && previous.markdown?.includes("![") && !item.content;
        // Information listing rows contain metadata only, even for image-only posts.
        const keepInformation = result.feed?.format === "information" && previous.title === item.title;
        if (previous.publisherBody && previous.link === item.link &&
            (keepInformation || keepGallery || (previous.content || "").length > (item.content || "").length)) {
          updated.content = previous.content;
          updated.markdown = previous.markdown;
        } else {
          delete updated.publisherBody;
        }
        updated.translation = previous.title === updated.title && articleText(previous) === articleText(updated)
          ? previous.translation ?? null : null;
        merged.push(updated);
        known.delete(key);
      }
    }
    // The first RSS page rotates. Keep older calligraphy posts and cached translations.
    if (calligraphyFeeds.has(feed.url)) merged.push(...known.values());
    feed.items = this.retain(feed.url, merged);

    if (typeof result.feed?.title === "string" && result.feed.title.length > 0) feed.title = result.feed.title;
    if (typeof result.feed?.link === "string" && result.feed.link.length > 0) feed.siteLink = result.feed.link;
    if (typeof result.feed?.description === "string") feed.description = result.feed.description;
    if (typeof result.feed?.image === "string") feed.image = result.feed.image;
    if (typeof result.feed?.format === "string") feed.format = result.feed.format;
    if (typeof result.url === "string" && result.url.length > 0) feed.url = result.url;
    feed.etag = typeof result.etag === "string" ? result.etag : "";
    feed.lastModified = typeof result.lastModified === "string" ? result.lastModified : "";
    feed.fetchedAt = new Date().toISOString();
    feed.lastError = "";

    this.scheduleSave();
    return { feed, added, total: feed.items.length };
  }

  /**
   * Record a failed fetch without discarding cached items.
   * @param {string} id - feed id.
   * @param {string} message - failure text.
   * @returns {object | undefined} the updated record.
   */
  applyError(id, message) {
    const feed = this.feeds.get(id);
    if (feed === undefined) return undefined;
    feed.lastError = typeof message === "string" && message.length > 0 ? message : "refresh failed";
    feed.fetchedAt = new Date().toISOString();
    this.scheduleSave();
    return feed;
  }
  /**
   * Locate one item by id or link.
   * @param {string} feedId - feed id.
   * @param {string} itemId - item id or link.
   * @returns {{feed: object, item: object} | undefined} the pair, when found.
   */
  findItem(feedId, itemId) {
    if (!itemId) return undefined;
    const feed = this.feeds.get(feedId);
    if (feed === undefined) return undefined;
    const item = feed.items.find((candidate) => candidate.id === itemId || candidate.link === itemId);
    if (item === undefined) return undefined;
    return { feed, item };
  }

  setItemTranslation(feedId, itemId, translation) {
    const found = this.findItem(feedId, itemId);
    if (found === undefined) return undefined;
    const { item } = found;
    item.translation = translation === null ? null : normalizeTranslationRecord(translation);
    this.scheduleSave();
    return item;
  }

  prefs() {
    return { ...this.prefValues };
  }

  async setModelPrefs(values) {
    await this.load();
    const before = this.prefValues;
    const next = normalizeModelPrefs({ ...before, ...values });
    this.prefValues = next;
    await this.flush();
    if (this.lastWriteError) {
      if (this.prefValues === next) this.prefValues = before;
      throw Object.assign(new Error(this.lastWriteError), { statusCode: 500 });
    }
  }

  // Bodies and translations are sent only when a reader opens one item.
  snapshot({ sourcesOnly = false } = {}) {
    const feeds = this.list().map(feed => ({
      id: feed.id,
      ...(feed.url === INFORMATION_URL ? { information: true, site: siteStatus(feed) } : {}),
      url: feed.url,
      title: feed.title,
      note: feed.note,
      description: feed.description?.length > 100 ? feed.description.slice(0, 100) + "…" : feed.description,
      lastError: feed.lastError,
      items: sourcesOnly ? undefined : feed.items.map(({ id, link, title, date, author, summary, examKey, examYear }) =>
        ({ id, link, title, date, author, summary: (summary || "").slice(0, 180), ...(examKey ? {examKey,examYear} : {}) }))
    }));
    return { feeds, limits: { ...this.limits }, defaultLimit: this.maxItemsPerFeed, ...(this.lastWriteError ? { warning: this.lastWriteError } : {}) };
  }
}

/**
 * Resolve the default state-file path for the plugin.
 *
 * Lives under the DSH home so it survives plugin reinstall, and honours
 * `DSH_HOME` the way the rest of the harness does.
 *
 * @param {NodeJS.ProcessEnv} [env] - environment to read.
 * @param {string} [home] - the user's home directory.
 * @returns {string} absolute path of the store file.
 */
export function defaultStorePath(env = process.env, home = undefined) {
  const configured = typeof env.DSH_HOME === "string" && env.DSH_HOME.trim().length > 0 ? env.DSH_HOME.trim() : "";
  const base = configured.length > 0
    ? configured
    : join(home ?? process.env.USERPROFILE ?? process.env.HOME ?? ".", ".dsh");
  return join(base, "rss-reader-user", "feeds.json");
}
