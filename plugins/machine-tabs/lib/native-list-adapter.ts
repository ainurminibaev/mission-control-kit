// Compatibility adapter for loading bb's built-in thread-list bundle across
// both the V1 @get-bb/plugin-sdk/app format (BB <= 0.52.0) and the @get-bb/plugin
// plugin.1 format (BB >= 0.52.1).

type AnyRecord = Record<string, unknown>;

export type BundleFormat = "v1" | "plugin.1";

export interface ExtractedThreadList<TComponent> {
  component: TComponent;
  format: BundleFormat;
}

export interface RpcClient {
  call(method: string, input: unknown): Promise<AnyRecord>;
}

export interface ServiceContractLike {
  id?: string;
}

export interface NativeAppContext {
  service(contract: ServiceContractLike): unknown;
  on(eventName: string, handler: (payload: unknown) => void): () => void;
}

export interface BridgeRefs {
  current: {
    sdk: AnyRecord;
    navigate: AnyRecord;
    rpc: RpcClient;
  };
}

export interface ListenersRef {
  current: Map<string, Set<(payload: unknown) => void>>;
}

interface QuerySnapshot<T> {
  status: "loading" | "ready" | "error";
  data?: T;
  error?: Error;
}

interface ReactLike {
  createContext<T>(defaultValue: T): {
    Provider: unknown;
  };
  useContext<T>(context: { Provider: unknown }): T;
}

/** Accepts any registration call and ignores it. */
export function swallow(): unknown {
  const fn = () => undefined;
  return new Proxy(fn, { get: () => swallow(), apply: () => undefined });
}

/**
 * Extracts the sidebar thread-list component from bb's built-in thread-list
 * module default export.
 *
 * - V1 (BB <= 0.52.0): `definePluginApp(setup)` captured in `setups`; registers
 *   via `app.slots.experimental_threadList({ component })`.
 * - plugin.1 (BB >= 0.52.1): frozen descriptor `{ __bbPluginApp: true, apply(ctx) }`;
 *   registers via `ctx.threadsView.list.add({ component })`.
 */
export function extractThreadListComponent<TComponent>(
  moduleDefault: unknown,
  setups: ReadonlyMap<unknown, (app: unknown) => void>,
): ExtractedThreadList<TComponent> {
  const setup = setups.get(moduleDefault);
  if (typeof setup === "function") {
    let component: TComponent | null = null;
    setup(
      new Proxy(
        {},
        {
          get: (_target, key) =>
            key === "slots"
              ? new Proxy(
                  {},
                  {
                    get: (_slots, slot) =>
                      slot === "experimental_threadList"
                        ? (registration: { component?: TComponent }) => {
                            if (registration?.component) {
                              component = registration.component;
                            }
                          }
                        : swallow(),
                  },
                )
              : swallow(),
        },
      ),
    );
    if (component === null) {
      throw new Error("bb's thread list did not register a list.");
    }
    return { component, format: "v1" };
  }

  if (
    moduleDefault !== null &&
    typeof moduleDefault === "object" &&
    typeof (moduleDefault as AnyRecord).apply === "function"
  ) {
    let component: TComponent | null = null;
    const apply = (moduleDefault as { apply: (ctx: unknown) => void }).apply;
    apply(
      new Proxy(
        {},
        {
          get: (_target, key) =>
            key === "threadsView"
              ? new Proxy(
                  {},
                  {
                    get: (_view, member) =>
                      member === "list"
                        ? new Proxy(
                            {},
                            {
                              get: (_list, action) =>
                                action === "add"
                                  ? (registration: { component?: TComponent }) => {
                                      if (registration?.component) {
                                        component = registration.component;
                                      }
                                    }
                                  : swallow(),
                            },
                          )
                        : swallow(),
                  },
                )
              : swallow(),
        },
      ),
    );
    if (component === null) {
      throw new Error(
        "bb's thread list did not register a list via threadsView.list.add.",
      );
    }
    return { component, format: "plugin.1" };
  }

  throw new Error(
    "Unsupported bb thread list bundle format. Switch to Classic or update Machine Tabs.",
  );
}

const BRIDGE_KEY = Symbol.for("bb.machine-tabs.appContextBridge.v1");

interface AppContextBridge {
  Context: { Provider: unknown };
}

function getBridgeMap(): WeakMap<object, AppContextBridge> {
  const globals = globalThis as Record<PropertyKey, unknown>;
  let map = globals[BRIDGE_KEY] as WeakMap<object, AppContextBridge> | undefined;
  if (!(map instanceof WeakMap)) {
    map = new WeakMap<object, AppContextBridge>();
    globals[BRIDGE_KEY] = map;
  }
  return map;
}

/**
 * Installs an idempotent, React-Context-aware wrapper on
 * `runtime.useAppContext`. Outside `<Context.Provider>`, every other plugin
 * receives the untouched return value of BB's original `useAppContext()`.
 * Inside `<Context.Provider>`, BB's original hook is still called
 * unconditionally (preserving Rules of Hooks), and our adapted context is
 * returned for the embedded native thread-list instance.
 */
export function installUseAppContextBridge(runtime: AnyRecord): AppContextBridge {
  const map = getBridgeMap();
  const existing = map.get(runtime);
  if (existing) return existing;

  const reactSlot = runtime.react as AnyRecord | undefined;
  const react = (
    reactSlot && "default" in reactSlot ? reactSlot.default : reactSlot
  ) as ReactLike | undefined;
  if (!react?.createContext || !react?.useContext) {
    throw new Error("bb's plugin runtime is missing React.");
  }

  const Context = react.createContext<NativeAppContext | null>(null);
  const original =
    typeof runtime.useAppContext === "function"
      ? (runtime.useAppContext as () => unknown)
      : null;

  runtime.useAppContext = function machineTabsUseAppContext() {
    const override = react.useContext<NativeAppContext | null>(Context);
    const real = original ? original() : undefined;
    return override ?? real;
  };

  const bridge: AppContextBridge = { Context };
  map.set(runtime, bridge);
  return bridge;
}

function createLayoutService(refs: BridgeRefs) {
  return {
    current() {
      let snapshot: QuerySnapshot<AnyRecord> = { status: "loading" };
      const listeners = new Set<() => void>();
      let active = true;

      const emit = () => {
        for (const listener of listeners) listener();
      };

      refs.current.rpc.call("listPreferences", null).then(
        (data) => {
          if (!active) return;
          snapshot = { status: "ready", data };
          emit();
        },
        (cause: unknown) => {
          if (!active) return;
          snapshot = {
            status: "error",
            error: cause instanceof Error ? cause : new Error(String(cause)),
          };
          emit();
        },
      );

      return {
        getSnapshot: () => snapshot,
        subscribe(listener: () => void) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
            if (listeners.size === 0) active = false;
          };
        },
      };
    },
    set(input: unknown) {
      return refs.current.rpc.call("setPreference", input);
    },
    reset(input: unknown) {
      return refs.current.rpc.call("resetPreference", input);
    },
  };
}

function invoke(obj: unknown, method: string, ...args: unknown[]) {
  const fn = (obj as AnyRecord | undefined)?.[method];
  if (typeof fn !== "function") {
    throw new Error(`SDK method ${method} is unavailable.`);
  }
  return (fn as (...a: unknown[]) => unknown).apply(obj, args);
}

function createServiceAdapter(contractId: string, refs: BridgeRefs): unknown {
  if (
    contractId === "thread-list/layout" ||
    contractId === "thread-list:layout" ||
    contractId.endsWith("/layout")
  ) {
    return createLayoutService(refs);
  }

  // BB has shipped these contracts both as `@bb/composer` and as plain `composer`.
  switch (contractId.replace(/^@bb\//, "")) {
    case "threads":
      return {
        update: (threadId: string, patch: AnyRecord) =>
          invoke(refs.current.sdk.threads, "update", { threadId, ...patch }),
        pin: (threadId: string) =>
          invoke(refs.current.sdk.threads, "pin", { threadId }),
        unpin: (threadId: string) =>
          invoke(refs.current.sdk.threads, "unpin", { threadId }),
        reorderPinned: (threadId: string, opts: AnyRecord) =>
          invoke(refs.current.sdk.threads, "reorderPinned", {
            threadId,
            ...opts,
          }),
        archive: (threadId: string) =>
          invoke(refs.current.sdk.threads, "archive", { threadId }),
        unarchive: (threadId: string) =>
          invoke(refs.current.sdk.threads, "unarchive", { threadId }),
        delete: (threadId: string, opts?: AnyRecord) =>
          invoke(refs.current.sdk.threads, "delete", { threadId, ...opts }),
        markRead: (threadId: string) =>
          invoke(refs.current.sdk.threads, "markRead", { threadId }),
        markUnread: (threadId: string) =>
          invoke(refs.current.sdk.threads, "markUnread", { threadId }),
        get: (threadId: string, opts?: AnyRecord) =>
          invoke(refs.current.sdk.threads, "get", { threadId, ...opts }),
        relationships: {
          ancestors: (input: unknown) =>
            invoke(
              refs.current.sdk.threads,
              "experimental_listAncestors",
              input,
            ),
          descendants: (input: unknown) =>
            invoke(
              refs.current.sdk.threads,
              "experimental_listDescendants",
              input,
            ),
        },
      };

    case "thread-sections":
      return {
        create: (input: unknown) =>
          invoke(refs.current.sdk.threadSections, "create", input),
        update: (input: unknown) =>
          invoke(refs.current.sdk.threadSections, "update", input),
        delete: (input: unknown) =>
          invoke(refs.current.sdk.threadSections, "delete", input),
      };

    case "projects":
      return {
        update: (projectId: string, patch: AnyRecord) =>
          invoke(refs.current.sdk.projects, "update", { projectId, ...patch }),
        delete: (projectId: string) =>
          invoke(refs.current.sdk.projects, "delete", { projectId }),
      };

    case "environments":
      return {
        update: (environmentId: string, patch: AnyRecord) =>
          invoke(refs.current.sdk.environments, "update", {
            environmentId,
            ...patch,
          }),
      };

    case "hosts":
      return {
        update: (hostId: string, patch: AnyRecord) =>
          invoke(refs.current.sdk.hosts, "update", { hostId, ...patch }),
      };

    case "composer":
      return {
        active: () => null,
        insert: () => false,
        focus: () => false,
        open: (opts?: AnyRecord) => {
          const nav = refs.current.navigate;
          if (opts === undefined) {
            return invoke(nav, "toCompose");
          }
          const { replacePrompt, ...rest } = opts;
          return invoke(
            nav,
            "toCompose",
            replacePrompt === undefined
              ? rest
              : { ...rest, experimental_replacePrompt: replacePrompt },
          );
        },
      };

    case "navigate":
      return {
        toThread: (...args: unknown[]) =>
          invoke(refs.current.navigate, "toThread", ...args),
        toProject: (arg: unknown) =>
          invoke(refs.current.navigate, "toProject", arg),
        toPluginPanel: (id: unknown, opts?: AnyRecord) => {
          const { search, ...rest } = opts ?? {};
          return invoke(
            refs.current.navigate,
            "toPluginPanel",
            id,
            search === undefined ? opts : { ...rest, experimental_search: search },
          );
        },
        openUrl: (arg: unknown) =>
          invoke(refs.current.navigate, "openUrl", arg),
        toSettings: (arg: unknown) =>
          invoke(refs.current.navigate, "experimental_toSettings", arg),
        toPluginManagement: (arg: unknown) =>
          invoke(refs.current.navigate, "experimental_toPluginManagement", arg),
        threadHref: (...args: unknown[]) =>
          invoke(refs.current.navigate, "experimental_threadHref", ...args),
        settingsHref: (arg: unknown) =>
          invoke(refs.current.navigate, "experimental_settingsHref", arg),
        openFilePreview: (arg: unknown) =>
          invoke(refs.current.navigate, "experimental_openFilePreview", arg),
        openFileExternally: (arg: unknown) =>
          invoke(refs.current.navigate, "experimental_openFileExternally", arg),
        openTerminal: (arg: unknown) =>
          invoke(refs.current.navigate, "experimental_openTerminal", arg),
      };

    default:
      console.warn(`[machine-tabs] Unknown thread-list service "${contractId}"`);
      return {};
  }
}

/**
 * Builds a stable `@get-bb/plugin` AppContext object backed by V1 SDK hooks
 * (`useSdk`, `useNavigate`, and our wrapped `useRpc` / `useRealtime`).
 */
export function createNativeAppContext(
  refs: BridgeRefs,
  listenersRef: ListenersRef,
): NativeAppContext {
  const cache = new Map<string, unknown>();

  return {
    service(contract: ServiceContractLike) {
      const id = typeof contract?.id === "string" ? contract.id : "";
      if (cache.has(id)) return cache.get(id);
      const adapter = createServiceAdapter(id, refs);
      cache.set(id, adapter);
      return adapter;
    },
    on(eventName: string, handler: (payload: unknown) => void) {
      let set = listenersRef.current.get(eventName);
      if (!set) {
        set = new Set();
        listenersRef.current.set(eventName, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
        if (set?.size === 0) {
          listenersRef.current.delete(eventName);
        }
      };
    },
  };
}

/**
 * Normalizes V1 thread-list slot props for BB 0.52.1+ plugin.1 `threadsView.list`
 * components: V1 passes `experimental_scrollElement`, while `plugin.1` expects
 * `scrollElement: HTMLElement | null` (and checks `=== null`, not `== null`).
 */
export function normalizePlugin1ListProps<T extends AnyRecord>(props: T): T {
  return {
    ...props,
    activeThreadId: props.activeThreadId ?? null,
    isCompactViewport: props.isCompactViewport ?? null,
    scrollElement:
      props.scrollElement ?? props.experimental_scrollElement ?? null,
  };
}

/** Dispatches a preference realtime event to all layout/changed listeners. */
export function dispatchLayoutChanged(
  listenersRef: ListenersRef,
  payload: unknown,
): void {
  for (const [eventName, set] of listenersRef.current) {
    if (
      eventName === "thread-list/layout/changed" ||
      eventName === "thread-list:layout/changed" ||
      eventName.endsWith("/layout/changed")
    ) {
      for (const handler of [...set]) {
        handler(payload);
      }
    }
  }
}
