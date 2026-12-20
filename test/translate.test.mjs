import assert from "node:assert/strict";
import { test } from "node:test";
import { translateItem, splitArticle, articleText } from "../lib/translate.js";

function service(reply, reason = { kind: "stop" }) {
  const calls = [];
  return {
    calls, provider: "opencode-go", model: "test-model", effort: "low",
    llm: { async *stream(options) {
      calls.push(options);
      const text = reply(options.messages[0].content[0].text);
      yield {type: "reasoning-delta", index: 0, text: "not for display"};
      yield {type: "text-delta", index: 1, text: text.slice(0,4)};
      yield {type: "text-delta", index: 1, text: text.slice(4)};
      yield {type: "block-end", index: 1, block: {type: "text", text}};
      if (reason) yield {type: "finish", reason};
    } }
  };
}

test("OpenCode Go gets a session ID, selected effort and actual title/body", async () => {
  const model = service(text => {
    assert.equal(text, "# News\n\nThis is English.");
    return "# 新闻\n\n这是英语。";
  });
  const out = await translateItem(model,{title:"News",content:"This is English.",summaryMarkdown:"truncated…"});
  assert.equal(out.status,"ok",out.error);
  assert.equal(out.title,"新闻");
  assert.equal(out.markdown,"这是英语。");
  assert.equal(out.target,"zh-CN");
  assert.ok(model.calls[0].sessionId);
  assert.equal(model.calls[0].reasoningEffort,"low");
  assert.equal(model.calls[0].provider,"opencode-go");
  assert.match(model.calls[0].system,/Simplified Chinese/);
});

test("summary only and title only", async () => {
  assert.equal(articleText({markdown:"   ",summaryMarkdown:"**Body**",summary:"Body"}),"**Body**");
  const model = service(text=>text === "river" ? "河" : "# 早安");
  assert.equal((await translateItem(model,{summary:"river"})).markdown,"河");
  assert.equal((await translateItem(model,{title:"Good morning"})).title,"早安");
  assert.equal((await translateItem(model,{})).status,"failed");
});

test("text after character 12000 reaches the model in the same session", async () => {
  const body = "This is a long paragraph. ".repeat(740)+"Last sentence.";
  const model=service(text=>text);
  const out=await translateItem(model,{title:"Test",markdown:body});
  assert.equal(out.status,"ok",out.error);
  assert.equal(out.markdown.replace(/\s+/g," "),body);
  assert.ok(model.calls.length>=4);
  assert.equal(new Set(model.calls.map(call=>call.sessionId)).size,1);
  assert.equal(splitArticle("a".repeat(4999)+"🌉"+"b".repeat(12000))[1].slice(0,2),"🌉");
});

test("provider failure, truncation or disconnect must never cache partial text", async () => {
  for (const reason of [{kind:"error",failure:{code:"INVALID_REQUEST",message:"MissingSessionID"}},{kind:"max-tokens"},null]) {
    const out=await translateItem(service(()=>"half",reason),{markdown:"Long"});
    assert.equal(out.status,"failed");
    assert.equal(out.markdown,undefined);
    if(reason?.kind==="error")assert.match(out.error,/会话 ID/);
  }
});

test("a stalled stream times out or can be aborted", async () => {
  const model=service(x=>x);
  model.llm.stream=async function*(){await new Promise(()=>{});};
  const out=await translateItem(model,{markdown:"Test",timeoutMs:20});
  assert.match(out.error,/超时/);
  const abort=new AbortController();
  abort.abort(new Error("stopped"));
  assert.equal((await translateItem(model,{markdown:"Test",signal:abort.signal})).error,"stopped");
});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("a slow, active translation outlives the idle timeout during both thinking and writing", async () => {
  const model = service(x=>x);
  model.llm.stream=async function*({signal}) {
    for(const type of ["reasoning-delta","text-delta"]) {
      for(let i=0;i<5;i++) {
        await wait(35);
        assert.equal(signal.aborted,false);
        yield {type,index:type==="text-delta"?1:0,text:type==="text-delta"?"译":"想"};
      }
    }
    yield {type:"block-end",index:1,block:{type:"text",text:"译".repeat(5)}};
    yield {type:"finish",reason:{kind:"stop"}};
  };
  const result=await translateItem(model,{markdown:"Article",timeoutMs:135});
  assert.equal(result.status,"ok",result.error);
  assert.equal(result.markdown,"译".repeat(5));
});

test("empty deltas and usage reports cannot indefinitely delay a timeout in a later part", async () => {
  const model=service(x=>x);
  let part=0, stalled;
  model.llm.stream=async function*({signal}) {
    yield {type:"text-delta",index:0,text:"片段"};
    if(++part===2) {
      stalled=signal;
      for(let i=0;i<6;i++){
        await wait(25);
        if(signal.aborted)return;
        yield {type:"text-delta",index:0,text:""};
        yield {type:"usage",usage:{}};
      }
    }
    yield {type:"block-end",index:0,block:{type:"text",text:"片段"}};
    yield {type:"finish",reason:{kind:"stop"}};
  };
  const result=await translateItem(model,{markdown:"x".repeat(8000),timeoutMs:100});
  assert.equal(result.status,"failed");
  assert.match(result.error,/第 2\/2 段翻译超时/);
  assert.equal(stalled.aborted,true);
  assert.equal(result.markdown,undefined);
  assert.equal(part,2);
});

test("user cancellation during generation still aborts promptly, and upstream timeouts are distinct", async () => {
  const controller=new AbortController();
  const model=service(x=>x);
  model.llm.stream=async function*() {
    yield {type:"text-delta",index:0,text:"Start"};
    controller.abort(new Error("cancelled"));
    await new Promise(()=>{});
  };
  const result=await translateItem(model,{markdown:"Article",timeoutMs:500,signal:controller.signal});
  assert.equal(result.error,"cancelled");
  const timed=service(()=>"half",{kind:"error",failure:{code:"TIMEOUT"}});
  const upstream=await translateItem(timed,{markdown:"Article"});
  assert.match(upstream.error,/模型服务响应超时/);
  assert.equal(upstream.markdown,undefined);
});
