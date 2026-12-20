/** DSH RSS reader: feed updates, article rendering and translation. */
import z from "@deepseek-ai/schemastery";
import { registerApi } from "./api.js";
import { FeedStore, defaultStorePath } from "./store.js";
import { RefreshCoordinator } from "./refresh.js";
import { DEFAULT_FEEDS } from "./defaults.js";
import { DEFAULT_TARGET, DEFAULT_TRANSLATE_MAX_TOKENS, DEFAULT_TRANSLATE_TIMEOUT_MS, OUTPUT_MIN, OUTPUT_MAX, translateItem } from "./translate.js";

/** Plugin identity for the loader. */
export const name = "rss-reader-user";

/** Services used when present; the plugin still loads without them. */
export const inject = [];

/** Loader configuration schema. */
export const Config = z.object({
  /** Where the subscription document lives; defaults to `$DSH_HOME/rss-reader-user/feeds.json`. */
  storeFile: z.string().default(""),
  /** Background refresh interval in minutes; 0 disables the timer. */
  refreshMinutes: z.number().min(0).default(0),
  /** Refresh every feed once at startup. */
  refreshOnStart: z.boolean().default(false),
  /** Per-request timeout. */
  timeoutMs: z.number().min(1000).default(20000),
  /** Response size cap in bytes. */
  maxBytes: z.number().min(1024).default(8 * 1024 * 1024),
  /** Parallel feeds per refresh batch. */
  concurrency: z.number().min(1).default(4),
  /** Items retained per feed. */
  maxItemsPerFeed: z.number().min(1).default(100),
  /** Subscription cap. */
  maxFeeds: z.number().min(1).default(200),
  /** Serve the web API and the panel. */
  webApi: z.boolean().default(true),
  /** Enable the one-click translate action. */
  translate: z.boolean().default(true),
  /** Default target language code for translations. */
  translateTarget: z.string().default(DEFAULT_TARGET),
  /** Model provider for translation; empty reuses the session's default model. */
  translateProvider: z.string().default(""),
  /** Model id for translation; empty reuses the session's default model. */
  translateModel: z.string().default(""),
  /**
   * Thinking intensity for translation; empty leaves the model's own default.
   *
   * A reasoning model spends this budget before writing anything, so "high"
   * makes a long article's translation much more likely to hit the output cap.
   */
  translateEffort: z.string().default(""),
  /** Maximum idle time before or between translation deltas, per part. */
  translateTimeoutMs: z.number().min(1000).default(DEFAULT_TRANSLATE_TIMEOUT_MS),
  /** Per-call output budget, including any reasoning charged by the model. */
  translateMaxTokens: z.number().step(1).min(OUTPUT_MIN).max(OUTPUT_MAX).default(DEFAULT_TRANSLATE_MAX_TOKENS)
});

/**
 * Apply the plugin.
 *
 * @param {import("@deepseek-ai/cordis").Context} ctx - harness context.
 * @param {ReturnType<typeof Config>} config - validated config.
 */
export function apply(ctx, config) {
  const storeFile = config.storeFile.length > 0 ? config.storeFile : defaultStorePath();
  const store = new FeedStore({
    file: storeFile,
    defaults: config.storeFile ? [] : DEFAULT_FEEDS,
    maxItemsPerFeed: config.maxItemsPerFeed,
    maxFeeds: config.maxFeeds
  });
  const coordinator = new RefreshCoordinator();
  let timer;
  let disposed = false;

  const fetchOptions = {
    timeoutMs: config.timeoutMs,
    maxBytes: config.maxBytes,
    concurrency: config.concurrency
  };

  let llmService;
  let defaultModel;
  if (config.translate) {
    ctx.inject(["llm"], (llmCtx) => {
      llmService = llmCtx.llm;
    });
    // `agentDefaultModel` is absent in headless compositions, so it is injected
    // separately and its absence is tolerated.
    try {
      ctx.inject(["agentDefaultModel"], (modelCtx) => {
        defaultModel = modelCtx.agentDefaultModel;
      });
    } catch {
      defaultModel = undefined;
    }
  }
  const translateRoute = () => {
    const prefs = store.prefs();
    const prefProvider = typeof prefs.translateProvider === "string" ? prefs.translateProvider : "";
    const prefModel = typeof prefs.translateModel === "string" ? prefs.translateModel : "";
    const prefEffort = typeof prefs.translateEffort === "string" ? prefs.translateEffort : "";

    let provider = "";
    let model = "";
    if (prefProvider.length > 0 && prefModel.length > 0) {
      provider = prefProvider;
      model = prefModel;
    } else if (config.translateProvider.length > 0 && config.translateModel.length > 0) {
      provider = config.translateProvider;
      model = config.translateModel;
    } else {
      try {
        const selection = defaultModel?.currentSelection?.();
        if (selection?.provider !== undefined && selection?.model !== undefined) {
          provider = selection.provider;
          model = selection.model;
        }
      } catch {
        /* fall through to the unavailable state */
      }
    }
    // An unchosen intensity stays empty: the adapter's own default is the right
    // answer then, and naming one here would override a deployment's choice.
    const effort = prefEffort.length > 0 ? prefEffort : config.translateEffort;
    return { provider, model, effort, maxTokens: prefs.translateMaxTokens ?? config.translateMaxTokens };
  };

  // DSH's pi-ai adapter exposes the model's configured maxTokens as
  // defaultMaxTokens. Respect it when a reader switches to a smaller model.
  async function outputLimits(route) {
    let modelLimit = null;
    if (route.provider && route.model && typeof llmService?.resolveModelInfo === "function") {
      try {
        const info = await llmService.resolveModelInfo(route.provider, route.model);
        const limit = info?.maxOutputTokens ?? info?.maxTokens ?? info?.defaultMaxTokens;
        if (Number.isSafeInteger(limit) && limit > 0) modelLimit = limit;
      } catch {
        // Adapters without metadata can still translate.
      }
    }
    const max = Math.min(modelLimit ?? OUTPUT_MAX, OUTPUT_MAX);
    return {
      min: OUTPUT_MIN, max, modelLimit,
      defaultValue: config.translateMaxTokens,
      effective: Math.min(route.maxTokens, max)
    };
  }

  /**
   * The translator surface handed to the API: `describe()` reports availability
   * (so the UI can hide the action) and `translate()` performs one call.
   */
  const translator = config.translate ? {
    defaultTarget: config.translateTarget || DEFAULT_TARGET,
    outputLimits: () => outputLimits(translateRoute()),
    describe() {
      const route = translateRoute();
      if (llmService === undefined || llmService === null) {
        return { available: false, reason: "DSH 模型服务尚未就绪，请稍后重试。" };
      }
      if (route.provider.length === 0 || route.model.length === 0) {
        return { available: false, reason: "请在「设置 → RSS 阅读器」中选择翻译模型。" };
      }
      return { available: true, provider: route.provider, model: route.model };
    },
    async translate(input) {
      const route = translateRoute();
      const { effective } = await outputLimits(route);
      return translateItem(
        { llm: llmService, provider: route.provider, model: route.model, effort: route.effort },
        {
          ...input,
          target: input.target ?? config.translateTarget,
          timeoutMs: config.translateTimeoutMs,
          maxTokens: effective
        }
      );
    }
  } : undefined;
  const resolveModelCatalog = async () => {
    // DSH moved the catalog out of the session controller in newer versions.
    for (const [service, method] of [["modelController", "catalog"], ["sessionController", "modelCatalog"]]) {
      try {
        const controller = ctx.get(service);
        if (typeof controller?.[method] !== "function") continue;
        const catalog = await controller[method]();
        if (Array.isArray(catalog?.groups) && catalog.groups.length) return { ok: true, catalog };
      } catch (error) {
        // A broken provider lookup must not hide the ones that work, but if the
        // whole projection fails the registry below is still worth trying.
        ctx.logger?.warn?.(`[rss-reader-user] model catalog failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (llmService === undefined || llmService === null) {
      return { ok: false, error: "LLM 服务没有挂载在这个 profile 里，无法列出可选模型" };
    }
    try {
      const providers = llmService.listProviders();
      const groups = [];
      for (const provider of providers) {
        let models = [];
        try {
          const listed = await llmService.listModels(provider.id);
          models = await Promise.all((listed ?? []).map(async ({ id, name, reasoning }) => {
            if (!reasoning && typeof llmService.resolveModelInfo === "function") {
              try {
                reasoning = (await llmService.resolveModelInfo(provider.id, id))?.reasoning;
              } catch { /* A model with missing metadata is still selectable. */ }
            }
            return { id, name, ...(reasoning ? { reasoning } : {}) };
          }));
        } catch {
          models = [];
        }
        groups.push({ id: provider.id, name: provider.name, models });
      }
      return { ok: true, catalog: { groups } };
    } catch (error) {
      return { ok: false, error: `无法读取模型目录：${error instanceof Error ? error.message : String(error)}` };
    }
  };

  // ── startup ────────────────────────────────────────────────────────────
  ctx.effect(() => {
    let cancelled = false;
    void (async () => {
      await store.load();
      if (cancelled || disposed) return;
      if (config.refreshOnStart && store.list().length > 0) {
        void coordinator.run(store, fetchOptions);
      }
    })().catch((error) => {
      ctx.logger?.warn?.(`[rss-reader-user] failed to load subscriptions: ${error instanceof Error ? error.message : String(error)}`);
    });

    return () => {
      cancelled = true;
      disposed = true;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      void store.dispose();
    };
  }, "rss-reader-user: store lifecycle");

  // ── background refresh ─────────────────────────────────────────────────
  if (config.refreshMinutes > 0) {
    ctx.effect(() => {
      const intervalMs = Math.max(60_000, config.refreshMinutes * 60_000);
      timer = setInterval(() => {
        if (disposed || store.list().length === 0) return;
        void coordinator.run(store, fetchOptions).catch(() => {
          /* per-feed errors are already recorded on the store */
        });
      }, intervalMs);
      // The timer must not keep the process alive on its own.
      timer.unref?.();
      return () => {
        if (timer !== undefined) clearInterval(timer);
        timer = undefined;
      };
    }, "rss-reader-user: refresh timer");
  }
  // ── web API (web profile only) ─────────────────────────────────────────
  if (config.webApi) {
    ctx.inject(["webServer"], (apiCtx) => {
      apiCtx.effect(() => {
        const disposers = registerApi(apiCtx, {
          store,
          coordinator,
          translator,
          fetchOptions,
          modelCatalog: resolveModelCatalog
        });
        return () => {
          for (const dispose of disposers) dispose();
        };
      }, "rss-reader-user: http api");
    });
  }
}
