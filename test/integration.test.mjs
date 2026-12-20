/**
 * dsh-rss-reader-user — end-to-end integration test.
 *
 * Boots the plugin's host half on a real Cordis context with the harness's own
 * `WebServer` service, then drives the HTTP API over a real loopback socket.
 * This is the layer the unit tests cannot reach: route registration against the
 * real service, real request parsing, real response serialization, and the
 * plugin's own startup effect.
 *
 * The webserver package resolves from the DSH installation rather than the
 * plugin's dependencies (the harness injects it in a real boot), so this test
 * skips cleanly when it is not resolvable.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { Service } from "@deepseek-ai/cordis";
import { Config, apply } from "../lib/index.js";
import { API_PREFIX } from "../lib/api.js";

const scratchDirs = [];
after(async () => {
  for (const dir of scratchDirs) await rm(dir, { recursive: true, force: true, maxRetries: 4 });
});

/**
 * Directory names a package could be resolved from.
 *
 * Deliberately spawn-free: shelling out to `npm root -g` would make the suite
 * depend on a subprocess being permitted, and on npm specifically. Each entry is
 * a directory whose `node_modules` is searched, so the layout of both a global
 * install and a Windows `%APPDATA%\npm` one is covered.
 *
 * @returns {string[]} candidate directories.
 */
function globalSearchDirs() {
  const dirs = [];
  const appData = process.env.APPDATA;
  if (typeof appData === "string" && appData.length > 0) dirs.push(join(appData, "npm", "node_modules"));
  // A Unix/macOS prefix install: <prefix>/bin/node -> <prefix>/lib/node_modules.
  dirs.push(join(dirname(process.execPath), "..", "lib", "node_modules"));
  dirs.push("/usr/local/lib/node_modules", "/usr/lib/node_modules");
  // The harness is built from packages in its own tree, so look there too.
  for (const root of [...dirs]) {
    const dshDir = join(root, "@deepseek-ai", "dsh");
    if (existsSync(dshDir)) dirs.push(join(dshDir, "node_modules"));
  }
  return [...new Set(dirs)];
}

/**
 * Resolve the harness's webserver package.
 * @returns {Promise<object | null>} the module, or null when unavailable.
 */
async function loadWebServer() {
  try {
    return await import("@deepseek-ai/dsh-host-webserver");
  } catch {
    // Fall back to the DSH installation's own dependency tree, located from the
    // environment rather than a hard-coded path — a fixed absolute path made
    // this test pass on exactly one machine.
    try {
      const { createRequire } = await import("node:module");
      const { pathToFileURL } = await import("node:url");
      const require = createRequire(import.meta.url);
      const dirs = globalSearchDirs().filter((dir) => existsSync(dir));
      for (const dir of dirs) {
        try {
          const resolved = require.resolve("@deepseek-ai/dsh-host-webserver", { paths: [dir] });
          return await import(pathToFileURL(resolved).href);
        } catch {
          // Try the next candidate location.
        }
      }
      return null;
    } catch {
      return null;
    }
  }
}

/**
 * A minimal service registry standing in for the Cordis root context.
 *
 * `Service` instances need a real context to register against; this provides
 * the `reflect.provide` / `get` contract the webserver's constructor uses, plus
 * the `effect` and `inject` helpers the plugin calls.
 */
function makeContext() {
  const services = new Map();
  const effects = [];
  const ctx = {
    services,
    // Exercise the real web server with a local test peer and its request middleware.
    bail(_scope, event) {
      if (event === "webserver/authorize") return { kind: "allow", peer: { signal: new AbortController().signal } };
    },
    waterfall(_scope, _event, ...args) { return args.at(-1)(); },
    effects,
    reflect: {
      provide(name, value) {
        services.set(name, value);
        return () => services.delete(name);
      },
      get(name) {
        return services.get(name);
      }
    },
    get(name) {
      return services.get(name);
    },
    effect(callback) {
      const dispose = callback();
      effects.push(dispose);
      return dispose;
    },
    inject(names, callback) {
      callback(ctx);
    },
    on() {
      return () => {};
    },
    logger: { warn() {} }
  };
  return ctx;
}

/**
 * A context double recording the plugin's registrations.
 *
 * Like the host test's double, this enforces Cordis's inject rule: a bare read
 * of an undeclared service throws, so the plugin cannot pass here while failing
 * a real profile boot.
 */
function makeHarness() {
  const tools = [];
  const commands = [];
  const sections = [];
  const routes = [];
  const injected = [];
  const ctx = {
    _injected: injected,
    logger: { warn() {} },
    effect(callback) {
      callback();
      return () => {};
    },
    inject(services, callback) {
      for (const service of services) injected.push(service);
      callback(ctx);
    }
  };
  /** Attach a service behind an inject-declaration check. */
  const provide = (name, value) => {
    Object.defineProperty(ctx, name, {
      enumerable: true,
      get() {
        if (!injected.includes(name)) throw new Error(`cannot get property "${name}" without inject`);
        return value;
      }
    });
  };
  provide("tools", { register: (tool) => tools.push(tool) });
  provide("commands", { register: (command) => commands.push(command) });
  provide("systemPrompt", { section: (section) => sections.push(section) });
  // webServer is assigned AFTER the harness is built (the tests replace it with
  // the real webserver), so it stays a plain writable property. The inject rule
  // for it is pinned by the host unit test.
  ctx.webServer = { register: (route) => { routes.push(route); return () => {}; } };
  return { ctx, tools, commands, sections, routes, injected };
}

const webserver = await loadWebServer();
const skip = webserver === null ? "the harness webserver package is not resolvable here" : false;

/** Start a real webserver on an ephemeral port and return it with its port. */
async function startServer() {
  const WebServer = webserver.WebServer;
  const ctx = makeContext();
  const server = new WebServer(ctx, WebServer.Config({
    host: "127.0.0.1",
    port: 0,
    compression: "none"
  }));
  // The harness activates services through Cordis's init hook; calling it
  // directly is what binds the socket in a real boot.
  const init = server[Service.init];
  if (typeof init !== "function") throw new Error("WebServer exposes no Service.init hook");
  await init.call(server);
  return { server, ctx, port: server.port };
}

/**
 * Close a webserver started by {@link startServer}.
 *
 * Teardown also lives behind a Cordis `Service` symbol, and the underlying
 * `server.close()` waits for open connections — so the sockets are destroyed
 * explicitly to keep teardown prompt.
 *
 * @param {object} server - the webserver instance.
 * @returns {Promise<void>} resolves once the socket is released.
 */
async function stopServer(server) {
  const stop = server[Service.stop];
  if (typeof stop === "function") {
    await stop.call(server);
    return;
  }
  server.server?.closeAllConnections?.();
  await new Promise((resolve) => (server.server === undefined ? resolve() : server.server.close(resolve)));
}

test("the API answers real HTTP requests over a loopback socket", { skip }, async () => {
  const { server, port } = await startServer();
  const dir = await mkdtemp(join(tmpdir(), "rss-reader-user-e2e-"));
  scratchDirs.push(dir);

  const harness = makeHarness();
  harness.ctx.webServer = server;
  apply(harness.ctx, Config({ storeFile: join(dir, "feeds.json"), refreshMinutes: 0 }));

  try {
    const state = await fetch(`http://127.0.0.1:${port}${API_PREFIX}/feeds`);
    assert.equal(state.status, 200);
    const snapshot = await state.json();
    assert.equal(snapshot.ok, true);
    assert.deepEqual(snapshot.state.feeds, []);
  } finally {
    await stopServer(server);
  }
});

test("adding a feed over HTTP persists it to disk", { skip }, async () => {
  const { server, port } = await startServer();
  const dir = await mkdtemp(join(tmpdir(), "rss-reader-user-e2e-"));
  scratchDirs.push(dir);
  const storeFile = join(dir, "feeds.json");

  const harness = makeHarness();
  harness.ctx.webServer = server;
  apply(harness.ctx, Config({ storeFile, refreshMinutes: 0 }));

  // The feed body is served from a second loopback server, so the whole path
  // (HTTP client -> parser -> store -> HTTP API) runs for real.
  const { createServer } = await import("node:http");
  const feedServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/rss+xml" });
    res.end("<rss version='2.0'><channel><title>E2E Feed</title><link>https://e2e.test/</link>"
      + "<item><title>E2E Item</title><link>https://e2e.test/1</link><description>hello</description></item>"
      + "</channel></rss>");
  });
  await new Promise((resolve) => feedServer.listen(0, "127.0.0.1", resolve));
  const feedPort = feedServer.address().port;

  try {
    const added = await fetch(`http://127.0.0.1:${port}${API_PREFIX}/feeds`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: `http://127.0.0.1:${feedPort}/feed.xml` })
    });
    assert.equal(added.status, 201);
    const result = await added.json();
    assert.equal(result.ok, true);
    assert.equal(result.created, true);
    assert.equal(result.outcome.ok, true, `refresh failed: ${result.outcome.error}`);
    assert.equal(result.outcome.added, 1);
    assert.equal(result.state.feeds.length, 1);
    assert.equal(result.state.feeds[0].items.length, 1);
    assert.equal(result.state.feeds[0].items[0].title, "E2E Item");

    // The refresh must have written through to disk.
    const { readFile } = await import("node:fs/promises");
    const persisted = JSON.parse(await readFile(storeFile, "utf8"));
    assert.equal(persisted.feeds.length, 1);
    assert.equal(persisted.feeds[0].items.length, 1);
  } finally {
    await new Promise((resolve) => feedServer.close(resolve));
    await stopServer(server);
  }
});

test("two mounts on one webserver collide loudly instead of silently", { skip }, async () => {
  const { server, port } = await startServer();
  const dir = await mkdtemp(join(tmpdir(), "rss-reader-user-e2e-"));
  scratchDirs.push(dir);

  const first = makeHarness();
  first.ctx.webServer = server;
  apply(first.ctx, Config({ storeFile: join(dir, "a.json"), refreshMinutes: 0 }));

  // A second mount is exactly the double-registration a stray manual
  // cordis.patch.yml row would cause; it must fail rather than half-work.
  const second = makeHarness();
  second.ctx.webServer = server;
  assert.throws(
    () => apply(second.ctx, Config({ storeFile: join(dir, "b.json"), refreshMinutes: 0 })),
    /duplicate exact route/
  );

  try {
    const health = await fetch(`http://127.0.0.1:${port}${API_PREFIX}/feeds`);
    assert.equal(health.status, 200, "the first mount keeps serving");
  } finally {
    await stopServer(server);
  }
});
