/** One local subscription, refreshed by the same scheduler as RSS/Atom. */
import { htmlToText } from "./feed.js";

export const EXAM_URL = "dsh://rss/english-exams";
export const EXAM_TITLE = "英语考试题";
const liz = "https://ieltsliz.com/100-ielts-essay-questions/";
const resources = "https://www.toeflresources.com/";
const britishCouncil = "https://takeielts.britishcouncil.org/prepare/ielts-free-practice-mock-tests/academic/writing";
const ets = "https://www.ets.org/toefl/teachers-advisors-agents/ibt/teaching/preparing-students.html";

const blocks = (html, re) => Array.from(html.matchAll(re), m => htmlToText(m[1])).filter(Boolean);

// Construct links only for known question paths. Never follow arbitrary directory links.
function catalogue(key, html) {
  const links = new Map();
  for (const [, href, raw] of html.matchAll(/<a\b[^>]*?\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const title = htmlToText(raw).replace(/\s*\(new\)$/i, "");
    const topic = href.match(/^https?:\/\/(?:www\.)?ieltsliz\.com\/100-ielts-essay-questions\/([a-z0-9-]+)\/?$/i);
    if (key === "ielts" && topic) {
      links.set(liz + topic[1] + "/", title);
    } else if (key === "toefl" && /^https:\/\/www\.toeflresources\.com\/toefl-[a-z-]*discussion[a-z-]+\/$/.test(href) && title.length > 3 && title.length < 60 && !/questions-and-answers/.test(href)) {
      links.set(href, title);
    }
  }
  return [...links];
}

function writing(key, html, topic) {
  if (key === "ielts") {
    const prompts = blocks(html, /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi).filter(q => q.length >= 45);
    if (!prompts.length) return;
    return {
      title: "【雅思练习】Writing Task 2 · " + topic, author: "IELTS Liz", summary: prompts[0], allPrompts:true,
      parts: ["Write at least 250 words. Allow about 40 minutes.", ...prompts.map((prompt,i)=>"**"+(i+1)+".** "+prompt), "[British Council 官方写作样题](" + britishCouncil + ")"]
    };
  }
  const paras = blocks(html, /<p\b[^>]*>([\s\S]*?)<\/p>/gi);
  const start = paras.findIndex(p => /100 words/i.test(p));
  const discussion = paras.slice(start + 1, start + 4);
  if (start < 0 || discussion.length !== 3 || !discussion[0].includes("?") ||
      !discussion.every(p => p.length > 40 && /^.{1,45}:/.test(p))) return;
  return {
    title: "【托福练习】Academic Discussion · " + topic, author: "Test Resources", summary: discussion[0],
    parts: ["Write a post of at least 100 words. Explain your view and add to the class discussion. Allow 10 minutes.",
      ...discussion, "[ETS 官方练习卷](" + ets + ")"]
  };
}

// Only pure exam data, without third-party textbook explanations.
export function postgraduate(slug, data) {
  const year = Number(slug.slice(0,4));
  const key = slug.endsWith("-2") ? "two" : slug.endsWith("-1") ? "one" : "kao";
  const root = "https://raw.githubusercontent.com/LIziak112/structured-kaoyan-english/HEAD/data/" + slug + "/";
  const link = "https://github.com/LIziak112/structured-kaoyan-english/tree/HEAD/data/" + slug;
  if (!/^(?:19|20)\d\d(?:-[12])?$/.test(slug) || Number(data?.year) !== year || !Array.isArray(data.sections)) return;
  const parts=[], answers=[];
  const options = values => {
    for (const [letter,value] of Object.entries(values || {})) parts.push("[" + letter + "] " + value);
  };
  const image = name => {
    if (/^assets\/[\w.-]+\.(?:png|jpe?g|webp)$/i.test(name)) parts.push("![试题配图](" + root + name + ")");
  };
  for (const s of data.sections) {
    parts.push("## " + s.title, s.instructions);
    for (const g of s.groups) {
      if (g.title) parts.push("### " + g.title);
      parts.push(...(g.passage || []));
      options(g.options);
      if (g.order) parts.push(g.order.map(slot=>slot.given || "("+slot.number+")").join(" → "));
      for (const q of g.questions) {
        parts.push("**" + q.number + ".** " + (q.stem || ""));
        if (q.image) image(q.image);
        options(q.options);
        if (q.answer) answers.push("**" + q.number + ".** " + q.answer);
      }
      for (const name of g.images || []) image(name);
    }
  }
  if (!answers.length) return;
  parts.push("## 参考答案", ...answers, "[题库来源与配图](" + link + ")");
  return { id:"kao-"+slug,link,examKey:key,examYear:year,date:year+"-01-01T00:00:00Z",
    title:year+" 年考研"+data.exam+"真题",author:"LIziak112 · structured-kaoyan-english",
    summary:"整卷 · "+answers.length+" 题 · 含参考答案",markdown:parts.filter(Boolean).join("\n\n") };
}

export function cetId(path) {
  const match=path.match(/^([四六])级真题\/(20\d\d)\.(0[1-9]|1[012])\/真题PDF\/([^/]+\.pdf)$/i);
  if (!match) return;
  const [,kind,year,month,file]=match;
  const set=file.match(/_([123](?:-3)?)\.pdf$/i)?.[1] ?? file.match(/(?:第|卷|（|\()([一二三123])/)?.[1] ?? file.match(/([123])套/)?.[1];
  if (!set) return;
  return ["cet"+(kind==="四"?4:6), year, month, ({一:"1",二:"2",三:"3"})[set]||set].join("-");
}

export function paperInfo(id,link) {
  const [key,year,month,set,last]=id.split("-");
  const label = ({cet4:"英语四级",cet6:"英语六级",tem4:"英语专业四级",tem8:"英语专业八级"})[key];
  const edition = key.startsWith("cet") ? " · 第 "+set+(last?"、"+last:"")+" 套" : "";
  return {id,link,examKey:key,examYear:Number(year),date:year+"-"+month+"-01T00:00:00Z",
    title:year+" 年 "+Number(month)+" 月"+label+"真题"+edition, author:"公开历年试卷 · 个人备考",
    summary:"原卷 PDF", markdown:"[打开试卷 PDF]("+link+")" };
}

const repos = {cet:"0609x/CET46-Resources",kao:"LIziak112/structured-kaoyan-english"};
const rawURL=(repo,path)=>"https://raw.githubusercontent.com/"+repo+"/HEAD/"+path.split("/").map(encodeURIComponent).join("/");

export async function examFeed(previous, load, now = new Date()) {
  const known=new Map(previous.map(i=>[i.id || i.link,i]));
  const pending=new Map();
  const queue=(id,make)=>{ if (!known.has(id) && !pending.has(id)) pending.set(id,make); };
  async function papers(kind) {
    const repo=repos[kind];
    const list=JSON.parse(await load("https://api.github.com/repos/"+repo+"/git/trees/HEAD?recursive=1"));
    if (!Array.isArray(list.tree)) throw new Error("题库目录不可用");
    for (const {path,type} of list.tree) {
      if (type!=="blob" || !path || path.includes("..")) continue;
      if (kind==="cet") {
        const id=cetId(path);
        if (id) queue(id,()=>paperInfo(id,rawURL(repo,path)));
      } else {
        const m=path.match(/^data\/((?:19|20)\d\d(?:-[12])?)\/\1\.json$/);
        if (m) queue("kao-"+m[1],async()=>postgraduate(m[1],JSON.parse(await load(rawURL(repo,path)))));
      }
    }
  }
  async function topics(key,index) {
    const choices=catalogue(key,await load(index));
    if (!choices.length) throw new Error("练习目录不可用");
    for (const [link,topic] of choices) {
      if (key==="ielts" && known.has(link) && !known.get(link).allPrompts) {
        pending.set(link,()=>receive(key,link,topic));
      } else queue(link,()=>receive(key,link,topic));
    }
  }
  async function receive(key,link,topic) {
    const item=writing(key,await load(link),topic);
    if (!item) return;
    const {parts,...fields}=item;
    if (key==="toefl") parts.push("[查看范文]("+link+")");
    return {...fields,id:link,link,examKey:key,date:known.get(link)?.date || now.toISOString(),markdown:parts.join("\n\n")};
  }
  const indexes=await Promise.allSettled([papers("cet"),papers("kao"),topics("ielts",liz),
    topics("toefl",resources+"toefl-writing-sample-questions-and-answers-discussion-board-questions/")]);
  if (indexes.every(r=>r.status==="rejected")) throw new Error("题库目录暂时不可用，已保留本机试卷。");
  if (!pending.size) return {notModified:true};
  const jobs=[...pending.values()];
  const fresh=[];
  async function worker() {
    while (jobs.length) {
      const job=jobs.shift();
      try {
        const item=await job();
        if (item) fresh.push(item);
      } catch { /* Missing articles are retried at the next refresh. */ }
    }
  }
  await Promise.all([worker(),worker()]);
  if (!fresh.length && !previous.length) throw new Error("未能获取考试题目，请稍后刷新。");
  return fresh.length ? {url:EXAM_URL,feed:{title:EXAM_TITLE,items:[...fresh,...previous]}} : {notModified:true};
}