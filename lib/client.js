/**
 * dsh-rss-reader-user — browser client bundle.
 *
 * Hand-written in the harness's lazy-CJS `__ModuleLoader__.load` format (no
 * bundler step): the factory's `require` resolves the platform seed modules,
 * so this file ships as-is.
 *
 * The sidebar is for reading. Translation preferences and subscription
 * management live in the RSS settings section.
 *
 * @module dsh-rss-reader-user/client
 */

window.__ModuleLoader__.load({
  id: "dsh-rss-reader-user",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const { useState, useEffect, useMemo, useRef } = React;
    const h = React.createElement;

    /** Slot key shared by the panel registration and the sidebar entry. */
    const PANEL_KEY = "rss-reader-user";

    /** API root served by the host half. */
    const API = "/api/rss-reader-user";

    const COLOR = {
      bg: "var(--dsw-alias-bg-base, #ffffff)",
      panel: "var(--dsw-alias-bg-layer-3, #f7f8fa)",
      layer2: "var(--dsw-alias-bg-layer-2, #f2f4f7)",
      border: "var(--dsw-alias-border-l2, #e3e6ea)",
      borderStrong: "var(--dsw-alias-border-l3, #d0d5dc)",
      text: "var(--dsw-alias-label-primary, #1f2329)",
      dim: "var(--dsw-alias-label-secondary, #646a73)",
      faint: "var(--dsw-alias-label-tertiary, #8f959e)",
      accent: "var(--dsw-alias-state-business-primary, #1668dc)",
      danger: "#e5484d"
    };

    // ── API helpers ───────────────────────────────────────────────────────
    /**
     * Call the host API and unwrap its envelope.
     * @param {string} path - route below the API root.
     * @param {object} [options] - fetch options.
     * @returns {Promise<object>} the parsed `ok: true` envelope.
     */
    async function call(path, options = {}) {
      const init = { method: options.method ?? "GET", headers: { ...options.headers } };
      if (options.part) {
        init.headers["content-type"] = "application/octet-stream";
        init.body = options.part;
      } else if (options.body !== undefined) {
        init.headers["content-type"] = "application/json";
        init.body = JSON.stringify(options.body);
      }
      let res;
      try {
        res = await fetch(API + path, init);
      } catch (error) {
        throw new Error(`无法连接宿主 API：${error instanceof Error ? error.message : String(error)}`);
      }
      let data;
      try {
        data = await res.json();
      } catch {
        throw new Error(`HTTP ${res.status}：响应不是合法 JSON`);
      }
      if (!res.ok || data.ok !== true) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    /** Shape an unknown thrown value into a message. */
    const messageOf = (error) => (error instanceof Error ? error.message : String(error));

    // ── small utilities ───────────────────────────────────────────────────
    const pad2 = (value) => String(value).padStart(2, "0");

    /**
     * Format an ISO timestamp as a relative label for recent items and an
     * absolute one for older entries.
     * @param {string} iso - ISO timestamp.
     * @returns {string} a display label.
     */
    function formatWhen(iso) {
      if (typeof iso !== "string" || iso.length === 0) return "";
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return "";
      const diffMs = Date.now() - date.getTime();
      if (diffMs < 0) return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
      const minutes = Math.floor(diffMs / 60000);
      if (minutes < 1) return "刚刚";
      if (minutes < 60) return `${minutes} 分钟前`;
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return `${hours} 小时前`;
      const days = Math.floor(hours / 24);
      if (days < 7) return `${days} 天前`;
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    }

    /** Full local timestamp for a tooltip. */
    function formatFull(iso) {
      if (typeof iso !== "string" || iso.length === 0) return "";
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return iso;
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    }

    // ── markdown ──────────────────────────────────────────────────────────
    // A self-contained Markdown renderer. It cannot use a library: a client
    // bundle may only require the boot's platform seed modules (`react`,
    // `react/jsx-runtime`, `react-dom`, cordis, store, slots, primitives,
    // dockkit) — `marked` is not one, and requiring it would miss the module
    // table at runtime. The supported subset is the one feed bodies actually
    // use: headings, paragraphs, lists, blockquotes, fenced/inline code,
    // tables, rules, links, emphasis, and images.
    //
    // React elements are produced directly (never `dangerouslySetInnerHTML`),
    // so hostile markup in a feed cannot inject script into the DSH page.

    /** Escape a string for a `href`; returns "" when the scheme is unsafe. */
    function safeHref(url) {
      const raw = String(url ?? "").trim();
      if (raw.length === 0) return "";
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return /^https?:/i.test(raw) ? raw : "";
      // Relative and scheme-relative URLs resolve against the app origin.
      return raw.startsWith("//") ? "" : raw;
    }

    /** Decode the small set of entities a feed body may still contain. */
    function decodeText(value) {
      return String(value ?? "").replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
        if (body.charCodeAt(0) === 35) {
          const hex = body[1] === "x" || body[1] === "X";
          const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
          if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
          try {
            return String.fromCodePoint(code);
          } catch {
            return match;
          }
        }
        const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
        return named[body] ?? match;
      });
    }

    /** One Markdown image token; global, so `String#match` reads them all. */
    const IMAGE_TOKEN = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

    /**
     * The images of one run of Markdown, in document order.
     *
     * Duplicates inside a single run are dropped: a body that repeats one
     * tracking pixel or logo around the same picture is not showing two
     * pictures. Across runs nothing is deduplicated — a picture that appears
     * twice in the original appears twice here, which is the whole point.
     *
     * @param {string} text - Markdown source.
     * @returns {Array<{url: string, alt: string}>} the images.
     */
    function imagesIn(text) {
      const tokens = String(text ?? "").match(IMAGE_TOKEN) ?? [];
      const out = [];
      const seen = new Set();
      for (const token of tokens) {
        const parts = /!\[([^\]]*)\]\(([^)\s]+)/.exec(token);
        if (parts === null) continue;
        const url = safeHref(parts[2]);
        if (url.length === 0 || seen.has(url)) continue;
        seen.add(url);
        out.push({ alt: decodeText(parts[1]).trim(), url });
      }
      return out;
    }

    /**
     * Read a paragraph that contains nothing but images.
     *
     * @param {string} text - the paragraph's text.
     * @returns {Array<object> | null} its images, or null when it carries prose.
     */
    function imageRun(text) {
      const source = String(text ?? "");
      // Whatever is left after removing the image tokens decides it: any prose,
      // punctuation or stray markup means this is a paragraph with a picture in
      // it, and the picture belongs inline.
      if (source.replace(IMAGE_TOKEN, "").replace(/\s+/g, "").length > 0) return null;
      const images = imagesIn(source);
      return images.length > 0 ? images : null;
    }

    /**
     * Join neighbouring picture blocks into one group.
     *
     * A blank line between two pictures is typography, not separation: the
     * article meant one gallery, and splitting it into two collapsing bars
     * would read as two.
     *
     * @param {Array<object>} blocks - parsed blocks.
     * @returns {Array<object>} the same list with adjacent runs merged.
     */
    function mergeImageRuns(blocks) {
      const merged = [];
      for (const block of blocks) {
        const previous = merged[merged.length - 1];
        if (block.type === "images" && previous !== undefined && previous.type === "images") {
          for (const image of block.images) {
            if (!previous.images.some((other) => other.url === image.url)) previous.images.push(image);
          }
          continue;
        }
        merged.push(block);
      }
      return merged;
    }

    /**
     * Parse inline Markdown into React nodes.
     *
     * Handles code spans first (their content is literal), then links, images,
     * and emphasis.
     *
     * @param {string} text - inline Markdown.
     * @param {string} keyPrefix - stable key prefix.
     * @param {(image: object) => void} [onImage] - opens one image full size.
     * @returns {Array} React nodes.
     */
    function inlineNodes(text, keyPrefix, onImage) {
      const source = String(text ?? "");
      const nodes = [];
      // One pass, longest-match-first, over the inline constructs.
      const pattern = /(`+)([\s\S]*?)\1|!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\*\*([^*]+)\*\*|__([^_]+)__|(?<!\*)\*([^*\n]+)\*|(?<!_)_([^_\n]+)_|~~([^~]+)~~|<((?:https?):\/\/[^>\s]+)>/g;
      let last = 0;
      let match;
      let index = 0;

      const pushText = (value) => {
        if (value.length === 0) return;
        nodes.push(decodeText(value));
      };

      while ((match = pattern.exec(source)) !== null) {
        pushText(source.slice(last, match.index));
        last = pattern.lastIndex;
        index += 1;
        const key = `${keyPrefix}-i${index}`;
        const [, , code, imgAlt, imgUrl, linkText, linkUrl, bold1, bold2, em1, em2, del, autolink] = match;

        if (code !== undefined) {
          nodes.push(h("code", { key, style: S.mdCode }, code.trim()));
        } else if (imgUrl !== undefined) {
          // An image inside a run of text sat inside that text in the original
          // article, so it stays there rather than joining the picture blocks.
          const url = safeHref(imgUrl);
          if (url.length === 0) nodes.push(decodeText(imgAlt ?? ""));
          else nodes.push(h(InlineImage, {
            key,
            image: { alt: decodeText(imgAlt ?? "").trim(), url },
            onOpen: onImage
          }));
        } else if (linkUrl !== undefined) {
          const href = safeHref(linkUrl);
          if (href.length === 0) nodes.push(decodeText(linkText));
          else nodes.push(h("a", {
            key,
            href,
            target: "_blank",
            rel: "noreferrer noopener",
            style: S.mdLink
          }, inlineNodes(linkText, key, onImage)));
        } else if (autolink !== undefined) {
          const href = safeHref(autolink);
          nodes.push(href.length === 0
            ? autolink
            : h("a", { key, href, target: "_blank", rel: "noreferrer noopener", style: S.mdLink }, autolink));
        } else if (bold1 !== undefined || bold2 !== undefined) {
          nodes.push(h("strong", { key }, inlineNodes(bold1 ?? bold2, key, onImage)));
        } else if (em1 !== undefined || em2 !== undefined) {
          nodes.push(h("em", { key }, inlineNodes(em1 ?? em2, key, onImage)));
        } else if (del !== undefined) {
          nodes.push(h("del", { key, style: { opacity: 0.65 } }, inlineNodes(del, key, onImage)));
        }
      }
      pushText(source.slice(last));
      return nodes;
    }

    /**
     * Split a Markdown document into block-level tokens.
     *
     * @param {string} markdown - Markdown source.
     * @returns {Array<object>} block tokens.
     */
    function parseBlocks(markdown) {
      const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
      const blocks = [];
      let i = 0;

      const isBlank = (line) => line.trim().length === 0;

      while (i < lines.length) {
        const line = lines[i];

        if (isBlank(line)) {
          i += 1;
          continue;
        }

        // Fenced code block.
        const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/.exec(line);
        if (fence !== null) {
          const marker = fence[1][0].repeat(fence[1].length);
          const language = fence[2] ?? "";
          const body = [];
          i += 1;
          while (i < lines.length && !new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`).test(lines[i])) {
            body.push(lines[i]);
            i += 1;
          }
          i += 1; // consume the closing fence
          blocks.push({ type: "code", language, text: body.join("\n") });
          continue;
        }

        // Heading.
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading !== null) {
          blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
          i += 1;
          continue;
        }

        // Horizontal rule.
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
          blocks.push({ type: "rule" });
          i += 1;
          continue;
        }

        // Table: a header row followed by a delimiter row.
        if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
          const splitRow = (row) => row.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((cell) => cell.trim());
          const header = splitRow(line);
          const aligns = splitRow(lines[i + 1]).map((cell) => {
            const left = cell.startsWith(":");
            const right = cell.endsWith(":");
            if (left && right) return "center";
            if (right) return "right";
            if (left) return "left";
            return null;
          });
          i += 2;
          const rows = [];
          while (i < lines.length && lines[i].includes("|") && !isBlank(lines[i])) {
            rows.push(splitRow(lines[i]));
            i += 1;
          }
          blocks.push({ type: "table", header, aligns, rows });
          continue;
        }

        // Blockquote: consecutive `>` lines (including lazy continuation).
        if (/^\s*>/.test(line)) {
          const body = [];
          while (i < lines.length && (/^\s*>/.test(lines[i]) || (!isBlank(lines[i]) && body.length > 0 && !/^\s*(#{1,6}\s|[-*+]\s|\d+\.\s|`{3,})/.test(lines[i])))) {
            body.push(lines[i].replace(/^\s*>\s?/, ""));
            i += 1;
          }
          blocks.push({ type: "quote", lines: body });
          continue;
        }

        // Lists (ordered or unordered), with nested items by indentation.
        const listMatch = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
        if (listMatch !== null) {
          const items = [];
          const baseIndent = listMatch[1].length;
          const ordered = /\d/.test(listMatch[2]);
          while (i < lines.length) {
            const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
            if (item === null) {
              // A blank line or a continuation line of the current item.
              if (isBlank(lines[i])) break;
              const indent = lines[i].match(/^\s*/)[0].length;
              if (items.length > 0 && indent > baseIndent) {
                items[items.length - 1].body.push(lines[i].slice(baseIndent + 2));
                i += 1;
                continue;
              }
              break;
            }
            if (item[1].length < baseIndent) break;
            if (item[1].length > baseIndent) {
              // Nested list: keep it inside the parent item's body.
              items[items.length - 1].body.push(lines[i].slice(baseIndent + 2));
              i += 1;
              continue;
            }
            if (/\d/.test(item[2]) !== ordered) break;
            items.push({ marker: item[2], body: [item[3]] });
            i += 1;
          }
          blocks.push({ type: "list", ordered, items });
          continue;
        }

        // Paragraph: consume until a blank line or a line starting a new block.
        const paragraph = [];
        while (i < lines.length && !isBlank(lines[i])) {
          if (paragraph.length > 0 && /^(\s*(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|`{3,}|~{3,}))/.test(lines[i])) break;
          if (paragraph.length > 0 && /^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i])) break;
          paragraph.push(lines[i]);
          i += 1;
        }
        const text = paragraph.join("\n");
        // A paragraph that is nothing but pictures is a picture in the article,
        // not a sentence: making it its own block is what lets it render at the
        // position the article gave it.
        const run = imageRun(text);
        if (run !== null) {
          blocks.push({ type: "images", images: run });
          continue;
        }
        blocks.push({ type: "paragraph", text });
      }

      return mergeImageRuns(blocks);
    }

    /**
     * Render one image tile.
     *
     * The `<img>` is always in the flow. Hiding it behind `display: none` until
     * it loads looks tidy but deadlocks: a hidden element never enters the
     * viewport, so `loading="lazy"` never starts the fetch, so `onLoad` never
     * fires, so it stays hidden — the tile would sit on "载入中…" forever. The
     * placeholder is therefore laid over a reserved-height box, not substituted
     * for the image.
     */
    function MarkdownImage({ image, onOpen }) {
      const [failed, setFailed] = useState(false);
      const [loaded, setLoaded] = useState(false);
      const node = useRef(null);
      // A cached image can settle before React attaches its handlers, in which
      // case neither `onLoad` nor `onError` ever arrives and the tile would sit
      // on "载入中…" forever. The element itself knows the answer.
      useEffect(() => {
        const element = node.current;
        if (element === null || element === undefined || element.complete !== true) return;
        if (element.naturalWidth > 0) setLoaded(true);
        else setFailed(true);
      }, [image.url]);
      return h("figure", { style: S.mdFigure },
        // The box keeps the tile's height while the image is in flight, and the
        // placeholder is laid over it rather than in place of it — the image
        // itself must stay in the flow, or a lazy load never starts.
        h("div", { style: S.mdImageBox },
          failed
            ? h("div", { style: S.mdImageFallback }, "图片加载失败")
            : h("img", {
                ref: node,
                src: image.url,
                alt: image.alt,
                loading: "lazy",
                decoding: "async",
                referrerPolicy: "no-referrer",
                onLoad: () => setLoaded(true),
                onError: () => setFailed(true),
                onClick: () => onOpen?.(image),
                style: { ...S.mdImage, ...(image.page ? {maxHeight:"none"} : {}), cursor: onOpen ? "zoom-in" : "default" }
              }),
          !loaded && !failed ? h("div", { style: S.mdImageOverlay }, "载入中…") : null
        ),
        image.alt.length > 0 ? h("figcaption", { style: S.mdFigcaption }, image.alt) : null
      );
    }

    function InlineImage({ image, onOpen }) {
      const [failed, setFailed] = useState(false);
      if (failed) {
        return h("span", { style: S.mdInlineFailed }, "图片加载失败");
      }
      return h("img", {
        src: image.url,
        alt: image.alt,
        loading: "lazy",
        decoding: "async",
        referrerPolicy: "no-referrer",
        onError: () => setFailed(true),
        onClick: () => onOpen?.(image),
        style: { ...S.mdInlineImage, cursor: onOpen ? "zoom-in" : "default" }
      });
    }

    function ImageGroup({ images, onOpen }) {
      return h("div", { style: S.mdImageGrid }, images.map((image, index) =>
        h(MarkdownImage, { key: image.url + index, image, onOpen })));
    }

    /**
     * Render a Markdown document into React nodes.
     *
     * @param {object} props - `{markdown, onOpenImage}`.
     */
    function Markdown({ markdown, onOpenImage }) {
      const blocks = useMemo(() => parseBlocks(String(markdown ?? "")), [markdown]);

      const nodes = [];
      blocks.forEach((block, index) => {
        const key = `b${index}`;
        if (block.type === "images") {
          nodes.push(h(ImageGroup, { key, images: block.images, onOpen: onOpenImage }));
          return;
        }
        if (block.type === "heading") {
          const level = Math.min(6, Math.max(1, block.level));
          nodes.push(h(`h${level}`, { key, style: S.mdHeading(level) }, inlineNodes(block.text, key, onOpenImage)));
          return;
        }
        if (block.type === "rule") {
          nodes.push(h("hr", { key, style: { border: "none", borderTop: `1px solid ${COLOR.border}`, margin: "16px 0" } }));
          return;
        }
        if (block.type === "code") {
          nodes.push(h("pre", { key, style: S.mdPre },
            block.language.length > 0
              ? h("div", { style: { fontSize: "11px", color: COLOR.faint, marginBottom: "6px" } }, block.language)
              : null,
            h("code", { style: { fontFamily: "var(--ds-font-family-code, ui-monospace, monospace)" } }, block.text)
          ));
          return;
        }
        if (block.type === "quote") {
          nodes.push(h("blockquote", { key, style: S.mdQuote },
            parseBlocks(block.lines.join("\n")).map((inner, innerIndex) => {
              const innerKey = `${key}-${innerIndex}`;
              if (inner.type === "images") {
                return h(ImageGroup, { key: innerKey, images: inner.images, onOpen: onOpenImage });
              }
              if (inner.type === "paragraph") {
                return h("p", { key: innerKey, style: S.mdParagraph }, inlineNodes(inner.text, innerKey, onOpenImage));
              }
              return h("div", { key: innerKey, style: S.mdParagraph }, inlineNodes(inner.text ?? "", innerKey, onOpenImage));
            })
          ));
          return;
        }
        if (block.type === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          nodes.push(h(ListTag, { key, style: S.mdList }, block.items.map((item, itemIndex) => {
            const itemKey = `${key}-${itemIndex}`;
            const body = item.body.join("\n");
            // A nested list inside the item body is parsed recursively.
            const nested = parseBlocks(body).filter((inner) => inner.type === "list");
            const text = body.split("\n").filter((line) => !/^\s*([-*+]|\d+[.)])\s+/.test(line)).join("\n");
            return h("li", { key: itemKey, style: S.mdListItem },
              inlineNodes(text, itemKey, onOpenImage),
              nested.map((inner, innerIndex) => {
                const InnerTag = inner.ordered ? "ol" : "ul";
                return h(InnerTag, { key: `${itemKey}-n${innerIndex}`, style: S.mdList },
                  inner.items.map((nestedItem, nestedIndex) => h("li", {
                    key: `${itemKey}-n${innerIndex}-${nestedIndex}`,
                    style: S.mdListItem
                  }, inlineNodes(nestedItem.body.join("\n"), `${itemKey}-n${innerIndex}-${nestedIndex}`, onOpenImage)))
                );
              })
            );
          })));
          return;
        }
        if (block.type === "table") {
          nodes.push(h("div", { key, style: { overflowX: "auto", margin: "12px 0" } },
            h("table", { style: S.mdTable },
              h("thead", null, h("tr", null, block.header.map((cell, cellIndex) => h("th", {
                key: `h${cellIndex}`,
                style: { ...S.mdTableCell, textAlign: block.aligns[cellIndex] ?? "left", fontWeight: 600, background: COLOR.panel }
              }, inlineNodes(cell, `${key}-h${cellIndex}`, onOpenImage))))),
              h("tbody", null, block.rows.map((row, rowIndex) => h("tr", { key: `r${rowIndex}` },
                block.header.map((_cell, cellIndex) => h("td", {
                  key: `c${cellIndex}`,
                  style: { ...S.mdTableCell, textAlign: block.aligns[cellIndex] ?? "left" }
                }, inlineNodes(row[cellIndex] ?? "", `${key}-r${rowIndex}c${cellIndex}`, onOpenImage)))
              )))
            )
          ));
          return;
        }
        nodes.push(h("p", { key, style: S.mdParagraph }, inlineNodes(block.text, key, onOpenImage)));
      });

      return h("div", null, nodes);
    }

    // ── styles ────────────────────────────────────────────────────────────
    const S = {
      root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        background: COLOR.bg,
        color: COLOR.text,
        fontSize: "13px",
        overflow: "hidden"
      },
      header: {
        display: "flex",
        alignItems: "center",
        gap: "8px",
        padding: "10px 14px",
        borderBottom: `1px solid ${COLOR.border}`,
        flex: "0 0 auto",
        flexWrap: "wrap"
      },
      title: { fontSize: "15px", fontWeight: 600, marginRight: "2px" },
      counter: { fontSize: "12px", color: COLOR.dim },
      spacer: { flex: "1 1 auto" },
      btn: {
        display: "inline-flex",
        alignItems: "center",
        gap: "5px",
        padding: "5px 10px",
        borderRadius: "8px",
        border: `1px solid ${COLOR.border}`,
        background: COLOR.bg,
        color: COLOR.text,
        fontSize: "12px",
        cursor: "pointer",
        whiteSpace: "nowrap"
      },
      btnPrimary: {
        display: "inline-flex",
        alignItems: "center",
        gap: "5px",
        padding: "5px 12px",
        borderRadius: "8px",
        border: `1px solid ${COLOR.accent}`,
        background: COLOR.accent,
        color: "#fff",
        fontSize: "12px",
        cursor: "pointer",
        whiteSpace: "nowrap"
      },
      btnGhost: {
        border: "none",
        background: "transparent",
        color: COLOR.dim,
        cursor: "pointer",
        fontSize: "12px",
        padding: "3px 6px",
        borderRadius: "6px"
      },
      input: {
        flex: "0 1 200px",
        minWidth: "120px",
        padding: "5px 9px",
        borderRadius: "8px",
        border: `1px solid ${COLOR.border}`,
        background: COLOR.bg,
        color: COLOR.text,
        fontSize: "12px",
        outline: "none"
      },
      // ── settings (设置 → RSS 阅读器) ──────────────────────────────────
      prefError: { color: COLOR.danger, fontSize: "12px", lineHeight: "18px", marginTop: "4px" },
      settingsSection: { display: "flex", flexDirection: "column", width: "100%" },
      settingsBlockTitle: { color: COLOR.text, fontSize: "14px", lineHeight: "22px" },
      fieldLabel: { display: "block", color: COLOR.text, fontSize: "14px", lineHeight: "22px", marginBottom: "8px" },
      controlRow: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" },
      settingsField: {
        width: "100%", minWidth: 0, boxSizing: "border-box", padding: "8px 10px", fontSize: "12px",
        border: "1px solid " + COLOR.border, borderRadius: "8px", background: COLOR.bg, color: COLOR.text
      },
      sourceRow: { padding: "12px 0", borderTop: "1px solid " + COLOR.border, minWidth: 0 },
      sourceForm: { display: "grid", gap: "10px", padding: "12px", margin: "10px 0", borderRadius: "10px", background: COLOR.layer2 },
      sourceAction: { flexShrink: 0, whiteSpace: "nowrap", padding: "4px 5px" },
      helpText: { color: COLOR.dim, fontSize: "12px", lineHeight: 1.5, margin: "6px 0 10px", overflowWrap: "anywhere" },
      sourceName: {
        flex: "1 1 auto",
        minWidth: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        color: COLOR.text,
        fontSize: "13px"
      },
      sourceNote: {
        display: "block",
        color: COLOR.dim,
        fontSize: "11.5px",
        lineHeight: 1.55,
        overflowWrap: "anywhere"
      },
      // ── markdown typography ───────────────────────────────────────────
      mdParagraph: { margin: "0 0 var(--rss-gap)", wordBreak: "break-word" },
      mdHeading: (level) => ({
        margin: level <= 2 ? "20px 0 10px" : "16px 0 8px",
        fontSize: level === 1 ? "1.45em" : level === 2 ? "1.3em" : level === 3 ? "1.15em" : "1em",
        fontWeight: 600,
        lineHeight: 1.4,
        wordBreak: "break-word"
      }),
      mdLink: { color: COLOR.accent, textDecoration: "none", wordBreak: "break-word" },
      mdCode: {
        padding: "1px 5px",
        borderRadius: "4px",
        background: COLOR.layer2,
        fontFamily: "var(--ds-font-family-code, ui-monospace, monospace)",
        fontSize: "0.9em"
      },
      mdPre: {
        margin: "12px 0",
        padding: "12px 14px",
        borderRadius: "8px",
        background: COLOR.panel,
        border: `1px solid ${COLOR.border}`,
        overflowX: "auto",
        fontSize: "0.9em",
        lineHeight: "inherit",
        whiteSpace: "pre"
      },
      mdQuote: {
        margin: "var(--rss-gap) 0",
        padding: "2px 0 2px 14px",
        borderLeft: `3px solid ${COLOR.borderStrong}`,
        color: COLOR.dim
      },
      mdList: { margin: "0 0 var(--rss-gap)", paddingLeft: "1.4em" },
      mdListItem: { marginBottom: "4px", wordBreak: "break-word" },
      mdTable: { borderCollapse: "collapse", fontSize: "inherit", lineHeight: "inherit", width: "100%" },
      mdTableCell: { border: `1px solid ${COLOR.border}`, padding: "6px 9px", verticalAlign: "top" },
      mdImageGrid: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
        gap: "10px",
        margin: "4px 0 16px"
      },
      mdFigure: { margin: 0, minWidth: 0 },
      // ── an image that sat inside a sentence ───────────────────────────
      mdInlineImage: {
        maxWidth: "100%",
        maxHeight: "240px",
        borderRadius: "6px",
        verticalAlign: "middle",
        border: `1px solid ${COLOR.border}`
      },
      mdInlineFailed: { color: COLOR.faint, fontSize: "12px" },
      mdImageBox: { position: "relative", minHeight: "60px" },
      mdImage: {
        width: "100%",
        height: "auto",
        maxHeight: "320px",
        objectFit: "contain",
        borderRadius: "8px",
        background: COLOR.bg,
        border: `1px solid ${COLOR.border}`
      },
      mdImageOverlay: {
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: "11px",
        color: COLOR.faint
      },
      mdImageFallback: {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        height: "60px",
        fontSize: "11px",
        color: COLOR.faint,
        border: `1px dashed ${COLOR.border}`,
        borderRadius: "8px"
      },
      mdFigcaption: {
        marginTop: "5px",
        fontSize: "11px",
        color: COLOR.faint,
        lineHeight: "16px",
        wordBreak: "break-word"
      },
    };

    /** A button that keeps the shared look. */
    function Button({ children, onClick, variant, disabled, title, style }) {
      const base = variant === "primary" ? S.btnPrimary : variant === "ghost" ? S.btnGhost : S.btn;
      return h("button", {
        type: "button",
        title,
        disabled,
        onClick,
        style: { ...base, ...(disabled ? { opacity: 0.55, cursor: "default" } : {}), ...style }
      }, children);
    }

    function RssGlyph({ size = 16 }) {
      return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": true },
        h("path", { d: "M4 7c.1-3.4 2.4-5.3 5.4-5.1 3.2.1 5.5 2.5 8.3 2.5 1.5 0 2.5-.7 2.8-1.7.7 2.8-.6 5-3.6 5.3v2.8l2.3 1.7-2.3 1.8v4.4c1.8-.8 3-2.3 3.7-4.2.4 4.6-3 8-7.7 8-4.9 0-8.1-3.2-8.1-7.6 0-3.8 2.3-6.4 5.5-7.9-1.7 1.7-2.3 3.9-2.3 6.3 0 1.6.4 3 1.2 4.1l1.5-.9V9.3l3.5-2v9.6l-4 2.1c1.6 1.3 3.7 1.7 5.7.9V14l-1.8-1.5 1.8-1.6V8c-3.4-.2-6.2-2.6-8.6-2.6-1.5 0-2.7.5-3.3 1.6Z" }));
    }

    function itemKeyOf(feedId, item) {
      return `${feedId}::${item.id || item.link}`;
    }

    function targetLabel(code) {
      const known = {
        "zh-CN": "简体中文",
        "zh-TW": "繁體中文",
        en: "English",
        ja: "日本語",
        ko: "한국어",
        fr: "Français",
        de: "Deutsch",
        es: "Español",
        ru: "Русский",
        pt: "Português"
      };
      return known[code] ?? code ?? "";
    }

    const fitImage = { scale: 1, x: 0, y: 0 };
    const minZoom = 0.25;
    const maxZoom = 8;
    const zoomStep = 1.25;

    function Lightbox({ image, onClose }) {
      const dialog = useRef(null);
      const stage = useRef(null);
      const photo = useRef(null);
      const drag = useRef(null);
      const [view, setView] = useState(fitImage);

      // Offsets are measured from the center of the fitted image in CSS pixels.
      function adjust(factor, point, dx = 0, dy = 0) {
        if (!stage.current || !photo.current) return;
        const box = stage.current.getBoundingClientRect();
        const width = photo.current.offsetWidth;
        const height = photo.current.offsetHeight;
        const anchorX = point ? point.clientX - box.left - box.width / 2 : 0;
        const anchorY = point ? point.clientY - box.top - box.height / 2 : 0;
        setView(old => {
          const scale = Math.max(minZoom, Math.min(maxZoom, old.scale * factor));
          const ratio = scale / old.scale;
          const bound = (v, space) => Math.sign(v) * Math.min(Math.abs(v), Math.max(0, space / 2));
          return {
            scale,
            x: bound(anchorX + (old.x - anchorX) * ratio + dx, width * scale - box.width),
            y: bound(anchorY + (old.y - anchorY) * ratio + dy, height * scale - box.height)
          };
        });
      }

      useEffect(() => {
        const modal = dialog.current;
        modal.showModal();
        function key(event) {
          const modifier = (event.ctrlKey || event.metaKey) && !event.altKey;
          const plus = ["+", "="].includes(event.key) || event.code === "NumpadAdd";
          const minus = event.key === "-" || event.code === "NumpadSubtract";
          const reset = event.key === "0" || event.code === "Numpad0";
          if (event.key !== "Escape" && !(modifier && (plus || minus || reset))) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") onClose();
          else if (reset) setView(fitImage);
          else adjust(plus ? zoomStep : 1 / zoomStep);
        }
        function wheel(event) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.deltaY) return;
          const delta = event.deltaY * (event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 100 : 1);
          const steps = Math.max(-1, Math.min(1, -delta / 100));
          adjust(zoomStep ** steps, event.target === photo.current ? event : null);
        }
        const resize = () => adjust(1);
        window.addEventListener("keydown", key, true);
        window.addEventListener("resize", resize);
        modal.addEventListener("wheel", wheel, { passive: false });
        return () => {
          window.removeEventListener("keydown", key, true);
          window.removeEventListener("resize", resize);
          modal.removeEventListener("wheel", wheel);
          modal.close();
        };
      }, [onClose]);

      function startDrag(event) {
        if (event.button !== 0 || view.scale <= 1) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        event.currentTarget.style.cursor = "grabbing";
      }
      function moveDrag(event) {
        const prev = drag.current;
        if (prev?.id !== event.pointerId) return;
        adjust(1, null, event.clientX - prev.x, event.clientY - prev.y);
        prev.x = event.clientX;
        prev.y = event.clientY;
      }
      function endDrag(event) {
        drag.current = null;
        event.currentTarget.style.cursor = view.scale > 1 ? "grab" : "default";
      }

      const button = { ...S.btnGhost, color: "#fff", minWidth: "34px", height: "34px",
        whiteSpace: "nowrap", fontSize: "13px", fontVariantNumeric: "tabular-nums" };
      return h("dialog", {
        ref: dialog, className: "rss-lightbox", "aria-label": "图片查看器",
        onCancel: event => { event.preventDefault(); onClose(); },
        style: { position: "fixed", inset: 0, margin: 0, border: 0, padding: 0, boxSizing: "border-box",
          background: "rgba(10,12,16,.92)", color: "#fff", overflow: "hidden", overscrollBehavior: "contain",
          width: "100%", height: "100%", maxWidth: "none", maxHeight: "none" }
      },
        h("div", { style: { height: "100%", display: "flex", flexDirection: "column" } },
          h("div", { ref: stage, className: "rss-image-stage",
            style: { flex: "1 1 0", minHeight: 0, display: "flex", justifyContent: "center", alignItems: "center",
              overflow: "hidden", cursor: "zoom-out", userSelect: "none", touchAction: "none" },
            onClick: e => { if (e.target === e.currentTarget) onClose(); }
          },
            h("img", { ref: photo, src: image.url, alt: image.alt, referrerPolicy: "no-referrer", draggable: false,
              style: { flex: "none", maxWidth: "96%", maxHeight: "96%", width: "auto", height: "auto",
                background: "#fff", borderRadius: "4px", cursor: view.scale > 1 ? "grab" : "default",
                transform: "translate(" + view.x + "px," + view.y + "px) scale(" + view.scale + ")" },
              onPointerDown: startDrag, onPointerMove: moveDrag, onLostPointerCapture: endDrag
            })
          ),
          image.alt && h("div", { style: { padding: "6px 16px 0", color: "#ddd", textAlign: "center",
            fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, image.alt),
          h("div", { className: "rss-image-toolbar", style: { display: "flex", alignItems: "center",
            justifyContent: "center", flexWrap: "wrap", gap: "4px", padding: "8px 6px 12px" } },
            h("button", { type: "button", "aria-label": "缩小", title: "缩小 (Ctrl −)", style: { ...button, fontSize: "20px" },
              disabled: view.scale <= minZoom, onClick: () => adjust(1 / zoomStep) }, "−"),
            h("button", { type: "button", "aria-label": "重置缩放", title: "适应窗口 (Ctrl 0)",
              style: { ...button, minWidth: "58px" }, onClick: () => setView(fitImage) }, Math.round(view.scale * 100) + "%"),
            h("button", { type: "button", "aria-label": "放大", title: "放大 (Ctrl +)", style: { ...button, fontSize: "20px" },
              disabled: view.scale >= maxZoom, onClick: () => adjust(zoomStep) }, "+"),
            h("a", { href: image.url, target: "_blank", rel: "noreferrer noopener",
              style: { color: "#fff", fontSize: "13px", margin: "0 10px", whiteSpace: "nowrap" } }, "原图 ↗"),
            h("button", { type: "button", onClick: onClose, style: button, "aria-label": "关闭图片", title: "关闭 (Esc)" }, "关闭 ✕")
          )
        )
      );
    }

    // The main panel and the settings overlay can be mounted at the same time.
    const feedListeners = new Set();
    const modelListeners = new Set();

    function OutputSettings({ limits, saved, saving, save }) {
      const [draft, setDraft] = useState(null);
      const { min, max, defaultValue, modelLimit, effective } = limits;
      const format = n => n.toLocaleString("zh-CN");
      const value = draft ?? String(effective);
      const number = Number(value);
      const fixed = max < min;
      const invalid = !fixed && (!Number.isSafeInteger(number) || number < min || number > max);
      const capped = (saved ?? defaultValue) > effective;
      const canSave = !fixed && !saving && !invalid && draft !== null && (capped || number !== effective);
      async function commit(next) {
        if (await save({ translateMaxTokens: next })) setDraft(null);
      }
      return h("div", { className: "rss-output", style: { marginTop: "14px" } },
        h("div", { style: S.controlRow },
          h("label", { style: { ...S.controlRow, flex: "1 1 230px", gap: "12px" } },
            h("span", { style: S.settingsBlockTitle }, "模型输出上限"),
            h("input", {
              type: "number", inputMode: "numeric", min: Math.min(min, max), max, step: 1, value,
              "aria-label": "模型输出上限", "aria-invalid": invalid, disabled: saving || fixed,
              style: { ...S.settingsField, flex: "1 1 95px", fontVariantNumeric: "tabular-nums" },
              onChange: e => setDraft(e.target.value),
              onKeyDown: e => {
                if (e.key === "Enter" && !e.nativeEvent?.isComposing) {
                  e.preventDefault();
                  if (canSave) void commit(number);
                }
              }
            }),
            h("span", { style: S.counter }, "Token")
          ),
          h(Button, { variant: "primary", disabled: !canSave, onClick: () => void commit(number) }, "保存"),
          h(Button, { variant: "ghost", disabled: saving || (saved == null && draft === null),
            title: "默认每段 " + format(defaultValue) + " Token",
            onClick: () => saved == null ? setDraft(null) : void commit(null) }, "使用默认值")
        ),
        invalid ? h("div", { role: "alert", style: S.prefError },
          "请输入 " + format(min) + " 到 " + format(max) + " 之间的整数。")
          : h("div", { role: "status", style: S.helpText },
            "长文分段翻译，每段最多 " + format(effective) + " Token。",
            capped ? "已按当前模型限额调整，保留原设置 " + format(saved ?? defaultValue) + "。"
              : modelLimit ? "当前模型配置上限为 " + format(modelLimit) + " Token。" : "实际输出受模型限制。")
      );
    }

    function ModelSettings() {
      const [data, setData] = useState(null);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState("");
      useEffect(() => {
        let open = true;
        call("/models").then(result => { if (open) setData(result); })
          .catch(err => { if (open) setError(messageOf(err)); });
        return () => { open = false; };
      }, []);
      if (!data) return h("div", { style: error ? S.prefError : S.counter }, error || "正在读取翻译模型…");

      const { translateProvider: provider, translateModel: model, translateEffort: effort = "" } = data.prefs;
      const groups = data.catalog?.groups ?? [];
      const active = data.active;
      const value = provider && model ? JSON.stringify([provider, model]) : "";
      const selected = groups.find(g => g.id === (value ? provider : active?.provider))
        ?.models?.find(m => m.id === (value ? model : active?.model));
      const efforts = selected?.reasoning?.efforts ?? [];
      const names = { off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" };
      const fallback = selected?.reasoning?.defaultEffort;
      function selectModel(pair, level) {
        const [translateProvider, translateModel] = pair ? JSON.parse(pair) : ["", ""];
        return save({ translateProvider, translateModel, translateEffort: level });
      }
      async function save(patch) {
        setSaving(true);
        setError("");
        try {
          const result = await call("/models", { method: "PATCH", body: patch });
          setData(current => ({ ...current, prefs: result.prefs, active: result.active, output: result.output }));
          for (const update of modelListeners) update(result.active);
          return true;
        } catch (err) {
          setError(messageOf(err));
          return false;
        } finally {
          setSaving(false);
        }
      }

      return h("section", null,
        h("div", { style: { ...S.controlRow, gap: "14px" } },
          h("label", { style: { flex: "1 1 250px", minWidth: 0 } },
            h("span", { style: S.fieldLabel }, "翻译模型"),
            h("select", { "aria-label": "翻译模型", value, disabled: saving, style: S.settingsField,
              onChange: event => void selectModel(event.target.value, "") },
              h("option", { value: "" }, "使用默认模型"),
              value && !selected && h("option", { value }, provider + " / " + model + "（不在当前目录中）"),
              groups.map(group => h("optgroup", { key: group.id, label: group.name || group.id },
                (group.models || []).map(choice => h("option", {
                  key: choice.id, value: JSON.stringify([group.id, choice.id])
                }, (group.name || group.id) + " / " + (choice.name || choice.id)))
              ))
            )
          ),
          efforts.length > 0 && h("label", { style: { flex: "1 1 105px", minWidth: 0 } },
            h("span", { style: S.fieldLabel }, "思考强度"),
            h("select", { "aria-label": "翻译思考强度", value: effort, disabled: saving, style: S.settingsField,
              onChange: event => void selectModel(value, event.target.value) },
              h("option", { value: "" }, "默认" + (fallback ? "（" + (names[fallback] || fallback) + "）" : "")),
              efforts.map(level => h("option", { key: level.id, value: level.id }, names[level.id] || level.name || level.id))
            )
          )
        ),
        !value && active?.available && h("div", { style: S.helpText }, "当前使用 " + active.provider + " / " + active.model),
        data.output && h(OutputSettings, { key: value, limits: data.output, saved: data.prefs.translateMaxTokens, saving, save }),
        (error || data.warning || active?.reason) && h("div", { role: "alert", style: S.prefError }, error || data.warning || active.reason)
      );
    }

    function RetentionSettings({ state, onSaved }) {
      const { general, exams } = state.limits;
      const [values, setValues] = useState({ general:String(general), exams:String(exams) });
      const [busy,setBusy] = useState(false);
      const [message,setMessage] = useState("");
      const [confirm,setConfirm] = useState(false);
      const valid = Object.values(values).every(v => /^\d+$/.test(v) && Number.isSafeInteger(Number(v)));
      const next = {general:Number(values.general),exams:Number(values.exams)};
      const change = data => { setValues(data); setMessage(""); setConfirm(false); };
      const changed = next.general !== general || next.exams !== exams;
      const smaller = ["general","exams"].some(k => next[k] && (!state.limits[k] || next[k] < state.limits[k]));
      async function save(e) {
        e.preventDefault();
        if (!valid || !changed || busy) return;
        if (smaller && !confirm) { setConfirm(true);return; }
        setBusy(true);
        try {
          const result = await call("/feeds?view=limits",{method:"PATCH",body:next});
          onSaved(result);
          setConfirm(false);
          setMessage("已保存");
        } catch(err) { setMessage(messageOf(err)); }
        finally { setBusy(false); }
      }
      return h("form",{className:"rss-retention",onSubmit:save,style:{marginTop:"20px"}},
        h("div",{style:{...S.controlRow,marginBottom:"10px"}},
          h("span",{style:S.settingsBlockTitle},"文章保留上限"),
          h("span",{style:S.spacer}),
          h(Button,{variant:"ghost",disabled:busy,onClick:()=>change({general:String(state.defaultLimit),exams:String(state.defaultLimit)})},"恢复默认值"),
          h("button",{type:"submit",style:S.btnPrimary,disabled:busy || !valid || !changed},busy?"保存中…":confirm?"确认缩减":"保存上限")
        ),
        h("div",{style:{...S.controlRow,gap:"14px"}},
          [["general","普通订阅（每个源）"],["exams","英语考试题"]].map(([key,label])=>
            h("label",{key,style:{flex:"1 1 175px",minWidth:0}},
              h("span",{style:S.fieldLabel},label),
              h("div",{style:S.controlRow},
                h("input",{type:"number",min:0,step:1,inputMode:"numeric","aria-label":label,
                  style:{...S.settingsField,flex:"1 1 80px"},value:values[key],disabled:busy,
                  onChange:e=>change({...values,[key]:e.target.value})}),
                h("span",{style:S.counter},values[key]==="0"?"不限":"篇")
              )
            ))
        ),
        h("div",{style:S.helpText},"每个订阅源按发布时间保留最新文章。书法源按普通订阅上限计算，英语考试题按整个题源计算。0 表示不限。"),
        confirm && h("div",{role:"alert",style:S.prefError},"缩小上限可能移除较早的缓存文章和译文。请再次点击确认。"),
        message && h("div",{role:"status",style:S.helpText},message)
      );
    }

    function SourceSettings() {
      const [feeds, setFeeds] = useState(null);
      const [settings,setSettings] = useState(null);
      const [action, setAction] = useState(null);
      const [url, setUrl] = useState("");
      const [note, setNote] = useState("");
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState("");
      const [message, setMessage] = useState("");

      useEffect(() => {
        let active = true;
        call("/feeds?view=sources").then(result => {
          if (active) { setFeeds(result.state.feeds);setSettings(result.state); }
        }).catch(err => { if (active) setError(messageOf(err)); });
        return () => { active = false; };
      }, []);

      function begin(type, feed) {
        setError("");
        setMessage("");
        setUrl("");
        setNote(type === "edit" ? sourceNote(feed) : "");
        setAction(type ? { type, id: feed?.id, fallback: type === "edit" ? sourceNote({ ...feed, note: "" }) : "" } : null);
      }

      async function submit(event) {
        event.preventDefault();
        if (busy || !action) return;
        const { type, id } = action;
        setBusy(true);
        setError("");
        try {
          const query = id ? "?id=" + encodeURIComponent(id) : "";
          const request = type === "add" ? { method: "POST", body: { url: url.trim(), note } }
            : type === "edit" ? { method: "PATCH", body: { note: note.trim() === action.fallback ? "" : note } } : { method: "DELETE" };
          const result = await call("/feeds" + query, request);
          if (result.removed) throw new Error("未识别到 RSS 或 Atom 内容，请检查订阅地址。");
          setFeeds(result.state.feeds);
          for (const update of feedListeners) update(result);
          begin(null);
          if (result.state.warning) setError(result.state.warning);
          else if (type === "add") {
            const source = result.state.feeds.find(f => f.id === result.feedId);
            if (!result.created) setMessage("已订阅该来源，如需更改注释，请在列表中编辑。");
            else if (result.outcome?.ok === false) setMessage("已添加订阅，暂时无法获取文章，请稍后刷新。");
            else setMessage("已添加「" + (source?.title || url) + "」");
          }
        } catch (err) {
          setError(messageOf(err));
        } finally {
          setBusy(false);
        }
      }

      function form(feed) {
        const remove = action.type === "remove";
        const add = action.type === "add";
        return h("form", { onSubmit: submit, style: S.sourceForm,
          onKeyDown: e => {
            if (e.key === "Escape") { e.stopPropagation(); if (!busy) begin(null); }
          } },
          add && h("input", { type: "url", autoFocus: true, required: true, "aria-label": "订阅地址",
            placeholder: "RSS 或 Atom 订阅地址", value: url, disabled: busy, style: S.settingsField,
            onChange: e => setUrl(e.target.value) }),
          !add && !remove && h("div", { style: { ...S.counter, overflowWrap: "anywhere" } }, feed.url),
          remove ? h("div", { style: S.counter }, "取消订阅将同时移除此来源的缓存文章和译文。")
            : h("input", { autoFocus: !add, "aria-label": "订阅注释", maxLength: 120, style: S.settingsField,
              placeholder: add ? "注释（选填）" : "留空使用默认注释", disabled: busy, value: note,
              onChange: e => setNote(e.target.value) }),
          error && h("div", { role: "alert", style: S.prefError }, error),
          h("div", { style: S.controlRow },
            !add && !remove && h(Button, { variant: "ghost", disabled: busy || note === action.fallback,
              onClick: () => setNote(action.fallback) }, "恢复默认注释"),
            h("span", { style: S.spacer }),
            h(Button, { disabled: busy, onClick: () => begin(null) }, remove ? "保留" : "取消"),
            h("button", { type: "submit", disabled: busy || (add && !url.trim()),
              style: { ...S.btnPrimary, ...(remove ? { background: COLOR.danger, borderColor: COLOR.danger } : {}) } },
              busy ? "处理中…" : remove ? "确认取消订阅" : add ? "订阅" : "保存注释")
          )
        );
      }

      return h("section", { style: { marginTop: "24px" } },
        settings?.limits && h(RetentionSettings,{state:settings,onSaved:result=>{
          setSettings(result.state); setFeeds(result.state.feeds);
          for (const update of feedListeners) update(result);
        }}),
        h("div", { style: { ...S.controlRow, margin:"22px 0 10px" } },
          h("span", { style: S.settingsBlockTitle }, "订阅源"),
          feeds && h("span", { style: S.counter }, String(feeds.length)),
          h("span", { style: S.spacer }),
          action?.type !== "add" && h(Button, { variant: "primary", disabled: busy || !feeds,
            onClick: () => begin("add") }, "添加订阅")
        ),
        action?.type === "add" && form(),
        !action && error && h("div", { role: "alert", style: S.prefError }, error),
        message && h("div", { role: "status", style: S.helpText }, message),
        !feeds && !error && h("div", { style: S.counter }, "正在读取订阅源…"),
        feeds?.length === 0 && !action && h("div", { style: S.counter }, "还没有订阅源。添加订阅后即可在 RSS 阅读器中查看文章。"),
        feeds?.map(feed => h("div", { key: feed.id, className: "rss-setting-source", style: S.sourceRow },
          h("div", { style: { ...S.controlRow, flexWrap: "nowrap", gap: "6px" } },
            h("span", { style: S.sourceName, title: feed.title }, feed.title),
            h(Button, { variant: "ghost", disabled: busy, style: S.sourceAction,
              onClick: () => begin("edit", feed) }, "编辑注释"),
            h(Button, { variant: "ghost", disabled: busy, style: S.sourceAction,
              onClick: () => begin("remove", feed) }, "取消订阅")
          ),
          h("small", { style: S.sourceNote }, sourceNote(feed)),
          action?.id === feed.id && form(feed)
        ))
      );
    }

    // Per-device display preferences belong to this reader. Until customized,
    // keep following the typography exported by the host reading-mode plugin.
    const displayKey = "dsh-rss-reader-user/display-v1";
    const displayFields = [
      { key: "width", label: "正文宽度", min: 480, max: 1600, step: 20, initial: 820 },
      { key: "size", label: "字体大小", min: 12, max: 32, step: 1, initial: 17 },
      { key: "line", label: "行间距", min: 1.2, max: 2.6, step: 0.1, initial: 1.7 },
      { key: "gap", label: "段落间距", min: 0, max: 40, step: 1, initial: 16 }
    ];
    const displayListeners = new Set();

    function normalizeDisplay(values) {
      const result = {};
      for (const field of displayFields) {
        const { key, min, max, step, initial } = field;
        const value = Number.isFinite(values?.[key]) ? values[key] : initial;
        result[key] = Number(Math.max(min, Math.min(max, Math.round(value / step) * step)).toFixed(1));
      }
      return result;
    }

    function hostDisplay() {
      const vars = typeof document !== "undefined" ? document.documentElement?.style : null;
      const read = key => parseFloat(vars?.getPropertyValue("--ds-reader-" + key));
      const size = read("size");
      return normalizeDisplay({ width: read("width"), size, line: read("line") / size, gap: read("gap") });
    }

    function readDisplay() {
      try {
        const values = JSON.parse(window.localStorage.getItem(displayKey));
        return values && typeof values === "object" ? normalizeDisplay(values) : null;
      } catch { return null; }
    }

    function useDisplay() {
      const [layout, setLayout] = useState(readDisplay);
      useEffect(() => {
        const sync = event => {
          if (event.key === displayKey || event.key === null) setLayout(readDisplay());
        };
        displayListeners.add(setLayout);
        if (typeof window !== "undefined") window.addEventListener("storage", sync);
        return () => {
          displayListeners.delete(setLayout);
          if (typeof window !== "undefined") window.removeEventListener("storage", sync);
        };
      }, []);
      return layout;
    }

    function displayStyle(layout) {
      return {
        maxWidth: layout?.width ?? "var(--ds-reader-width, 820px)",
        fontSize: layout?.size ?? "var(--ds-reader-size, 17px)",
        lineHeight: layout?.line ?? "var(--ds-reader-line, 1.7)",
        fontFamily: "var(--ds-reader-font, inherit)",
        "--rss-gap": layout ? layout.gap + "px" : "var(--ds-reader-gap, 16px)"
      };
    }

    function DisplaySettings() {
      const saved = useDisplay();
      const layout = saved || hostDisplay();
      const [error, setError] = useState("");
      function change(next) {
        try {
          if (next) window.localStorage.setItem(displayKey, JSON.stringify(next));
          else window.localStorage.removeItem(displayKey);
          setError("");
        } catch {
          setError("无法保存到本机，本次调整仅在当前页面生效。");
        }
        for (const update of displayListeners) update(next);
      }
      return h("section", { className: "rss-display", style: { marginTop: "24px" } },
        h("div", { style: S.controlRow },
          h("span", { style: S.settingsBlockTitle }, "阅读显示"),
          h("span", { style: S.spacer }),
          h(Button, { variant: "ghost", disabled: !saved, onClick: () => change(null) }, "恢复默认")
        ),
        h("div", { style: { margin: "9px 0 12px" } },
          displayFields.map(({ key, label, min, max, step }) => {
            const value = layout[key];
            const text = key === "line" ? value.toFixed(1) + " 倍" : value + " px";
            return h("label", { key, style: { display: "grid", gridTemplateColumns: "5em minmax(0,1fr) 5em",
              alignItems: "center", gap: "12px", minHeight: "34px", fontSize: "13px", color: COLOR.text } },
              h("span", null, label),
              h("input", { type: "range", min, max, step, value, "aria-label": label, "aria-valuetext": text,
                style: { margin: 0, width: "100%", minWidth: 0, accentColor: COLOR.accent, cursor: "pointer" },
                onChange: e => change(normalizeDisplay({ ...layout, [key]: Number(e.target.value) })) }),
              h("output", { style: { ...S.counter, textAlign: "right", fontVariantNumeric: "tabular-nums" } }, text)
            );
          })
        ),
        h("div", { style: { background: COLOR.bg, color: COLOR.text, border: "1px solid " + COLOR.border,
          borderRadius: "10px", padding: "12px 16px", overflowWrap: "anywhere" } },
          h("div", { className: "rss-display-preview", style: { ...displayStyle(saved), margin: "0 auto" } },
            h("div", null, "The first light of day fell across the river."),
            h("div", { style: { marginTop: "var(--rss-gap)" } }, "清晨的第一缕阳光洒在河面上。")
          )
        ),
        h("div", { style: S.helpText }, "仅用于 RSS 原文和译文。正文宽度不超过阅读窗口。"),
        error && h("div", { role: "alert", style: S.prefError }, error)
      );
    }

    function RssSettingsSection() {
      return h("div", { className: "rss-settings", style: S.settingsSection },
        h("style", null, `
          .rss-settings :is(input,select,button):focus-visible { outline:2px solid ${COLOR.accent} !important; outline-offset:1px }
          .rss-settings button:disabled { opacity:.55; cursor:default !important }
          .rss-settings button:not(:disabled):hover { filter:brightness(1.1) }
          .rss-settings .rss-setting-source > div > button:not(:disabled):hover { color:${COLOR.text} !important; background:${COLOR.layer2} !important }
        `),
        h(ModelSettings),
        h(DisplaySettings),
        h(SourceSettings)
      );
    }

    const externalLink = (link) => /^https?:\/\//i.test(link ?? "") ? link : "";
    const articleBody = item => [item?.markdown, item?.content, item?.summaryMarkdown, item?.summary]
      .find(value => typeof value === "string" && value.trim()) ?? "";

    async function siteRequest(feedId, action, params = {}, options = {}) {
      const query = new URLSearchParams({ feedId, action, ...params });
      const data = await call("/information?" + query, { ...options, headers: { "x-rss-information": "1" } });
      return data.result;
    }

    const writingField = { ...S.settingsField, resize: "vertical", font: "inherit", lineHeight: 1.65 };

    function Comments({ feedId, itemId }) {
      const [items, setItems] = useState(null);
      const [draft, setDraft] = useState("");
      const [sending, setSending] = useState(false);
      const [readError, setReadError] = useState("");
      const [sendError, setSendError] = useState("");
      const pending = useRef(null);
      useEffect(() => {
        if (sending) return;
        let active = true, reading = false;
        async function load() {
          if (reading || document.hidden) return;
          reading = true;
          try {
            const result = await siteRequest(feedId, "comments", { itemId });
            if (!Array.isArray(result.items)) throw new Error("无法读取评论。");
            if (active) { setItems(result.items); setReadError(""); }
          } catch (err) {
            if (active) setReadError(messageOf(err));
          } finally { reading = false; }
        }
        void load();
        const timer = setInterval(load, 10000);
        document.addEventListener("visibilitychange", load);
        return () => {
          active = false;
          clearInterval(timer);
          document.removeEventListener("visibilitychange", load);
        };
      }, [feedId, itemId, sending]);
      async function send() {
        if (!draft.trim() || sending) return;
        setSending(true);
        setSendError("");
        try {
          pending.current ??= { request_id: crypto.randomUUID(), body: draft.trim() };
          const { comment } = await siteRequest(feedId, "comments", { itemId }, { method: "POST", body: pending.current });
          if (!comment?.id) throw new Error("评论未确认，请重试。");
          setItems(old => old?.some(c => c.id === comment.id) ? old : [...(old || []), comment]);
          pending.current = null;
          setDraft("");
        } catch (err) { setSendError(messageOf(err)); }
        finally { setSending(false); }
      }
      return h("section", { className: "rss-comments", "aria-label": "评论" },
        items?.map(c => h("div", { key: c.id, className: "rss-comment", style: S.sourceRow },
          h("time", { dateTime: c.created_at, style: S.counter }, c.published_at),
          h("div", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, c.body))),
        readError && h("p", { style: S.prefError, role: "status" }, readError),
        h("textarea", { "aria-label": "写评论", placeholder: "写评论…", rows: 3, maxLength: 5000,
          disabled: sending, value: draft, style: writingField, onChange: e => {
            pending.current = null; setDraft(e.target.value); setSendError("");
          } }),
        h("div", { style: { ...S.controlRow, marginTop: 8 } },
          sendError && h("span", { role: "alert", style: S.prefError }, sendError),
          h("span", { style: S.spacer }),
          h(Button, { onClick: send, variant: "primary", disabled: sending || !draft.trim() },
            sending ? "发送中…" : "发表评论")));
    }

    function UploadPreview({ file, remove, disabled }) {
      const [url, setUrl] = useState("");
      useEffect(() => {
        const preview = URL.createObjectURL(file);
        setUrl(preview);
        return () => URL.revokeObjectURL(preview);
      }, [file]);
      return h("div", { style: S.controlRow },
        url && h("img", { src: url, alt: file.name, style: { width: 50, height: 50, borderRadius: 6, objectFit: "cover" } }),
        h("span", { style: { flex: 1, overflowWrap: "anywhere" } }, file.name),
        h(Button, { onClick: remove, title: "移除 " + file.name, disabled }, "移除"));
    }

    function Composer({ feedId, close, published }) {
      const dialog = useRef(null), picker = useRef(null), pending = useRef(null);
      const [author, setAuthor] = useState(""), [text, setText] = useState("");
      const [files, setFiles] = useState([]);
      const [progress, setProgress] = useState(""), [error, setError] = useState("");
      const busy = !!progress;
      useEffect(() => {
        const node = dialog.current;
        node.showModal();
        return () => node.close();
      }, []);
      function changed() { pending.current = null; setError(""); }
      function addFiles(e) {
        const next = [...files];
        const selected = Array.from(e.target.files);
        e.target.value = "";
        for (const file of selected) {
          if (!/\.(png|jpe?g|webp)$/i.test(file.name) || !file.size || file.size > 256 * 1024 * 1024) {
            return setError("请选择不超过 256 MB 的 JPG、PNG 或 WebP 图片。");
          }
          if (next.some(f => f.name.toLowerCase() === file.name.toLowerCase())) return setError("图片重名，请先改名。");
          next.push(file);
        }
        if (next.length > 20 || next.reduce((n, f) => n + f.size, 0) > 2 * 1024 ** 3) {
          return setError("最多上传 20 张图片，总大小不超过 2 GiB。");
        }
        changed();
        setFiles(next);
      }
      async function publish() {
        if (busy || !text.trim()) return;
        setError("");
        setProgress("准备发布…");
        try {
          pending.current ??= crypto.randomUUID();
          const images = [];
          for (const file of files) {
            setProgress("校验图片 " + (images.length + 1) + " / " + files.length);
            const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
            const sha256 = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
            images.push({ name: file.name, size: file.size, sha256 });
          }
          const session = await siteRequest(feedId, "submit", {}, { method: "POST",
            body: { author: author.trim(), body: text, images, request_id: pending.current } });
          const size = session.chunk_size;
          if (!session.id || session.files?.length !== files.length || !Number.isInteger(size) || size < 1 || size > 8388608) {
            throw new Error("投稿信息不完整，请重试。");
          }
          for (const [i, remote] of session.files.entries()) {
            const file = files[i];
            if (remote.sha256 !== images[i].sha256) throw new Error("图片校验不一致，请重试。");
            for (let index = 0; index * size < file.size && session.status !== "published"; index++) {
              if (remote.uploaded_parts?.includes(index)) continue;
              setProgress("上传图片 " + (i + 1) + " / " + files.length + " · " + (index + 1) + " / " + Math.ceil(file.size / size));
              await siteRequest(feedId, "part", { submission: session.id, file: remote.id, index },
                { method: "PUT", part: file.slice(index * size, (index + 1) * size) });
            }
          }
          setProgress("发布中…");
          const result = await siteRequest(feedId, "publish", { submission: session.id }, { method: "POST" });
          if (!result.published) throw new Error("发布结果未确认，请重试。");
          published(result);
        } catch (err) {
          setError(messageOf(err));
          setProgress("");
        }
      }
      return h("dialog", { className: "rss-compose", ref: dialog, "aria-label": "发布图文",
        onCancel: e => { e.preventDefault(); if (!busy) close(); } },
        h("div", { style: { display: "grid", gap: 14, minWidth: 0 } },
          h("h2", null, "发布到 Information"),
          h("input", { "aria-label": "作者名称", placeholder: "作者名称（选填）", value: author,
            style: writingField, disabled: busy, maxLength: 80, onChange: e => { changed(); setAuthor(e.target.value); } }),
          h("textarea", { "aria-label": "图文内容", rows: 10, value: text, style: writingField, maxLength: 200000,
            disabled: busy, placeholder: "首行写标题，下一行开始写正文。支持 Markdown。",
            onChange: e => { changed(); setText(e.target.value); } }),
          h("input", { type: "file", ref: picker, hidden: true, multiple: true, accept: "image/png,image/jpeg,image/webp",
            "aria-label": "上传图片", disabled: busy, onChange: addFiles }),
          files.map(file => h(UploadPreview, { key: file.name, file, disabled: busy,
            remove: () => { changed(); setFiles(files.filter(f => f !== file)); } })),
          error && h("div", { role: "alert", style: S.prefError }, error),
          h("div", { style: S.controlRow },
            h(Button, { disabled: busy || files.length >= 20, onClick: () => picker.current.click() }, "添加图片"),
            h("span", { style: { ...S.spacer, ...S.counter }, role: "status" }, progress),
            h(Button, { disabled: busy, onClick: close }, "取消"),
            h(Button, { variant: "primary", disabled: busy || !text.trim(), onClick: publish }, "公开发布"))));
    }

    // Keep the jump inside the reader, including when the main DSH view is split.
    function jumpTarget(scroller) {
      const comment = scroller.querySelector(".rss-comment");
      const bottom = scroller.scrollHeight - scroller.clientHeight;
      const top = comment
        ? Math.min(bottom, scroller.scrollTop + comment.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12)
        : bottom;
      return { top, label: comment ? "跳到评论区" : "滚动到底部" };
    }

    function JumpDown({ pane }) {
      const [label, setLabel] = useState("");
      useEffect(() => {
        const scroller = pane.current;
        if (!scroller) return;
        function update() {
          const { top, label } = jumpTarget(scroller);
          setLabel(top > scroller.scrollTop + 2 ? label : "");
        }
        // Full text, images, comments and reading settings can change the height
        // without scrolling the pane or resizing the window.
        const observer = new ResizeObserver(update);
        observer.observe(scroller);
        observer.observe(scroller.firstElementChild);
        scroller.addEventListener("scroll", update, { passive: true });
        update();
        return () => {
          observer.disconnect();
          scroller.removeEventListener("scroll", update);
        };
      }, [pane]);
      if (!label) return null;
      return h("button", { type: "button", className: "rss-jump-down", title: label, "aria-label": label,
        onClick: () => {
          const scroller = pane.current;
          const { top } = jumpTarget(scroller);
          if (top > scroller.scrollTop) scroller.scrollTo({ top,
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
        } },
        h("svg", { width: 16, height: 16, viewBox: "1 1 14 14", "aria-hidden": true, fill: "none" },
          h("path", { d: "M4 6L7.293 9.293Q8 10 8.707 9.293L12 6", stroke: "currentColor", strokeWidth: 1.05 })));
    }

    function Article({ feed, item, onBack }) {
      const [body, setBody] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState("");
      const [info, setInfo] = useState(null);
      const [target, setTarget] = useState("");
      const [translated, setTranslated] = useState(false);
      const [busy, setBusy] = useState(false);
      const [image, setImage] = useState(null);
      const layout = useDisplay();
      const closeImage = React.useCallback(() => setImage(null), []);
      const pane = useRef(null);
      const itemId = item.id || item.link;
      const feedId = feed.id;

      useEffect(() => {
        const changed = active => {
          setInfo(current => current && { targets: current.targets, defaultTarget: current.defaultTarget, ...active });
          if (active.available) setError("");
        };
        modelListeners.add(changed);
        return () => modelListeners.delete(changed);
      }, []);

      useEffect(() => {
        let active = true;
        const path = "/item?feedId=" + encodeURIComponent(feedId) + "&itemId=" + encodeURIComponent(itemId);
        // Display the feed immediately. Only translate once the publisher
        // lookup has settled, so a summary and a full article cannot race.
        async function open() {
          try {
            const data = await call(path);
            if (!active) return;
            setBody(data.item);
            setInfo(data.translationInfo);
            setTarget(data.translationInfo?.defaultTarget || "zh-CN");
            if (data.canExpand) {
              const page = await call(path + "&full=auto").catch(() => null);
              if (active && page?.item) setBody(page.item);
            }
          } catch (err) {
            if (active) setError(messageOf(err));
          } finally {
            if (active) setLoading(false);
          }
        }
        void open();
        return () => { active = false; };
      }, [feedId, itemId]);

      const cached = body?.translation?.target === target ? body.translation : null;
      const shown = translated && cached ? cached : (body ?? item);
      const href = externalLink(body?.link ?? (feed.information ? "" : item.link));
      const text = body ? articleBody(shown) : "";
      const unavailable = info?.available === false && !cached;
      const languages = Object.keys(info?.targets || {});
      if (target && !languages.includes(target)) languages.unshift(target);

      async function toggle() {
        if (busy || loading || !body || !target) return;
        setError("");
        if (translated || cached) {
          setTranslated(!translated);
          return;
        }
        setBusy(true);
        try {
          const result = await call("/translate", { method: "POST", body: { feedId, itemId, target } });
          if (!result.translation) throw new Error("没有收到译文，请重试。");
          setBody(current => ({ ...current, translation: result.translation }));
          setTranslated(true);
        } catch (err) {
          setError(messageOf(err));
        } finally {
          setBusy(false);
        }
      }

      useEffect(() => { if (pane.current) pane.current.scrollTop = 0; }, [translated]);
      return h(React.Fragment, null,
        h("div", { style: S.header },
          h(Button, { onClick: onBack }, "← 返回列表"),
          h("span", { style: S.spacer }),
          !body?.pages && languages.length > 1 && h("select", {
            "aria-label": "翻译语言", value: target, disabled: busy,
            style: { ...S.input, flex: "0 1 auto", minWidth: 0, maxWidth: "36%" },
            onChange: e => { setTarget(e.target.value); setTranslated(false); setError(""); }
          }, languages.map(code => h("option", { key: code, value: code }, targetLabel(code)))),
          body?.pages ? h("span",{style:S.counter},"扫描原卷 · 点击图片可放大") : h(Button, {
            variant: translated ? undefined : "primary",
            disabled: !target || loading || busy || !body || unavailable,
            onClick: toggle
          }, busy ? "翻译中…" : translated ? "原文" : cached ? "译文" : "翻译")
        ),
        h("div", { id: "rss-reader-user-detail", ref: pane, className: "rss-scroll" },
          h("article", { className: "rss-article", style: displayStyle(layout) },
            h("h1", { className: "rss-article-title" }, shown.title || item.title || "无标题"),
            h("div", { className: "rss-byline" },
              h("span", null, feed.title),
              item.author && h("span", null, item.author),
              item.date && !item.examKey && h("time", null, formatFull(item.date)),
              href && h("a", { href, target: "_blank", rel: "noopener noreferrer", style: S.mdLink }, "查看原网页 ↗")
            ),
            (error || unavailable) && h("p", { role: "alert", style: S.prefError },
              error || info.reason || "当前无法翻译，请检查 RSS 阅读器的翻译模型。"),
            loading && h("p", { role: "status", style: S.counter }, body ? "正在获取全文…" : "正在读取文章…"),
            text ? h("div", { className: "rss-prose" }, h(Markdown, { markdown: text, onOpenImage: setImage }))
              : !loading && body && !translated && !body.offline && h("p", { style: S.counter }, href ? "此订阅仅提供标题，可查看原网页。" : "此订阅仅提供标题。"),
            body?.pages > 0 && h("div",{className:"rss-exam-pages"},Array.from({length:body.pages},(_,i)=>
              h(MarkdownImage,{key:i,onOpen:setImage,image:{page:true,alt:"第 "+(i+1)+" 页",
                url:API+"/item?feedId="+encodeURIComponent(feedId)+"&itemId="+encodeURIComponent(itemId)+"&page="+(i+1)}}))),
            feed.information && body && (body.offline
              ? h("p", { role: "status", style: S.counter }, body.offline + (text ? " · 当前显示缓存内容" : " · 正文尚未缓存"))
              : h(Comments, { feedId, itemId }))
          )
        ),
        h(JumpDown, { pane }),
        image && h(Lightbox, { image, onClose: closeImage })
      );
    }

    // Match the channel URL because titles can change or be as vague as "Everything".
    const sourceNotes = {
      "rss.nytimes.com/services/xml/rss/nyt/HomePage.xml": "《纽约时报》首页要闻，涵盖美国政治、国际新闻和社会热点。",
      "rss.nytimes.com/services/xml/rss/nyt/World.xml": "《纽约时报》国际版，报道各国政局、地区冲突和社会变迁。",
      "rss.nytimes.com/services/xml/rss/nyt/Business.xml": "《纽约时报》商业版，关注企业动向、金融市场和消费趋势。",
      "feeds.a.dj.com/rss/RSSWorldNews.xml": "《华尔街日报》国际新闻，关注地缘政治、贸易与全球经济。",
      "theatlantic.com/feed/all": "《大西洋月刊》关于美国政治、社会与文化的深度报道和评论。",
      "newyorker.com/feed/everything": "《纽约客》全站文章，涵盖人物特写、文化评论、小说和漫画。",
      "feeds.bbci.co.uk/news/world/rss.xml": "英国广播公司的国际新闻，追踪各地突发事件和后续进展。",
      "theguardian.com/world/rss": "《卫报》国际新闻，关注各国时事、人权和环境议题。",
      "ft.com/rss/home": "《金融时报》国际版要闻，聚焦全球经济、金融市场与企业动态。",
      "wired.com/feed/rss": "《连线》杂志的科技报道，涵盖人工智能、网络安全和数码产品评测。",
      "technologyreview.com/feed": "《麻省理工科技评论》解读人工智能、生物技术和能源领域的新进展。",
      "aljazeera.com/xml/rss/all.xml": "半岛电视台的国际新闻，重点关注中东局势和地区冲突。",
      "thisiscolossal.com/feed": "介绍世界各地的视觉艺术作品，包括插画、摄影、雕塑和手工艺。",
      "hyperallergic.com/rss": "艺术界新闻与评论，关注博物馆、展览和文化争议。",
      "juliet-artmagazine.com/en/feed": "当代艺术杂志英文版，刊登艺术家访谈、展览报道和作品评论。",
      "dsh://rss/english-exams": "四六级、考研英语和专四专八历年真题，另有雅思、托福写作练习。可按考试类别和年份筛选。"
    };

    function sourceNote(feed) {
      if (feed.note) return feed.note;
      const description = feed.description?.trim();
      try {
        const url = new URL(feed.url);
        const host = url.hostname.replace(/^www\./, "");
        const key = (url.protocol === "dsh:" ? "dsh://" : "") + host + url.pathname.replace(/\/+$/, "");
        if (sourceNotes[key]) return sourceNotes[key];
        if (!description || description === feed.title || /^channel description$/i.test(description)) {
          return "来自 " + host + " 的最新文章";
        }
      } catch { /* Older subscriptions can have an incomplete URL. */ }
      return description || "";
    }

    const examNames = {cet4:"四级",cet6:"六级",one:"考研英语一",two:"考研英语二",kao:"考研英语（分卷前）",
      tem4:"专四",tem8:"专八",ielts:"雅思练习",toefl:"托福练习"};

    function ExamFilters({ feed, track, year, change, count }) {
      const items = feed.items || [];
      const keys = new Set(items.map(i=>i.examKey));
      const years = [...new Set(items.filter(i=>!track || i.examKey===track).map(i=>i.examYear).filter(Boolean))].sort((a,b)=>b-a);
      const style = {...S.input,flex:"0 1 auto",minWidth:0,maxWidth:"100%"};
      return h("div",{className:"rss-exam-filters",style:{...S.controlRow,marginTop:"12px"}},
        h("select",{"aria-label":"考试类别",style,value:track,onChange:e=>change(e.target.value,"")},
          h("option",{value:""},"全部考试"),
          Object.entries(examNames).filter(([v])=>keys.has(v)).map(([v,name])=>h("option",{key:v,value:v},name))),
        years.length>0 && h("select",{"aria-label":"真题年份",style,value:year,onChange:e=>change(track,e.target.value)},
          h("option",{value:""},"全部年份"),years.map(y=>h("option",{key:y,value:y},y+" 年"))),
        h("span",{style:S.counter},"共 "+count+" 篇")
      );
    }

    function searchText(text) {
      return text.normalize("NFKC").toLowerCase();
    }

    function searchStories(rows, query, includeSource) {
      if (!query.trim()) return rows;
      const terms = searchText(query.trim()).split(/\s+/);
      return rows.filter(({ item, feed }) => {
        const text = searchText([item.title, item.summary, item.author,
          includeSource ? feed.title : "", examNames[item.examKey], item.examYear].join(" "));
        return terms.every(term => text.includes(term));
      });
    }

    function StorySearch({ query, change, count, all }) {
      const field = useRef(null);
      function clear() {
        change("");
        field.current?.focus();
      }
      return h("div", { className: "rss-search", role: "search" },
        h("svg", { width: 17, height: 17, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
          strokeWidth: 1.8, strokeLinecap: "round", "aria-hidden": true },
          h("circle", { cx: 10.5, cy: 10.5, r: 7.25 }), h("path", { d: "M16 16l5 5" })),
        h("input", { ref: field, type: "search", value: query, "aria-label": "搜索文章", autoComplete: "off",
          placeholder: all ? "搜索标题、摘要、作者或订阅源" : "搜索标题、摘要或作者",
          onChange: e => change(e.target.value),
          onKeyDown: e => {
            if (e.key === "Escape" && query && !e.nativeEvent?.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              clear();
            }
          }
        }),
        count != null && h("span", { role: "status", style: S.counter }, query.trim() ? count + " 篇" : ""),
        query && h("button", { type: "button", onClick: clear, "aria-label": "清空搜索", title: "清空搜索" },
          h("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
            strokeWidth: 2, strokeLinecap: "round", "aria-hidden": true }, h("path", { d: "M6 6l12 12M6 18L18 6" })))
      );
    }

    function SiteControls({ feed, hidden, busy, changed, compose }) {
      const [attempt, retry] = useState(0);
      const [checking, setChecking] = useState(false);
      const [problem, setProblem] = useState("");
      useEffect(() => {
        if (hidden || busy) return;
        let active = true, running = false, timer;
        async function check() {
          if (!active || running || document.hidden) return;
          running = true;
          clearTimeout(timer);
          setChecking(true);
          try {
            const result = await siteRequest(feed.id, "status");
            if (active) { setProblem(""); changed(result.state); }
          } catch (err) {
            if (active) setProblem(messageOf(err));
          } finally {
            running = false;
            if (active) {
              setChecking(false);
              timer = setTimeout(check, 60000);
            }
          }
        }
        void check();
        document.addEventListener("visibilitychange", check);
        return () => {
          active = false;
          clearTimeout(timer);
          document.removeEventListener("visibilitychange", check);
        };
      }, [feed.id, hidden, busy, attempt]);
      const url = !problem && feed.site?.url;
      const label = problem || feed.site?.message || "正在获取网站…";
      return h("div", { className: "rss-site-controls", style: S.controlRow },
        h("span", { className: "rss-site-dot", "aria-hidden": true,
          style: { background: url ? "#29a56b" : checking ? "#d89429" : COLOR.faint } }),
        h("span", { role: "status" }, url
          ? h("a", { href: url, title: url, target: "_blank", rel: "noopener noreferrer",
              style: { ...S.mdLink, fontWeight: 500 } }, "网站已开启 ↗")
          : label),
        h("span", { style: S.spacer }),
        h(Button, { disabled: checking || busy, onClick: () => retry(n => n + 1),
          title: "从 GitHub README 获取最新网址并更新文章" }, checking ? "获取中…" : "获取网站"),
        h(Button, { variant: "primary", disabled: !url || busy, onClick: compose }, "发布图文"));
    }

    function FeedList({ onOpen, hidden }) {
      const [data, setData] = useState(null);
      const [selected, setSelected] = useState("");
      const [composing, setComposing] = useState(false);
      const [notice, setNotice] = useState("");
      const revision = useRef(0);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState("");
      const list = useRef(null);
      const [query, setQuery] = useState("");
      const feeds = data?.state.feeds ?? [];
      const feed = feeds.find(f => f.id === selected);
      const exams = feed?.url === "dsh://rss/english-exams";
      const [track,setTrack] = useState(""), [year,setYear] = useState("");
      useEffect(() => {
        if (!exams || (!track && !year)) return;
        const group = feed.items.filter(i => !track || i.examKey === track);
        if (!group.length) setTrack("");
        if (year && !group.some(i => String(i.examYear) === year)) setYear("");
      }, [feed, exams, track, year]);
      const sorted = useMemo(() => (feed ? [feed] : feeds)
        .flatMap(f => (f.items ?? []).map(item => ({ feed: f, item, time: Date.parse(item.date) || 0 })))
        .filter(({item})=>!exams || ((!track || item.examKey===track) && (!year || String(item.examYear)===year)))
        .sort((a, b) => b.time - a.time), [feed, feeds, exams, track, year]);
      const rows = useMemo(() => searchStories(sorted, query, !feed), [sorted, query, feed]);
      useEffect(() => { if (list.current) list.current.scrollTop = 0; }, [query]);

      useEffect(() => {
        function updated(result) {
          revision.current++;
          const exists = id => result.state.feeds.some(source => source.id === id);
          setData(result);
          setError("");
          setSelected(id => exists(id) ? id : "");
          onOpen(current => {
            if (!current) return null;
            const source = result.state.feeds.find(f => f.id === current.feed.id);
            const key = itemKeyOf(current.feed.id, current.item);
            return source?.items?.some(item => itemKeyOf(source.id, item) === key) ? current : null;
          });
        }
        feedListeners.add(updated);
        return () => feedListeners.delete(updated);
      }, [onOpen]);

      useEffect(() => {
        if (hidden || busy) return;
        let active = true;
        let timer;
        async function read() {
          let delay = 60000;
          try {
            const version = revision.current;
            const snapshot = await call("/feeds");
            if (!active || version !== revision.current) return;
            setData(snapshot);
            if (snapshot.refreshing) delay = 2000;
          } catch (err) {
            if (active) setError(messageOf(err));
          } finally {
            if (active) timer = setTimeout(read, delay);
          }
        }
        if (data === null) void read();
        else timer = setTimeout(read, data.refreshing ? 2000 : 60000);
        return () => { active = false; clearTimeout(timer); };
      }, [hidden, busy]);

      function select(id) {
        setNotice("");
        setComposing(false);
        setSelected(id);
        setQuery("");
        setTrack("");setYear("");
        setError("");
        if (list.current) list.current.scrollTop = 0;
      }

      async function refresh() {
        if (busy) return;
        const version = revision.current;
        setBusy(true);
        setError("");
        try {
          const result = await call("/refresh", { method: "POST", body: { ids: feed ? [feed.id] : undefined } });
          if (version !== revision.current) return;
          setData(result);
          if (result.summary?.failed && !feed?.information) setError(result.summary.failed + " 个订阅源刷新失败，已保留原有文章。");
        } catch (err) {
          setError(messageOf(err));
        } finally {
          setBusy(false);
        }
      }

      return h("div", { style: { ...S.root, display: hidden ? "none" : "flex" } },
        h("div", { style: S.header },
          h(RssGlyph, { size: 17 }), h("span", { style: S.title }, "RSS"),
          h("select", { className: "rss-source", value: feed?.id ?? "",
            "aria-label": "订阅源", disabled: busy, style: { ...S.input, flex: "0 1 auto", maxWidth: "40%" },
            onChange: e => select(e.target.value)
          }, h("option", { value: "" }, "全部订阅"), feeds.map(f => h("option", { key: f.id, value: f.id }, f.title || f.url))),
          h("span", { style: S.spacer }),
          h(Button, { disabled: busy || data?.refreshing, onClick: () => void refresh() },
            data?.refreshing || busy ? "更新中…" : "刷新")
        ),
        composing && feed?.information && h(Composer, {
          feedId: feed.id, close: () => setComposing(false), published: result => {
            revision.current++;
            setComposing(false);
            select(feed.id);
            if (result.state) setData({ state: result.state });
            setNotice(result.state ? "已发布到 Information。" : "已发布到 Information，请刷新列表。");
          }
        }),
        notice && h("div", { role: "status", style: { ...S.counter, padding: "8px 16px" } }, notice),
        (error || data?.state.warning) && h("div", { role: "alert", style: { ...S.prefError, padding: "8px 16px" } }, error || data.state.warning),
        h("div", { ref: list, className: "rss-scroll" },
          h("div", { className: "rss-stream" },
            h("div", { className: "rss-list-tools" },
              feed && h("div", { className: "rss-source-heading" },
                h("h2", { className: "rss-feed-title" }, feed.title),
                h("small", { style: S.sourceNote }, sourceNote(feed))),
              feed?.information && h(SiteControls, { key: feed.id, feed, hidden, busy,
                compose: () => { setNotice(""); setComposing(true); },
                changed: state => { revision.current++; setData(old => ({ ...old, state })); } }),
              feeds.length > 0 && h(StorySearch, { query, change: setQuery, count: exams ? null : rows.length, all: !feed }),
              exams && h(ExamFilters,{feed,track,year,count:rows.length,change:(t,y)=>{
                setTrack(t);setYear(y);if(list.current)list.current.scrollTop=0;
              }}),
              feed?.lastError && !feed.information && !error && h("p", { style: S.prefError }, "上次刷新失败，可稍后重试。")
            ),
            rows.length ? rows.map(row => {
              const { item, feed: source } = row;
              return h("button", { className: "rss-story", type: "button",
                key: itemKeyOf(source.id, item), onClick: () => onOpen(row) },
                h("span", { className: "rss-byline" },
                  !feed && h("span", { className: "rss-name" }, source.title),
                  item.examKey ? h("span",null,examNames[item.examKey] || "英语考试题") : h("time", { title: formatFull(item.date) }, formatWhen(item.date))),
                h("strong", null, item.title || "无标题"),
                item.summary && item.summary !== item.title && h("span", { className: "rss-summary" }, item.summary)
              );
            }) : h("p", { style: { ...S.counter, padding: "52px 0", textAlign: "center" } },
              !data ? (error ? "请刷新重试" : "正在载入…") : !feeds.length ? "请在「设置 → RSS 阅读器」中添加订阅。" : query.trim() ? "没有匹配的文章，请换个关键词。" : "暂无文章")
          )
        )
      );
    }

    function RssPanel() {
      const [selected, setSelected] = useState(null);

      const paperSheet = typeof document === "undefined" ? null : document.querySelector?.('link[data-plugin="dsh-reading-mode"]');
      const paper = paperSheet?.href ? "url(" + JSON.stringify(new URL("xuan-paper-light.png", paperSheet.href).href) + ")" : undefined;
      return h("div", { className: "rss-main", style: { ...S.root, width: "100%", "--rss-paper": paper } },
        h("style", null, `
          .rss-main .rss-article { box-sizing:border-box; width:100%; margin:0 auto; padding-block:clamp(18px,4vw,48px) }
          .rss-main .rss-article-title { font-family:inherit; font-size:clamp(1.4em,3vw,2.2em); line-height:1.22; margin:0 0 12px; overflow-wrap:anywhere }
          .rss-main .rss-prose :is(p,li,ul,ol,blockquote,th,td) { font-family:inherit; font-size:inherit; line-height:inherit }
          .rss-main .rss-prose img { max-width:100%; height:auto }
          .rss-lightbox .rss-image-toolbar button:disabled { opacity:.4; cursor:default!important }
          .rss-lightbox .rss-image-toolbar button:not(:disabled):hover { background:rgba(255,255,255,.14)!important }
          .rss-lightbox .rss-image-toolbar :focus-visible { outline:2px solid #fff; outline-offset:1px }
          html[data-ds-paper] #rss-reader-user-detail { background:#faf5ec var(--rss-paper,none) center / cover no-repeat }
          html[data-ds-paper] .rss-prose { color:#322d27!important }
          .rss-main { container-type:inline-size; position:relative }
          .rss-main .rss-jump-down {
            position:absolute; right:clamp(16px,6cqw,64px); bottom:clamp(16px,3cqw,32px); z-index:8;
            display:grid; place-items:center; width:34px; height:34px; padding:0; cursor:pointer;
            color:${COLOR.text}; background:var(--dsw-alias-button-floating-fill,${COLOR.panel});
            border:0; border-radius:50%; --dsw-elevation-stroke-color:${COLOR.borderStrong};
            box-shadow:var(--dsw-elevation-panel,0 0 0 1px ${COLOR.borderStrong},0 2px 8px #0002)
          }
          @media (hover:hover) { .rss-main .rss-jump-down:hover { background:var(--dsw-alias-button-floating-hover,${COLOR.layer2}) } }
          .rss-main .rss-jump-down:focus-visible { outline:2px solid ${COLOR.accent}; outline-offset:2px }
          .rss-main .rss-scroll { min-height:0; flex:1 1 auto; overflow:auto; overscroll-behavior:contain }
          .rss-main .rss-stream { --rss-list-scale:1.15; box-sizing:content-box; max-width:calc(760px * var(--rss-list-scale)); margin:0 auto; padding:18px clamp(18px,4cqw,40px) 48px }
          .rss-main .rss-list-tools { width:calc(100% / var(--rss-list-scale)); margin:0 auto }
          .rss-main .rss-feed-title { margin:0 0 3px; font:inherit; font-size:22px; font-weight:700; line-height:1.32; overflow-wrap:anywhere }
          .rss-main .rss-search { display:flex; align-items:center; gap:9px; min-height:38px; padding:0 11px; border-radius:9px; color:${COLOR.dim}; background:${COLOR.bg}; border:1px solid ${COLOR.borderStrong} }
          .rss-main .rss-source-heading + .rss-search { margin-top:14px }
          .rss-main .rss-site-controls { margin:14px 0; font-size:13px; color:${COLOR.dim} }
          .rss-main .rss-site-dot { width:8px; height:8px; border-radius:50% }
          .rss-main .rss-search:focus-within { border-color:${COLOR.accent}; box-shadow:0 0 0 1px ${COLOR.accent} }
          .rss-main .rss-search input { min-width:0; flex:1; background:transparent; border:0; outline:none; color:${COLOR.text}; padding:8px 0; font:inherit; font-size:14px; line-height:1.5 }
          .rss-main .rss-search input::placeholder { color:${COLOR.faint} }
          .rss-main .rss-search input::-webkit-search-cancel-button { display:none }
          .rss-main .rss-search [role=status]:empty { display:none }
          .rss-main .rss-search button { display:grid; place-items:center; color:inherit; border:0; background:none; padding:5px; margin-right:-5px; border-radius:6px; cursor:pointer }
          .rss-main .rss-search button:hover { background:${COLOR.layer2}; color:${COLOR.text} }
          .rss-main .rss-story { display:block; width:100%; background:none; color:inherit; border:0; border-bottom:1px solid ${COLOR.border}; cursor:pointer; text-align:left; padding:19px 0; font:inherit }
          .rss-main .rss-story strong { display:block; font-size:17px; line-height:1.52; margin-top:5px; font-weight:600; overflow-wrap:anywhere }
          .rss-main .rss-story:hover strong, .rss-main .rss-story:focus-visible strong { color:${COLOR.accent} }
          .rss-main .rss-byline { display:flex; flex-wrap:wrap; align-items:center; gap:6px 14px; font-size:12px; line-height:1.5; color:${COLOR.dim}; overflow-wrap:anywhere }
          .rss-main .rss-name { max-width:72%; overflow:hidden; white-space:nowrap; text-overflow:ellipsis }
          .rss-main .rss-summary { display:block; color:${COLOR.dim}; margin-top:5px; font-size:14px; line-height:1.65; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
          .rss-main select:focus-visible, .rss-main input:not([type=search]):focus-visible { outline:2px solid ${COLOR.accent} !important }
          .rss-main #rss-reader-user-detail { box-sizing:border-box; padding-inline:clamp(18px,5cqw,40px) }
          .rss-main .rss-prose { margin-top:22px; overflow-wrap:anywhere }
          .rss-main .rss-comments { margin-top:32px; font:14px/1.7 system-ui,sans-serif }
          .rss-main .rss-comments textarea { margin-top:12px; display:block }
          .rss-main .rss-compose { width:min(640px,92vw); max-height:86dvh; overflow:auto; box-sizing:border-box; padding:clamp(16px,3vw,26px); color:${COLOR.text}; background:${COLOR.panel}; border:1px solid ${COLOR.border}; border-radius:14px; font:14px/1.6 system-ui,sans-serif; margin:auto }
          .rss-main .rss-compose::backdrop { background:rgba(0,0,0,.5) }
          .rss-main .rss-compose h2 { margin:0 0 4px; font:600 18px/1.45 system-ui,sans-serif }
          .rss-main :is(.rss-comments,.rss-compose) textarea:focus { outline:2px solid ${COLOR.accent} }
          @container (max-width:560px) {
            .rss-main .rss-source { min-width:0!important; max-width:100%!important; width:100%; order:5 }
            .rss-main .rss-story strong { font-size:16px }
            .rss-main .rss-stream { --rss-list-scale:1; padding-top:10px }
          }
        `),
        h(FeedList, { onOpen: setSelected, hidden: !!selected }),
        selected && h(Article, { key: itemKeyOf(selected.feed.id, selected.item), ...selected, onBack: () => setSelected(null) })
      );
    }

    // ── plugin body ───────────────────────────────────────────────────────
    const inject = ["slots"];

    function apply(ctx) {
      ctx.slots.inject("main", () => ctx.slots.register({
        name: "main",
        key: PANEL_KEY
      }, RssPanel));

      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "rss-reader-user",
        // After 通用 (0), 模型 (10) and 插件 (15).
        order: 20,
        label: () => "RSS 阅读器"
      }, RssSettingsSection));
      ctx.slots.inject("settings.section.icon", () => ctx.slots.register({
        name: "settings.section.icon", id: "rss-reader-user", order: 20
      }, RssGlyph));

      ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
        name: "sidebar.panellist", id: PANEL_KEY, order: 50, label: () => "RSS"
      }, RssGlyph));
    }

    exports.RssPanel = RssPanel;
    exports.RssSettingsSection = RssSettingsSection;
    exports.RssGlyph = RssGlyph;
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});
