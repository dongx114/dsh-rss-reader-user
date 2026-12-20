import assert from "node:assert/strict";
import {test} from "node:test";
import {EXAM_URL, examFeed} from "../lib/exams.js";
import {normalizeFeedUrl} from "../lib/fetch.js";
import {needsPublisher} from "../lib/article.js";
import {articleText} from "../lib/translate.js";

const day1 = new Date(2026, 11, 19, 10);
const anchor = link => '<a href="'+link+'">Topic</a>';
const load = async url => {

  if (url.includes("api.github.com/repos/0609x/")) return JSON.stringify({tree:[
    "四级真题/2026.06/真题PDF/cet4_2026_06_1.pdf",
    "四级真题/2026.06/真题PDF/cet4_2026_06_2.pdf",
    "四级真题/2026.06/真题PDF/cet4_2026_06_2.pdf",
    "六级真题/2026.06/真题PDF/cet6_2026_06_1.pdf",
    "六级真题/2026.06/真题PDF/../evil_3.pdf",
    "六级真题/2026.06/真题PDF/evil_3.exe"
  ].map(path=>({path,type:"blob"}))});
  if (url.includes("api.github.com/repos/LIziak112/")) return JSON.stringify({tree:[
    "data/2025-1/2025-1.json","data/2025-2/2025-2.json","data/2025-2/2025-1.json"
  ].map(path=>({path,type:"blob"}))});
  if (url.includes("raw.githubusercontent.com/LIziak112/")) return JSON.stringify({
    year:2025,exam:"英语"+(url.includes("2025-1")?"一":"二"),
    sections:[{title:"阅读",groups:[{passage:["The River."],questions:[{number:1,stem:"Which river?",options:{A:"Amazon"},answer:"A"}]}]}]
  });
  if (url.endsWith('100-ielts-essay-questions/')) return ['art','nature'].map(t=>anchor(url+t+'/')).join('');
  if (url.includes('ieltsliz')) return '<blockquote>Does an art class help students develop a greater appreciation of nature?</blockquote>';
  if (url.includes('questions-and-answers')) return ['art','nature'].map(t=>anchor('https://www.toeflresources.com/toefl-discussion-board-writing-question-'+t+'/')).join('');
  return '<p>Write at least 100 words.</p><p>Dr. Gold: Do you think cities should add more bike lanes?</p>'+
    '<p>Mark: I think that they are too expensive for most cities.</p>'+
    '<p>Anna: I ride every day and want a lane near my school.</p><p>EXTRA</p>';
};

test("only the exact built-in exam URL is accepted as a non-web source",()=>{
  assert.equal(normalizeFeedUrl(EXAM_URL),EXAM_URL);
  for(const input of [EXAM_URL+'/more','dsh://other/path','file:///tmp/exam.xml'])assert.throws(()=>normalizeFeedUrl(input));
});

test("all available volumes, editions and topics are loaded in one refresh",async()=>{
  const {feed}=await examFeed([],load,day1);
  assert.deepEqual(feed.items.map(i=>i.examKey).sort(),["cet4","cet4","cet6","ielts","ielts","one","toefl","toefl","two"]);
  const paper=feed.items.find(i=>i.id==="kao-2025-1");
  assert.equal(paper.examYear,2025);
  assert.match(articleText(paper),/Which river\?/);
  assert.match(paper.markdown,/参考答案/);
  assert.equal(needsPublisher(paper),false);
  assert.equal(new Set(feed.items.map(i=>i.id)).size,9);
  assert.match(feed.items.find(i=>i.examKey==="cet6").link,/^https:\/\/raw\.githubusercontent\.com\/0609x\//);
});

test("a same-day refresh receives any missing edition and skips unchanged articles",async()=>{
  const {feed}=await examFeed([],load,day1);
  const previous=feed.items.filter(i=>i.id!=="cet4-2026-06-1");
  const hits=[];
  const record=url=>{hits.push(url);return load(url)};
  const result=await examFeed(previous,record,day1);
  assert.equal(result.feed.items.length,9);
  assert.equal(hits.length,4);
  assert.deepEqual(await examFeed(result.feed.items,record,day1),{notModified:true});
  assert.equal(hits.length,8);
});

test("unavailable indexes preserve earlier papers, available indexes are still used",async()=>{
  const old={id:"kao-1998",examKey:"kao",date:"1998-01-01"};
  const down=()=>{throw Error("offline")};
  const {feed}=await examFeed([old],url=>url.includes("/0609x/")?load(url):down());
  assert.equal(feed.items.length,4);
  assert.ok(feed.items.includes(old));
  await assert.rejects(examFeed([old],down),/已保留/);
});

test("an old single prompt is upgraded, external topic links are ignored",async()=>{
  const link="https://ieltsliz.com/100-ielts-essay-questions/art/";
  const old={id:link,link,examKey:"ielts",date:"2025-12-01"};
  const {feed}=await examFeed([old],async url=>{
    if(url.endsWith("100-ielts-essay-questions/")) return anchor(link)+anchor("https://example.org/100-ielts-essay-questions/art/");
    if(url===link) return (await load(url))+"<blockquote>Should all schoolchildren study art? Give examples and reasons.</blockquote>";
    throw Error("unavailable");
  });
  const changed=feed.items[0];
  assert.equal(changed.id,link);
  assert.equal(changed.date,old.date);
  assert.ok(changed.allPrompts);
  assert.match(changed.markdown,/schoolchildren/);
});
