import test from "node:test";
import assert from "node:assert/strict";
import { parseFeed } from "../lib/feed.js";
import { readPublisher } from "../lib/article.js";

const link = "https://example.org/post/";
const prose = "Independent coverage of the exhibition and its artists. ".repeat(10);

test("Atom XHTML preserves linked figures, captions and responsive image URLs", () => {
  const xml = '<feed><entry><title>Exhibition</title><link href="'+link+'"/><content type="xhtml"><div><figure><a href="large.jpg"><picture><source srcset="a.jpg 400w, b.jpg 1200w"/><img alt="Gallery" src="tiny.jpg"/></picture></a><figcaption>Photographer credit</figcaption></figure></div></content></entry></feed>';
  const { markdown } = parseFeed(xml).items[0];
  assert.match(markdown, /!\[Gallery\]\(https:\/\/example\.org\/post\/b\.jpg\)/);
  assert.match(markdown, /Photographer credit/);
  assert.doesNotMatch(markdown, /tiny\.jpg/);
});

test("Media RSS supplies missing art and description-only articles retain long text", () => {
  const body = prose.repeat(4);
  const xml = '<rss><channel><item><title>Art</title><link>'+link+'</link><description>'+body+'</description><media:group><media:content medium="image" url="painting.jpg"/></media:group></item></channel></rss>';
  const [item] = parseFeed(xml).items;
  assert.ok(item.content.length > item.summary.length);
  assert.match(item.markdown, /!\[\]\(https:\/\/example\.org\/post\/painting.jpg\)/);
});

test("short articles share an in-flight read, retain flags, resolve the cover and cache the result", async () => {
  const item = {id:"1", link, summary:"Preview", markdown:"Preview", starred:true};
  const store = {findItem:()=>({item,feed:{url:link}}),scheduleSave(){}};
  let calls = 0;
  const load = async () => {
    calls++;
    return {contentType:"text/html",finalUrl:link,body:'<meta content="/cover.jpg" property="og:image"><main><p>'+prose+'</p></main>'};
  };
  await Promise.all([readPublisher(store,"f","1",load),readPublisher(store,"f","1",load)]);
  await readPublisher(store,"f","1",load);
  assert.equal(calls,1);
  assert.equal(item.starred,true);
  assert.equal(item.publisherBody,true);
  assert.match(item.markdown,/https:\/\/example\.org\/cover\.jpg/);
  assert.match(item.content,/Independent coverage/);
});

test("Information keeps a single cover and a short caption without the comment form", async()=>{
  const item={id:"sample",link};
  const store={findItem:()=>({item,feed:{url:link,format:"information"}}),scheduleSave(){}};
  const page=body=>async()=>({contentType:"text/html",body});
  assert.equal(await readPublisher(store,"test","sample",page("<main>Unavailable</main>")),"unavailable");
  const body='<article class="article-content"><figure><img src="/art.webp" alt="画"></figure>' +
    '<div class="article-body"><p>短文</p></div></article><aside>留言区</aside>';
  assert.equal(await readPublisher(store,"test","sample",page(body)),"publisher");
  assert.match(item.markdown,/https:\/\/example\.org\/art\.webp/);
  assert.equal(item.summary,"短文");
  assert.doesNotMatch(item.markdown,/留言区/);
});

test("calligraphy entries with almost no text can still open a full image gallery", async () => {
  const feed = {url:"https://www.78621.org/artspanorama/calligraphyappreciation/feed/"};
  const item = {link, summary:"", markdown:"![](/cover.jpg)"};
  const store = {findItem:()=>({item,feed}),scheduleSave(){}};
  const load = async()=>({contentType:"text/html",body:'<main><img src="/1.jpg"><img src="/2.jpg"></main>'});
  assert.equal(await readPublisher(store,"f","1",load),"publisher");
  assert.equal(item.markdown.match(/!\[/g).length,2);
});

test("a refused or empty publisher page preserves the RSS body, and a later read can retry", async () => {
  const item = {link,summary:"Feed excerpt",markdown:"Original feed image"};
  const store = {findItem:()=>({item,feed:{url:link}}),scheduleSave(){}};
  assert.equal(await readPublisher(store,"f","i",async()=>{throw Error("HTTP 403")}),"unavailable");
  assert.equal(await readPublisher(store,"f","i",async()=>({contentType:"text/html",body:"<article>Sign in</article>"})),"feed");
  assert.equal(item.markdown,"Original feed image");
});
