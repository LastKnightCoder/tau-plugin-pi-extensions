import type { PluginContext, JsonValue } from "@tau/plugins";
import type { PreparedAgentExtension, AgentRuntimeModuleRef } from "@tau/plugins/agent";
import { agentJson } from "@tau/plugins/agent-protocol";
import {
  object,
  text,
  parseSelections,
  parseInstallRequest,
  parseInstallJobs,
  parseLocalPackages,
  portableSpec,
  type InstallJob,
  type InstalledPackage,
  type PackageSelection,
  type PackageView,
} from "./model";

export class PiPackageManager {
  private changes = Promise.resolve();
  constructor(
    private readonly context: Pick<PluginContext, "signal" | "storage" | "backend" | "workspaceId">,
    private readonly runtimeModule: AgentRuntimeModuleRef
  ) {}

  private configuration(
    update?: (current: PackageSelection[]) => Promise<PackageSelection[]> | PackageSelection[]
  ): Promise<PackageSelection[]> {
    const pending = this.changes.then(async () => {
      this.context.signal.throwIfAborted();
      const stored = await this.context.storage.get("package-selections");
      const legacy = await this.context.storage.get("packages");
      const current = parseSelections(stored === undefined ? legacy : stored);
      const next = update ? await update(current) : current;
      this.context.signal.throwIfAborted();
      if (
        JSON.stringify(stored) !== JSON.stringify(next) &&
        (stored !== undefined || legacy !== undefined || update)
      )
        await this.context.storage.set("package-selections", agentJson(next));
      return next;
    });
    this.changes = pending.then(
      () => undefined,
      () => undefined
    );
    return pending;
  }

  private call(method: string, value: Record<string, unknown>, signal = this.context.signal) {
    return this.context.backend.call(
      method,
      agentJson({ ...value, workspaceId: this.context.workspaceId }),
      { signal }
    );
  }

  private async local(selections: PackageSelection[], signal = this.context.signal) {
    const legacyJobs = parseInstallJobs(await this.context.storage.get("install-jobs"));
    const legacySelections = await this.context.storage.get("packages");
    const state = object(
      await this.call(
        "local-state",
        { selections, legacyJobs, ...(legacySelections === undefined ? {} : { legacySelections }) },
        signal
      )
    );
    if (Array.isArray(state.imported) && state.imported.length) {
      const imported = new Set(state.imported.map(text));
      const pending = this.changes.then(async () => {
        const remaining = parseInstallJobs(await this.context.storage.get("install-jobs")).filter(
          job => !imported.has(job.operationId)
        );
        this.context.signal.throwIfAborted();
        if (remaining.length) await this.context.storage.set("install-jobs", agentJson(remaining));
        else await this.context.storage.delete("install-jobs");
      });
      this.changes = pending.catch(() => undefined);
      await pending;
    }
    if (Array.isArray(state.importedSelections) && state.importedSelections.length) {
      const imported = new Set(state.importedSelections.map(text));
      const pending = this.changes.then(async () => {
        const stored = await this.context.storage.get("packages");
        if (!Array.isArray(stored)) return;
        const remaining = stored.filter(
          value => !imported.has(text(object(object(value).package).installationId))
        );
        this.context.signal.throwIfAborted();
        if (remaining.length) await this.context.storage.set("packages", remaining);
        else await this.context.storage.delete("packages");
      });
      this.changes = pending.catch(() => undefined);
      await pending;
    }
    if (!Array.isArray(state.available)) throw new Error("本机 Pi 扩展状态无效");
    return {
      packages: parseLocalPackages(state.packages),
      jobs: parseInstallJobs(state.jobs),
      available: new Set(state.available.map(text)),
    };
  }

  async selections(signal = this.context.signal): Promise<PackageView[]> {
    return this.views(await this.configuration(), signal);
  }

  private async views(selections: PackageSelection[], signal: AbortSignal): Promise<PackageView[]> {
    const local = await this.local(selections, signal);
    return selections.map(selection => ({
      ...selection,
      local: local.packages.find(item => item.selectionId === selection.id),
      installed: local.available.has(selection.id),
    }));
  }

  /** 旧任务只在拥有安装目录的电脑导入；新任务始终由本机后台持久化。 */
  async jobs(): Promise<InstallJob[]> {
    return (await this.local(await this.configuration())).jobs;
  }

  async dismiss(operationId: string): Promise<void> {
    await this.call("dismiss", { operationId });
  }

  async start(input: JsonValue) {
    const value = object(input),
      operationId = text(value.operationId);
    const request = parseInstallRequest(value);
    const selections = await this.configuration();
    const local =
      value.replace === undefined && portableSpec(request.spec) === undefined
        ? await this.local(selections)
        : undefined;
    const replace =
      value.replace === undefined
        ? (selections.find(
            item =>
              item.spec && JSON.stringify(item.spec) === JSON.stringify(portableSpec(request.spec))
          )?.id ??
          local?.packages.find(
            item =>
              selections.some(selection => selection.id === item.selectionId) &&
              JSON.stringify(item.spec) === JSON.stringify(request.spec)
          )?.selectionId)
        : text(value.replace);
    if (replace && !selections.some(item => item.id === replace))
      throw new Error("原扩展来源已被移除");
    const previousSpec = selections.find(item => item.id === replace)?.spec;
    return this.call("install", {
      operationId,
      ...request,
      selectionId: replace ?? operationId,
      ...(replace ? { replace } : {}),
      ...(previousSpec === undefined ? {} : { previousSpec }),
    });
  }

  async apply(input: JsonValue) {
    const operationId = text(object(input).operationId);
    const job = (await this.jobs()).find(item => item.operationId === operationId);
    if (!job) return null;
    let applied: InstalledPackage | undefined;
    await this.configuration(async current => {
      const existing = current.find(item => item.id === job.selectionId);
      const spec = portableSpec(job.spec);
      if (job.replace && !existing) throw new Error("原扩展来源已被移除");
      if (
        job.replace &&
        JSON.stringify(existing?.spec) !== JSON.stringify(job.previousSpec) &&
        JSON.stringify(existing?.spec) !== JSON.stringify(spec)
      )
        throw new Error("扩展来源已改变，请按新来源重新安装");
      const [local] = parseLocalPackages([await this.call("apply", { operationId })]);
      applied = local.package;
      if (existing && JSON.stringify(existing.spec) === JSON.stringify(spec)) return current;
      const selection = {
        id: job.selectionId,
        name: local.package.summary.name,
        enabled: existing?.enabled ?? true,
        ...(spec === undefined ? {} : { spec }),
      };
      return existing
        ? current.map(item => (item.id === selection.id ? selection : item))
        : [...current, selection];
    });
    await this.dismiss(operationId);
    console.info("[pi-extension] selection.applied", { operationId, selectionId: job.selectionId });
    return agentJson(applied ?? null);
  }

  async edit(input: JsonValue) {
    const value = object(input),
      id = text(value.selectionId);
    if (value.remove !== true && typeof value.enabled !== "boolean")
      throw new Error("需要启用状态或移除操作");
    await this.configuration(current => {
      if (!current.some(item => item.id === id)) throw new Error("扩展来源已被移除");
      return value.remove === true
        ? current.filter(item => item.id !== id)
        : current.map(item =>
            item.id === id ? { ...item, enabled: value.enabled as boolean } : item
          );
    });
    console.info("[pi-extension] selection.changed", {
      selectionId: id,
      removed: value.remove === true,
    });
    return null;
  }

  async restore(selection: PackageSelection): Promise<void> {
    // 界面传来的是含本机状态的视图，写回前只取同步配置字段。
    const [configuration] = parseSelections([selection]);
    await this.configuration(current =>
      current.some(item => item.id === configuration.id) ? current : [...current, configuration]
    );
  }

  async bundles(signal: AbortSignal): Promise<PreparedAgentExtension[]> {
    const configuration = (await this.configuration()).filter(item => item.enabled);
    if (!configuration.length) return [];
    const selected = await this.views(configuration, signal);
    const bundles: PreparedAgentExtension[] = [];
    for (const item of selected) {
      if (!item.installed || !item.local) {
        console.warn("[pi-extension] selection.not-installed", { selectionId: item.id });
        continue;
      }
      const installed = item.local.package;
      await this.call("inspect", installed, signal);
      bundles.push({
        providerId: "packages",
        extensionId: installed.installationId,
        revision: installed.revision,
        configurationRevision: installed.revision,
        runtimeModule: this.runtimeModule,
        source: agentJson(installed),
        contracts: [{ id: "tau.engine.pi", major: 1, minMinor: 0 }],
        resources: [],
      });
    }
    return bundles;
  }
}
