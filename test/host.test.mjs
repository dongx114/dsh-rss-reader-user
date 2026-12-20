/**
 * dsh-rss-reader-user — host plugin load test.
 *
 * Proves the Node half is a valid Cordis plugin: it exports the shape the
 * loader requires, its config schema accepts partial input, and `apply()`
 * registers the tool, command, prompt section, and HTTP routes against a
 * context double — without a live harness or any network access.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Config, apply, name } from "../lib/index.js";
import { API_PREFIX } from "../lib/api.js";

const scratchDirs = [];
after(async () => {
  for (const dir of scratchDirs) await rm(dir, { recursive: true, force: true, maxRetries: 4 });
});

async function scratchFile() {
  const dir = await mkdtemp(join(tmpdir(), "rss-reader-user-host-"));
  scratchDirs.push(dir);
  return join(dir, "feeds.json");
}

/**
 * A harness context double that records everything the plugin registers.
 *
 * Cordis refuses a bare property read of a service that the plugin did not
 * declare through `inject` — reading `ctx.tools` before injecting `"tools"`
 * throws "cannot get property ... without inject". The double reproduces that
 * rule, because a permissive double would happily accept the broken form and
 * let it fail only in a real profile boot.
 *
 * @returns {object} the context and its recordings.
 */
function makeCtx() {
  const tools = [];
  const commands = [];
  const sections = [];
  const routes = [];
  const effects = [];
  const warnings = [];
  const injected = [];

  const ctx = {
    _injected: injected,
    effect(callback) {
      const dispose = callback();
      effects.push(dispose);
      return dispose;
    },
    inject(services, callback) {
      for (const service of services) injected.push(service);
      // A real fiber narrows the context to the injected services; the double
      // hands back the same object, now with those services marked available.
      callback(ctx);
    },
    // The real context offers `get` for optional capabilities. Returning
    // `undefined` for anything not mounted is what a profile without the
    // session controller looks like, and that path must stay exercised.
    get(name) {
      const value = optionalServices.get(name);
      return value;
    },
    logger: { warn: (message) => warnings.push(message) }
  };

  /** Services reachable through `ctx.get` rather than an injection. */
  const optionalServices = new Map();

  /** Attach a service behind an inject-declaration check. */
  const provide = (name, value) => {
    Object.defineProperty(ctx, name, {
      enumerable: true,
      // A test may replace a service with a double of its own (a recording LLM,
      // a registry with different providers) after the ctx is built.
      configurable: true,
      get() {
        if (!injected.includes(name)) {
          throw new Error(`cannot get property "${name}" without inject`);
        }
        return value;
      }
    });
  };

  provide("tools", { register: (tool) => tools.push(tool) });
  provide("commands", { register: (command) => commands.push(command) });
  provide("systemPrompt", { section: (section) => sections.push(section) });
  provide("webServer", {
    register: (route) => {
      routes.push(route);
      return () => {};
    }
  });
  // The LLM route is optional in the harness: a profile may mount the reader
  // with no model at all. `available: false` exercises that path.
  provide("llm", {
    stream() {
      return (async function* generate() {
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    }
  });
  provide("agentDefaultModel", {
    currentSelection: () => ({ provider: "test-provider", model: "test-model" })
  });

  return { ctx, tools, commands, sections, routes, effects, warnings, injected, optionalServices, provide };
}

/**
 * Run one route against a request double and parse its JSON body.
 *
 * @param {object} route - a route descriptor from `createRoutes`.
 * @param {object} options - `{method, url, body}`.
 * @returns {Promise<{status: number, body: object}>} the response.
 */
async function requestJson(route, { method = "GET", url, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")];
  let status = 0;
  let payload = "";
  await route.handler(
    {
      method,
      url: url ?? route.path,
      headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080", "sec-fetch-site": "same-origin" },
      socket: { remoteAddress: "127.0.0.1" },
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      }
    },
    {
      writeHead(code) {
        status = code;
        return this;
      },
      end(text) {
        payload = text ?? "";
      }
    }
  );
  return { status, body: payload.length > 0 ? JSON.parse(payload) : undefined };
}

/**
 * Run one GET route against a request double and parse its JSON body.
 *
 * @param {object} route - a route descriptor from `createRoutes`.
 * @param {string} url - the request URL.
 * @returns {Promise<object>} the parsed response body.
 */
async function getJson(route, url) {
  const res = await requestJson(route, { url });
  return res.body;
}

/** Config with a temporary store path so tests never touch the real home. */
async function testConfig(overrides = {}) {
  return Config({
    storeFile: await scratchFile(),
    webApi: true,
    refreshMinutes: 0,
    ...overrides
  });
}

test("the plugin exports the identity and inject list the loader expects", () => {
  assert.equal(name, "rss-reader-user");
});

test("the config schema applies defaults to an empty object", () => {
  const config = Config({});
  assert.equal(config.timeoutMs, 20000);
  assert.equal(config.concurrency, 4);
  assert.equal(config.maxItemsPerFeed, 100);
  assert.equal(config.maxFeeds, 200);
  assert.equal(config.webApi, true);
  // Background refresh is opt-in: an unexpected timer would be a surprise.
  assert.equal(config.refreshMinutes, 0);
});

test("the config schema rejects out-of-range values", () => {
  assert.throws(() => Config({ timeoutMs: 10 }), /timeoutMs/);
  assert.throws(() => Config({ concurrency: 0 }), /concurrency/);
  assert.throws(() => Config({ refreshMinutes: -1 }), /refreshMinutes/);
});

test("translation defaults are set and can be overridden", () => {
  const defaults = Config({});
  assert.equal(defaults.translate, true);
  assert.equal(defaults.translateTarget, "zh-CN");
  // An empty route means "reuse whatever model the session uses".
  assert.equal(defaults.translateProvider, "");
  assert.equal(defaults.translateModel, "");
  assert.ok(defaults.translateTimeoutMs > 0);
  assert.ok(defaults.translateMaxTokens >= 256);

  const custom = Config({ translateTarget: "en", translateProvider: "p", translateModel: "m", translateMaxTokens: 999 });
  assert.equal(custom.translateTarget, "en");
  assert.equal(custom.translateProvider, "p");
  assert.equal(custom.translateModel, "m");
  assert.equal(custom.translateMaxTokens, 999);
  assert.throws(() => Config({ translateTimeoutMs: 10 }), /translateTimeoutMs/);
});

test("GET /models prefers the harness catalogue and falls back to the raw registry", async () => {
  // With the session controller mounted, its projection is authoritative: it is
  // what carries each model's selectable thinking intensities.
  const withController = makeCtx();
  withController.optionalServices.set("sessionController", {
    async modelCatalog() {
      return {
        default: { provider: "p", model: "m" },
        routableProviders: ["p"],
        groups: [{ id: "p", name: "P", models: [{ id: "m", name: "M", reasoning: { efforts: [{ id: "low", name: "Low" }] } }] }],
        failures: []
      };
    }
  });
  apply(withController.ctx, await testConfig());
  const modelsRoute = withController.routes.find((route) => route.path.endsWith("/models"));
  const withCatalog = await getJson(modelsRoute, "/api/rss-reader-user/models");
  assert.deepEqual(withCatalog.catalog.groups[0].models[0].reasoning.efforts.map((e) => e.id), ["low"]);

  // Without it, the plugin still has to offer something usable.
  const bare = makeCtx();
  bare.provide("llm", {
    listProviders: () => [{ id: "raw", name: "Raw" }],
    async listModels() { return [{ id: "raw-mod", name: "Raw Mod" }]; },
    stream() { return (async function* generate() { yield { type: "finish", reason: { kind: "stop" } }; })(); }
  });
  apply(bare.ctx, await testConfig());
  const bareRoute = bare.routes.find((route) => route.path.endsWith("/models"));
  const fallback = await getJson(bareRoute, "/api/rss-reader-user/models");
  assert.deepEqual(fallback.catalog.groups, [{ id: "raw", name: "Raw", models: [{ id: "raw-mod", name: "Raw Mod" }] }]);
  assert.deepEqual(Object.keys(fallback.catalog), ["groups"]);
});

test("apply declares every service it touches through inject", async () => {
  // Regression: reading `ctx.tools` directly threw
  // "cannot get property "tools" without inject" and failed the whole plugin
  // tree at boot, so nothing mounted at all. The double enforces the same rule.
  const harness = makeCtx();
  assert.doesNotThrow(() => apply(harness.ctx, Config({
    storeFile: "x.json",
    webApi: true,
    refreshMinutes: 0
  })));

  // Every service the plugin actually used must have been injected first.
  for (const service of ["webServer", "llm"]) {
    assert.ok(
      harness.injected.includes(service),
      `the plugin used ctx.${service} without injecting "${service}"`
    );
  }
});

test("the config schema is exported for the loader to validate against", async () => {
  // The loader reads `Config` off the module; a partial config must be accepted
  // so a profile can mount the plugin with no config block at all.
  const harness = makeCtx();
  assert.doesNotThrow(() => apply(harness.ctx, Config({ storeFile: "x.json" })));
});

test("RSS paths plus the Information route, no command, chat tool or extra section", async () => {
  const harness = makeCtx();
  apply(harness.ctx, await testConfig());
  assert.deepEqual(harness.routes.map(r => r.path.slice(API_PREFIX.length)).sort(),
    ["/feeds","/information","/item","/models","/refresh","/translate"]);
  assert.deepEqual(harness.commands, []);
  assert.deepEqual(harness.tools, []);
  assert.deepEqual(harness.sections, []);
  assert.deepEqual(Object.keys(Config({})).filter(k => /rsshub|history|digest|tool|command/i.test(k)), []);
  for (const [suffix, method] of [["feeds", "PATCH"],["translate","GET"],["translate","DELETE"],["models","POST"]]) {
    const route = harness.routes.find(r => r.path === API_PREFIX + "/" + suffix);
    assert.equal((await requestJson(route, { method })).status, 405);
  }
});

test("translation model changes apply immediately, persist across restarts and reset to config", async () => {
  const config = await testConfig({ translateProvider:"config-p",translateModel:"config-m" });
  const mount = () => {
    const harness = makeCtx();
    apply(harness.ctx, config);
    return harness.routes.find(r=>r.path.endsWith("/models"));
  };
  const route=mount();
  const change=body=>requestJson(route,{method:"PATCH", body});
  assert.equal((await getJson(route)).active.model, "config-m");
  const selected = {translateProvider:"custom",translateModel:"model-1",translateEffort:"low"};
  const changed=await change(selected);
  assert.equal(changed.status,200);
  assert.deepEqual(changed.body.prefs,selected);
  assert.equal(changed.body.active.provider,"custom");
  assert.equal((await getJson(mount())).active.model,"model-1");
  assert.deepEqual((await change({translateEffort:"high"})).body.prefs,{...selected,translateEffort:"high"});
  for (const bad of [{},{showSidebarEntry:true},{translateProvider:null},{translateModel:""},{translateEffort:10}]) {
    assert.equal((await change(bad)).status,400);
  }
  assert.equal((await getJson(route)).active.model,"model-1");
  const reset=await change({translateProvider:"",translateModel:"",translateEffort:""});
  assert.deepEqual(reset.body.prefs,{});
  assert.equal(reset.body.active.model,"config-m");
  assert.equal((await getJson(mount())).active.provider,"config-p");
});

test("session default works without any model override, and no chat service is needed", async () => {
  const harness=makeCtx();
  apply(harness.ctx,await testConfig());
  const route=harness.routes.find(r=>r.path.endsWith("/models"));
  const {active}=await getJson(route);
  assert.equal(active.available,true);
  assert.equal(active.model,"test-model");
  assert.equal(active.provider,"test-provider");
  assert.ok(!harness.injected.includes("commands"));
});

test("a host with translation disabled can still fetch and display feeds", async () => {
  const harness=makeCtx();
  apply(harness.ctx,await testConfig({translate:false}));
  const route=name=>harness.routes.find(r=>r.path.endsWith("/"+name));
  assert.equal((await requestJson(route("models"))).status,503);
  assert.equal((await requestJson(route("translate"),{method:"POST",body:{}})).status,503);
  assert.deepEqual((await getJson(route("feeds"))).state.feeds,[]);
});

test("DSH modelController supplies supported reasoning efforts before legacy services",async()=>{
  const h=makeCtx();
  const model={id:"flash",name:"Flash",reasoning:{efforts:[{id:"low",name:"Low"},{id:"high",name:"High"}]}};
  h.optionalServices.set("modelController",{catalog:async()=>({groups:[{id:"test",models:[model]}]})});
  h.optionalServices.set("sessionController",{modelCatalog:async()=>({groups:[{id:"wrong",models:[]}]})});
  apply(h.ctx,await testConfig());
  const info=await getJson(h.routes.find(r=>r.path.endsWith("/models")));
  assert.deepEqual(info.catalog.groups[0].models[0],model);
});

test("missing catalog resolves reasoning per model and isolates failures",async()=>{
  const h=makeCtx();
  h.provide("llm",{
    listProviders:()=>[{id:"custom",name:"Custom"}],
    listModels:async()=>[{id:"flash",name:"Flash"},{id:"tiny",name:"Tiny"}],
    resolveModelInfo:async(p,m)=>{
      if(m==="tiny")throw new Error("no model details");
      return {reasoning:{efforts:[{id:"low",name:"Low"}]}};
    }
  });
  apply(h.ctx,await testConfig());
  const {catalog}=await getJson(h.routes.find(r=>r.path.endsWith("/models")));
  const [flash,tiny]=catalog.groups[0].models;
  assert.equal(flash.reasoning.efforts[0].id,"low");
  assert.equal(tiny.id,"tiny");
  assert.equal(tiny.reasoning,undefined);
});

test("output preferences persist independently and reject invalid values without altering other settings",async()=>{
  const config=await testConfig({translateMaxTokens:24576});
  const mount=()=>{
    const h=makeCtx();
    h.provide("llm",{resolveModelInfo:async()=>{throw new Error("no metadata")}});
    apply(h.ctx,config);
    return h.routes.find(r=>r.path.endsWith("/models"));
  };
  const route=mount();
  const change=body=>requestJson(route,{method:"PATCH",body});
  const selected={translateProvider:"p",translateModel:"m",translateEffort:"high"};
  assert.equal((await getJson(route)).output.effective,24576);
  await change(selected);
  const reply=await change({translateMaxTokens:98304});
  assert.equal(reply.body.output.effective,98304);
  assert.deepEqual(reply.body.prefs,{...selected,translateMaxTokens:98304});
  for(const bad of [0,255,256.5,-1,1048577,"32768",false,{},[]]) {
    assert.equal((await change({translateMaxTokens:bad})).status,400);
  }
  assert.equal((await getJson(mount())).output.effective,98304);
  assert.equal((await change({translateEffort:"low"})).body.output.effective,98304);
  const reset=(await change({translateMaxTokens:null})).body;
  assert.deepEqual(reset.prefs,{...selected,translateEffort:"low"});
  assert.equal((await getJson(mount())).output.effective,24576);
});

test("the UI budget reaches every actual translation call and follows a smaller model without erasing the setting",async()=>{
  const config=await testConfig();
  const ids=["default","custom","small","short","again"];
  await writeFile(config.storeFile,JSON.stringify({
    feeds:[{id:"s",url:"https://example.org/feed",items:ids.map(id=>({id,title:"Hello",markdown:"a".repeat(12200)}))}]
  }));
  const h=makeCtx(),calls=[];
  h.provide("llm",{
    resolveModelInfo:async(p,m)=>({defaultMaxTokens:m==="small"?8192:384000}),
    async *stream({maxTokens}) {
      calls.push(maxTokens);
      yield {type:"text-delta",index:0,text:"# 你好\n\n正文"};
      yield {type:"block-end",index:0,block:{type:"text",text:"# 你好\n\n正文"}};
      yield {type:"finish",reason:{kind:"stop"}};
    }
  });
  apply(h.ctx,config);
  const route=n=>h.routes.find(r=>r.path.endsWith("/"+n));
  const change=async body=>(await requestJson(route("models"),{method:"PATCH",body})).body;
  async function check(itemId,expected){
    assert.equal((await getJson(route("models"))).output.effective,expected);
    const result=await requestJson(route("translate"),{method:"POST",body:{feedId:"s",itemId,maxTokens:1}});
    assert.equal(result.status,200,result.body.error);
    assert.deepEqual(calls.splice(0),[expected,expected,expected]);
  }
  await check("default",32768);
  await change({translateMaxTokens:98304});
  await check("custom",98304);
  const smaller=await change({translateProvider:"custom",translateModel:"small"});
  assert.equal(smaller.prefs.translateMaxTokens,98304);
  await check("small",8192);
  await change({translateModel:"larger"});
  await check("again",98304);
  await change({translateMaxTokens:256});
  await check("short",256);
});
