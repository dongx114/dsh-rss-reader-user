import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { fetchUrl } from "./fetch.js";
import { htmlToMarkdown } from "./markdown.js";
import { htmlToText } from "./feed.js";
import { attr, findChild, parseXml } from "./xml.js";

const pageRequests = new WeakMap();
const normalizedHost = (value) => new URL(value).hostname.toLowerCase().replace(/^www\./, "");

function publicAddress(address) {
  if (isIP(address) === 6) return /^[23][0-9a-f]{3}:/i.test(address) && !/^2001:db8:/i.test(address);
  const [a,b] = address.split(".").map(Number);
  return isIP(address) === 4 && a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b < 32) &&
    !(a === 192 && b === 168) && !(a === 100 && b >= 64 && b <= 127);
}

async function fetchPublisher(url, feed) {
  const target = new URL(url);
  if (target.protocol !== "https:" || target.username || target.password || (target.port && target.port !== "443")) return;
  const origins = [feed.url, feed.siteLink].filter(Boolean).map(normalizedHost);
  if (!origins.includes(normalizedHost(target)) || isIP(target.hostname) || !target.hostname.includes(".")) return;
  const addresses = await lookup(target.hostname, { all: true });
  if (!addresses.length || addresses.some(({address}) => !publicAddress(address))) return;
  return fetchUrl(target.href, { timeoutMs: 10000, maxBytes: 4 * 1024 * 1024, redirect: "error", headers: { accept: "text/html, application/xhtml+xml" } });
}

export function needsPublisher(item) {
  const text = item.content || item.summary || "";
  return !item.examKey && !item.publisherBody && (text.length < 1350 || /(?:…|\.\.\.|continue reading|read (?:more|the full article))[\s.→»]*$/i.test(text));
}

/** Fetch public article markup only. Keep the RSS version when the page yields less. */
export async function readPublisher(store, feedId, itemId, fetchPage = fetchPublisher) {
  const found = store.findItem(feedId, itemId);
  if (!found || !found.item.link || !needsPublisher(found.item)) return "";
  const key = JSON.stringify([feedId, itemId]);
  let pending = pageRequests.get(store);
  if (!pending) { pending = new Map(); pageRequests.set(store, pending); }
  if (pending.has(key)) return pending.get(key);
  const run = (async () => {
    try {
      const link = found.item.link;
      const page = await fetchPage(link, found.feed);
      if (!page || !/html/i.test(page.contentType) || !/<(?:article|main)\b|(?:id|class)=["'][^"']*(?:entry-content|post-content|article-body|main-content)/i.test(page.body)) return "unavailable";
      const information = found.feed.format === "information";
      const article = itemFromPage(page.body, page.finalUrl || link, information);
      if (information && !article?.markdown.trim()) return "unavailable";
      const current = store.findItem(feedId, itemId)?.item;
      if (!current || current.link !== link) return "unavailable";
      const previous = (current.content || current.summary || "").length;
      // Photo essays can have several pages of images but almost no prose.
      const gallery = found.feed.url === "https://www.78621.org/artspanorama/calligraphyappreciation/feed/"
        && (article.markdown.match(/!\[/g) || []).length > 1;
      if (!information && !gallery && article.content.length < Math.max(220, previous + 100)) return "feed";
      if (!article.markdown.includes("![") && current.markdown?.includes("![")) {
        article.markdown += "\n\n" + (current.markdown.match(/!\[[^\]]*\]\([^\s)]+\)/g) || []).join("\n\n");
      }
      Object.assign(current, { content: article.content, markdown: article.markdown, publisherBody: true, translation: null });
      if (information) current.summary = article.content.slice(0, 180);
      store.scheduleSave();
      return "publisher";
    } catch { return "unavailable"; }
  })();
  pending.set(key, run);
  try { return await run; } finally { pending.delete(key); }
}

function extractArticleHtml(html) {
  const source = typeof html === "string" ? html : "";
  for (const pattern of [
    /<(?:div|section)\b[^>]*\b(?:class|id)\s*=\s*["'][^"']*\b(?:entry-content|post-content|article-body|article__body|article-content|gh-content)\b[^"']*["'][^>]*>/i,
    /<article\b[^>]*>/i,
    /<main\b[^>]*>/i,
  ]) {
    const opening = pattern.exec(source);
    if (!opening) continue;
    const inner = sliceElement(source, opening[0], opening.index + opening[0].length);
    if (inner?.trim()) return inner;
  }
  // A content container: take everything from its opening tag to the matching
  // `</div>`, tracking nesting so an inner div does not end it early.
  for (const pattern of [/<div\b[^>]*\bid\s*=\s*["']?(?:main-content|content|post|entry)["']?[^>]*>/i]) {
    const opening = pattern.exec(source);
    if (opening === null) continue;
    const start = opening.index + opening[0].length;
    const inner = sliceElement(source, opening[0], start);
    if (inner !== null && inner.trim().length > 0) return inner;
  }
  // Nothing identified the article, so the whole page is the only option —
  // minus the parts that would otherwise be rendered as article text.
  return stripChrome(source);
}

/**
 * Remove the page furniture that would read as article text if converted whole.
 *
 * @param {string} html - a full document.
 * @returns {string} the document with chrome elements dropped.
 */
function stripChrome(html) {
  const element = /<(script|style|nav|header|footer|form|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  return String(html ?? "").replace(element, "");
}

/**
 * The contents of the element whose opening tag is `opening`, up to its close.
 *
 * @param {string} source - the document.
 * @param {string} opening - the opening tag text.
 * @param {number} start - index just past the opening tag.
 * @returns {string | null} the inner HTML, or null when it never closes.
 */
function sliceElement(source, opening, start) {
  const name = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(opening)?.[1];
  if (name === undefined) return null;
  const tag = new RegExp(`<${name}\\b[^>]*>|</${name}\\s*>`, "gi");
  tag.lastIndex = start;
  let depth = 1;
  let match;
  while ((match = tag.exec(source)) !== null) {
    if (match[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0) return source.slice(start, match.index);
    } else {
      depth += 1;
    }
  }
  return null;
}
function itemFromPage(html, url, information) {
  // On Information the cover figure is a sibling of the text body. Ignore
  // menus, comments and tunnel error pages outside the article.
  const source = information
    ? html.match(/<article\b[^>]*\bclass=["']article-content["'][^>]*>([\s\S]*?)<\/article>/i)?.[1]
    : extractArticleHtml(html);
  if (information && !source) return;
  const fragment = source.replace(/<(nav|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  let markdown = htmlToMarkdown(fragment, { baseUrl: url, maxChars: 100000 });
  if (!markdown.includes("![")) {
    for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
      if (!/og:image["']|twitter:image["']/i.test(match[0])) continue;
      const tag = findChild(parseXml(match[0]).root, "meta");
      const property = attr(tag, "property") || attr(tag, "name");
      const value = attr(tag, "content");
      if (!value || !["og:image", "twitter:image"].includes(property)) continue;
      try {
        const cover = new URL(value, url);
        if (!/^https?:$/.test(cover.protocol)) continue;
        markdown = "![](" + cover.href.replace(/\(/g,"%28").replace(/\)/g,"%29") + ")\n\n" + markdown;
        break;
      } catch { /* Use the next declared image. */ }
    }
  }
  return { content: htmlToText(fragment).slice(0, 100000), markdown };
}
