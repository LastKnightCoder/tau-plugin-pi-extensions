import { afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue, PluginContext } from "@tau/plugins";
import type { BackendContext } from "@tau/plugins/backend";
import definition from "../backend";
import { PiPackageManager } from "../manager";
import { object, type PiPackageSpec } from "../model";

const directories: string[] = [];
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

type Handler = (
  input: JsonValue,
  request: { signal: AbortSignal }
) => JsonValue | Promise<JsonValue>;

export async function machine(
  values = new Map<string, JsonValue>(),
  options: { root?: string; workspaceId?: string } = {}
) {
  const root = options.root ?? mkdtempSync(join(tmpdir(), "tau-pi-device-"));
  if (!options.root) directories.push(root);
  const controller = new AbortController();
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Set<(value: JsonValue) => void>>();
  const disposables: { dispose(): void | Promise<void> }[] = [];
  const transport = { blocked: false, failInstall: false, calls: 0 };
  const backendContext: BackendContext = {
    pluginId: "tau.pi-extensions",
    workspaceId: null,
    signal: controller.signal,
    register: resource => {
      disposables.push(resource);
      return resource;
    },
    process: {
      // 外部安装进程是测试边界；快照发布、登记、迁移与应用均运行真实实现。
      async run(_tool, args, options) {
        options?.signal?.throwIfAborted();
        const input = object(JSON.parse(readFileSync(String(args?.[1]), "utf8")));
        const directory = String(input.root);
        const extension = join(directory, "extension.js");
        mkdirSync(directory, { recursive: true });
        writeFileSync(extension, "export default function() {}\n");
        writeFileSync(
          join(directory, "result.json"),
          JSON.stringify(
            transport.failInstall
              ? { ok: false, error: "registry unavailable" }
              : {
                  ok: true,
                  value: {
                    resources: { extensions: [extension], skills: [], prompts: [], themes: [] },
                    packageRoots: [directory],
                    packageInfo: [{ name: "fixture", version: "1.0.0" }],
                  },
                }
          )
        );
        return { exitCode: transport.failInstall ? 1 : 0, stdout: "", stderr: "" };
      },
    },
    rpc: {
      register(method, schemas, handler) {
        handlers.set(method, (input, request) => handler(schemas.input.parse(input), request));
        return {
          dispose: () => {
            handlers.delete(method);
          },
        };
      },
      emit(event, value) {
        for (const listener of listeners.get(event) ?? []) listener(value);
      },
    },
  };
  const original = process.env.TAU_PI_EXTENSION_CACHE;
  process.env.TAU_PI_EXTENSION_CACHE = root;
  try {
    await definition.create().activate(backendContext);
  } finally {
    if (original === undefined) delete process.env.TAU_PI_EXTENSION_CACHE;
    else process.env.TAU_PI_EXTENSION_CACHE = original;
  }
  const context: Pick<PluginContext, "signal" | "storage" | "backend" | "workspaceId"> = {
    workspaceId: options.workspaceId ?? "library",
    signal: controller.signal,
    storage: {
      get: async key => values.get(key),
      set: async (key, value) => {
        values.set(key, value);
      },
      compareAndDelete: async (key, expected) => {
        if (JSON.stringify(values.get(key)) !== JSON.stringify(expected)) return false;
        return values.delete(key);
      },
      delete: async key => {
        values.delete(key);
      },
    },
    backend: {
      async call(method, input, options) {
        transport.calls++;
        if (transport.blocked) throw new Error("后台未授权");
        const handler = handlers.get(method);
        if (!handler) throw new Error("未注册的后台方法: " + method);
        return handler(input, { signal: options?.signal ?? controller.signal });
      },
      subscribe(event, listener) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)?.add(listener);
        return {
          dispose: () => {
            listeners.get(event)?.delete(listener);
          },
        };
      },
      getState: async () => ({ state: transport.blocked ? "blocked" : "running" }),
    },
  };
  const manager = new PiPackageManager(context, {
    pluginId: "tau.pi-extensions",
    entry: "agent/runtime.mjs",
    revision: "module",
  });
  const settle = async (operationId: string) => {
    await vi.waitFor(
      async () => {
        const state = object(await context.backend.call("status", { operationId })).state;
        if (state === "running") throw new Error("安装仍在进行");
      },
      { interval: 1 }
    );
  };
  const install = async (operationId: string, spec: PiPackageSpec, replace?: string) => {
    await manager.start({ operationId, spec, ...(replace ? { replace } : {}) });
    await settle(operationId);
    await manager.apply({ operationId });
  };
  cleanup.push(async () => {
    controller.abort();
    for (const resource of disposables) await resource.dispose();
  });
  return { root, values, controller, transport, context, manager, settle, install };
}
