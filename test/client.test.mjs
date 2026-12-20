import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createReactShim } from "./react-shim.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bundlePath = join(here, "..", "lib", "client.js");

/** The bundle's registered module id, asserted in several tests. */
const MODULE_ID = "dsh-rss-reader-user";

// ── Test harness ────────────────────────────────────────────────────────────

/**
 * Execute the client bundle against a `window.__ModuleLoader__` double and
 * return the module it registered.
 *
 * @param {Record<string, unknown>} seeds - modules the factory may require.
 * @returns {Promise<{id: string, exports: object, requires: string[]}>} registration.
 */
async function loadBundle(seeds) {
  const source = await readFile(bundlePath, "utf8");
  const requires = [];
  let registration;

  const fakeWindow = {
    __ModuleLoader__: {
      load(entry) {
        registration = entry;
      }
    }
  };

  const originalWindow = globalThis.window;
  globalThis.window = fakeWindow;
  try {
    // The bundle is a plain script that reads `window` from the global scope.
    // It must NOT be passed as a parameter: that would bind `window` lexically
    // for every function the bundle defines, so the panel would keep seeing the
    // loader double instead of the browser window.
    new Function(source)();
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }

  assert.ok(registration !== undefined, "the bundle must call window.__ModuleLoader__.load");
  const exports = registration.factory((specifier) => {
    requires.push(specifier);
    if (!Object.hasOwn(seeds, specifier)) {
      throw new Error(`the bundle required "${specifier}", which is not a platform seed module`);
    }
    return seeds[specifier];
  });

  return { id: registration.id, exports, requires };
}

/** React seeds for the bundle: the shim stands in for the platform's React. */
function seedsFor(shim) {
  return {
    react: shim.react,
    // The panel is written with createElement; the seed is still provided so an
    // accidental jsx-runtime import surfaces as a test failure, not a throw.
    "react/jsx-runtime": {
      jsx: shim.react.createElement,
      jsxs: shim.react.createElement,
      Fragment: shim.react.Fragment
    }
  };
}

/**
 * Run `body` with a browser `window` double installed.
 *
 * The panel legitimately calls `window.addEventListener` (dialog keyboard
 * handling) and `window.confirm` (delete confirmation).
 *
 * @param {(window: object) => Promise<void>} body - the test body.
 * @returns {Promise<void>} resolves when the body and cleanup finish.
 */
async function withWindow(body) {
  const original = globalThis.window;
  const listeners = new Map();
  const double = {
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    confirm: () => true,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  };
  globalThis.window = double;
  try {
    await body(double);
  } finally {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  }
}

/**
 * Install a stub host API for the duration of `body`.
 *
 * @param {(path: string, call: {method: string, body?: object}) => object} handler
 *   returns the response envelope (`{status?, body}`).
 * @param {(api: {calls: object[]}) => Promise<void>} body - the test body.
 * @returns {Promise<void>} resolves when the body and cleanup finish.
 */
async function withApi(handler, body) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    const call = {
      path,
      method: init.method ?? "GET",
      body: init.body === undefined ? undefined : JSON.parse(init.body)
    };
    calls.push(call);
    const envelope = handler(path, call) ?? {};
    const status = envelope.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return envelope.body;
      }
    };
  };
  try {
    await body({ calls });
  } finally {
    globalThis.fetch = original;
  }
}

/**
 * A context double that records slot registrations and runs inject factories.
 *
 * The right Sidebar is an optional service, so its face is reached through
 * `ctx.inject([...])`; the double runs that callback with a derived context
 * carrying the smallest useful faces of the two services.
 *
 * Registrations come back with a real disposer: the left-Sidebar row is
 * withdrawn and re-registered as its preference changes, so a double that
 * ignored the disposer would report a row that is no longer there.
 */
function makeCtx() {
  const registrations = [];
  const injected = [];
  const injectDeps = [];
  const tabTypes = [];
  const opened = [];
  const effects = [];
  const ctx = {
    registrations,
    injected,
    injectDeps,
    tabTypes,
    opened,
    effects,
    slots: {
      inject(key, factory) {
        injected.push(key);
        // The real service runs the factory once its slot exists.
        const dispose = factory();
        return () => {
          const at = injected.lastIndexOf(key);
          if (at >= 0) injected.splice(at, 1);
          if (typeof dispose === "function") dispose();
        };
      },
      register(options, component) {
        const entry = { options, component };
        registrations.push(entry);
        return () => {
          const at = registrations.indexOf(entry);
          if (at >= 0) registrations.splice(at, 1);
        };
      }
    },
    effect(execute, label) {
      effects.push(label);
      const dispose = execute();
      return typeof dispose === "function" ? dispose : () => {};
    },
    inject(deps, callback) {
      injectDeps.push(deps);
      const right = {
        effect(execute, label) {
          effects.push(label);
          const dispose = execute();
          return typeof dispose === "function" ? dispose : () => {};
        },
        sidebarRightTabs: {
          register(definition) {
            tabTypes.push(definition);
            return () => {};
          }
        },
        sidebarRight: {
          openTab(kind) {
            opened.push(kind);
          }
        },
        slots: ctx.slots
      };
      callback(right);
      return { dispose() {} };
    }
  };
  return ctx;
}

function sidebarRow(ctx) {
  return ctx.registrations.find((entry) => entry.options.name === "sidebar.panellist");
}

/** The RSS settings page's registration. */
function settingsSection(ctx) {
  return ctx.registrations.find((entry) => entry.options.name === "settings.section");
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// ── Bundle contract ─────────────────────────────────────────────────────────

test("client bundle registers under the package name the host serves", async () => {
  const { id } = await loadBundle(seedsFor(createReactShim()));
  assert.equal(id, MODULE_ID);
});

test("the factory requires only platform seed modules", async () => {
  const { requires } = await loadBundle(seedsFor(createReactShim()));
  for (const specifier of requires) {
    assert.ok(
      specifier === "react" || specifier === "react/jsx-runtime",
      `unexpected module request "${specifier}" — it would miss the module table at runtime`
    );
  }
});

test("the bundle exports the plugin surface the loader expects", async () => {
  const { exports } = await loadBundle(seedsFor(createReactShim()));
  assert.equal(typeof exports.apply, "function");
  assert.ok(Array.isArray(exports.inject), "inject must be an array to be a module plugin");
  assert.equal(typeof exports.RssPanel, "function");
  assert.equal(typeof exports.RssGlyph, "function");
});

test("apply registers the main panel and a sidebar entry sharing one key", async () => {
  const { exports } = await loadBundle(seedsFor(createReactShim()));
  await withApi(() => assert.fail('registration should make no requests'), async () => {
    const ctx = makeCtx();
    exports.apply(ctx);
    await settle();

    const panel = ctx.registrations.find((entry) => entry.options.name === "main");
    const sidebar = sidebarRow(ctx);
    assert.ok(panel !== undefined, "no 'main' panel was registered");
    assert.ok(sidebar !== undefined, "no 'sidebar.panellist' entry was registered");

    // The sidebar row dispatches by matching its id to the main panel's key; if
    // these drift apart the button routes nowhere.
    assert.equal(sidebar.options.id, panel.options.key);
    assert.equal(typeof panel.component, "function");
    assert.equal(typeof sidebar.component, "function");
    assert.equal(typeof sidebar.options.label, "function");
    assert.equal(sidebar.options.label(), "RSS");
    assert.equal(sidebar.options.order, 50);
    // The settings page is one section of its own, not rows mixed into 通用.
    assert.deepEqual([...ctx.injected].sort(), [
      "main",
      "settings.section",
      "settings.section.icon",
      "sidebar.panellist"
    ]);
    const section = settingsSection(ctx);
    assert.ok(section !== undefined, "the RSS settings page must be registered");
    assert.equal(section.options.id, "rss-reader-user");
    assert.equal(section.options.label(), "RSS 阅读器");
    assert.equal(section.options.order, 20, "after 通用 / 模型 / 插件");
  });
});

test("the settings icon uses the section id and RSS has no right-sidebar tab", async () => {
  const { exports } = await loadBundle(seedsFor(createReactShim()));
  const ctx = makeCtx();
  await withApi(() => assert.fail('registration should make no requests'), async () => {
    exports.apply(ctx);
    await settle();
  });

  const icon = ctx.registrations.find(({options}) => options.name === "settings.section.icon");
  assert.equal(icon.options.id, settingsSection(ctx).options.id);
  assert.equal(typeof icon.component, "function");
  assert.equal(ctx.tabTypes.length, 0);
});

async function openSettings(shim, exports) {
  const ctx = makeCtx();
  exports.apply(ctx);
  await settle();
  const section = settingsSection(ctx);
  assert.ok(section !== undefined, "the settings page should be registered");
  const render = () => shim.render(shim.react.createElement(section.component));
  await render();
  await settle();
  return { ctx, tree: await render() };
}

/** The select carrying a given accessible label, in a rendered settings page. */
function selectByLabel(shim, tree, label) {
  return shim.findAll(tree, "select").find((node) => node.props?.["aria-label"] === label);
}

test("RSS settings load model choices and source metadata independently, and save the model atomically", async () => {
  const shim = createReactShim();
  const {exports} = await loadBundle(seedsFor(shim));
  const prefs={translateProvider:"test",translateModel:"flash"};
  const catalog={groups:[{id:"test",models:[{id:"flash",reasoning:{efforts:[{id:"low",name:"Low"}]}}]}]};
  const output={min:256,max:384000,defaultValue:32768,modelLimit:384000,effective:32768};
  await withApi((path,call)=>({body:{ok:true,prefs:call.body || prefs,catalog,output,state:{feeds:[]}}}),async ({calls})=>{
    const {tree}=await openSettings(shim,exports);
    assert.deepEqual(calls.map(c=>c.path).sort(),["/api/rss-reader-user/feeds?view=sources","/api/rss-reader-user/models"]);
    assert.ok(shim.textContent(tree).includes("添加订阅"));
    const inputs=shim.findAll(tree,"input");
    const limit=inputs.find(node=>node.props["aria-label"]==="模型输出上限");
    assert.equal(limit.props.type,"number");
    assert.equal(limit.props.max,384000);
    assert.equal(limit.props.value,"32768");
    const sliders=inputs.filter(node=>node.props.type==="range");
    assert.deepEqual(sliders.map(node=>node.props["aria-label"]),["正文宽度","字体大小","行间距","段落间距"]);
    assert.ok(shim.textContent(tree).includes("32,768 Token"));
    assert.equal(shim.findAll(tree,"select").length,2);
    const model=selectByLabel(shim,tree,"翻译模型");
    assert.equal(model.props.value,JSON.stringify(["test","flash"]));
    const effort=selectByLabel(shim,tree,"翻译思考强度");
    effort.props.onChange({target:{value:"low"}});
    await settle();
    assert.deepEqual(calls[2],{path:"/api/rss-reader-user/models",method:"PATCH",body:{...prefs,translateEffort:"low"}});
  });
});

test("RSS typography is local, survives a fresh mount and can follow the host again", async () => {
  const saved=new Map();
  await withWindow(async win=>{
    win.localStorage={
      getItem:key=>saved.get(key)??null,
      setItem:(key,value)=>saved.set(key,value),
      removeItem:key=>saved.delete(key)
    };
    await withApi(()=>({body:{ok:true,prefs:{},catalog:{groups:[]},state:{feeds:[]}}}),async ({calls})=>{
      async function load(){
        const shim=createReactShim();
        const {exports}=await loadBundle(seedsFor(shim));
        const render=()=>shim.render(shim.react.createElement(exports.RssSettingsSection));
        await render();
        await settle();
        const tree=await render();
        const reset=shim.findAll(tree,"button").find(btn=>shim.textContent(btn)==="恢复默认");
        return {sliders:shim.findAll(tree,"input").filter(node=>node.props.type==="range"),reset};
      }
      const first=await load();
      assert.ok(first.reset.props.disabled);
      first.sliders[1].props.onChange({target:{value:"22"}});
      const restored=await load();
      assert.equal(restored.sliders[1].props.value,22);
      assert.equal(restored.sliders[1].props["aria-valuetext"],"22 px");
      restored.reset.props.onClick();
      assert.equal(saved.size,0);
      assert.equal((await load()).sliders[1].props.value,17);
      assert.ok(calls.every(call=>call.method==="GET"));
    });
  });
});

test("reader search matches loaded metadata, respects the selected source and works alongside exam filters", async t => {
  const shim = createReactShim();
  t.after(shim.unmount);
  const { exports } = await loadBundle(seedsFor(shim));
  const feeds = [
    {id:"gallery", title:"Colossal", url:"https://art.example/feed", items:[
      {id:"one", title:"A River", author:"Grace", summary:"Daylight"},
      {id:"two", title:"London", summary:"River lights"}
    ]},
    {id:"exams", title:"英语考试题", url:"dsh://rss/english-exams", items:[
      {id:"a", title:"River", examKey:"cet4", examYear:2020},
      {id:"b", title:"River", examKey:"cet6", examYear:2020},
      {id:"c", title:"River", examKey:"cet4", examYear:2021}
    ]}
  ];
  await withApi(() => ({body:{ok:true,state:{feeds}}}), async ({calls}) => {
    const render = () => shim.render(shim.react.createElement(exports.RssPanel));
    let tree = await render();
    const search = () => shim.findAll(tree,"input").find(node => node.props.type === "search");
    const change = async (node,value) => {
      node.props.onChange({target:{value}});
      tree = await render();
    };
    const stories = () => shim.findAll(tree,"button").filter(node=>node.props.className === "rss-story")
      .map(node => shim.findAll(node,"strong").map(shim.textContent).join(""));
    await change(search(), " Ｒｉｖｅｒ   COLOSSAL  ");
    assert.deepEqual(stories(),["A River","London"]);
    await change(selectByLabel(shim,tree,"订阅源"),"gallery");
    assert.equal(search().props.value,"");
    await change(search(), "Grace DAYLIGHT");
    assert.deepEqual(stories(),["A River"]);
    await change(search(), "考试");
    assert.deepEqual(stories(),[]);
    assert.match(shim.textContent(tree), /没有匹配的文章/);
    search().props.onKeyDown({key:"Escape", preventDefault(){}, stopPropagation(){}});
    tree = await render();
    assert.equal(stories().length,2);
    await change(selectByLabel(shim,tree,"订阅源"),"exams");
    await change(selectByLabel(shim,tree,"考试类别"),"cet4");
    await change(selectByLabel(shim,tree,"真题年份"),"2020");
    await change(search(),"river 2020");
    assert.equal(stories().length,1);
    await change(search(),"river 2021");
    assert.equal(stories().length,0);
    assert.deepEqual(calls.map(c=>c.path),["/api/rss-reader-user/feeds"]);
  });
});
