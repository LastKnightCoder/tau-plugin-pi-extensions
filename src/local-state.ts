import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { publishFile } from "./files";
import { digest, readPackage } from "./snapshot";
import {
  object,
  parseInstallJobs,
  parseInstallRequest,
  parseLocalPackages,
  parseSnapshot,
  portableSpec,
  text,
  type InstallJob,
  type InstalledPackage,
  type LocalPackage,
  type LegacySelection,
  type PackageSelection,
} from "./model";

interface State {
  packages: LocalPackage[];
  jobs: InstallJob[];
}

/** 安装登记与任务只写本机文件，按资料库隔离，不进入插件同步存储。 */
export class PiLocalState {
  private readonly file: string;

  constructor(
    private readonly cacheRoot: string,
    workspaceId: string
  ) {
    this.file = join(cacheRoot, "state", digest(text(workspaceId)) + ".json");
  }

  read(): State {
    if (!existsSync(this.file)) return { packages: [], jobs: [] };
    const value = object(JSON.parse(readFileSync(this.file, "utf8")));
    if (value.formatVersion !== 1) throw new Error("不支持的本机 Pi 扩展记录格式");
    return { packages: parseLocalPackages(value.packages), jobs: parseInstallJobs(value.jobs) };
  }

  private save(state: State): void {
    publishFile(this.file, JSON.stringify({ formatVersion: 1, ...state }));
  }

  reconcile(
    selections: PackageSelection[],
    legacyJobs: InstallJob[],
    legacySelections: LegacySelection[] = []
  ) {
    const state = this.read();
    let changed = false;
    for (const selection of selections) {
      if (state.packages.some(item => item.selectionId === selection.id)) continue;
      // 旧选择以安装摘要为身份；只认本机缓存中的快照，绝不读取同步来的路径。
      if (!/^[a-f0-9]{64}$/.test(selection.id)) continue;
      const root = join(this.cacheRoot, "installations", selection.id);
      if (!existsSync(join(root, "snapshot.json"))) continue;
      const snapshot = parseSnapshot(JSON.parse(readFileSync(join(root, "snapshot.json"), "utf8")));
      const installed = {
        installationId: selection.id,
        root,
        revision: snapshot.revision,
        summary: snapshot.summary,
      };
      readPackage(installed);
      state.packages.push({
        selectionId: selection.id,
        spec:
          legacySelections.find(item => item.package.installationId === selection.id)?.spec ??
          selection.spec ??
          snapshot.summary.source,
        package: installed,
        createdAt: 0,
      });
      changed = true;
    }
    const imported: string[] = [];
    for (const job of legacyJobs) {
      const file = join(this.cacheRoot, "installations", digest(job.operationId), "job.json");
      if (!existsSync(file)) continue;
      const record = object(JSON.parse(readFileSync(file, "utf8")));
      if (
        record.operationId !== job.operationId ||
        record.fingerprint !== digest(JSON.stringify(parseInstallRequest(job)))
      )
        continue;
      if (!state.jobs.some(item => item.operationId === job.operationId)) {
        const previousSpec = selections.find(item => item.id === job.replace)?.spec;
        state.jobs.push({ ...job, ...(previousSpec === undefined ? {} : { previousSpec }) });
        changed = true;
      }
      imported.push(job.operationId);
    }
    if (changed) this.save(state);
    return {
      ...state,
      imported,
      importedSelections: legacySelections
        .filter(legacy =>
          state.packages.some(item => item.selectionId === legacy.package.installationId)
        )
        .map(legacy => legacy.package.installationId),
      available: state.packages
        .filter(
          item =>
            selections.some(
              selection =>
                selection.id === item.selectionId &&
                JSON.stringify(selection.spec) === JSON.stringify(portableSpec(item.spec))
            ) && existsSync(join(item.package.root, "snapshot.json"))
        )
        .map(item => item.selectionId),
    };
  }

  start(job: InstallJob): void {
    const state = this.read();
    const current = state.jobs.find(item => item.operationId === job.operationId);
    if (current) {
      if (
        current.selectionId !== job.selectionId ||
        current.replace !== job.replace ||
        JSON.stringify(current.previousSpec) !== JSON.stringify(job.previousSpec) ||
        JSON.stringify(parseInstallRequest(current)) !== JSON.stringify(parseInstallRequest(job))
      )
        throw new Error("同一安装身份不能替换来源");
      return;
    }
    const latest = Math.max(
      0,
      ...state.jobs.map(item => item.createdAt),
      ...state.packages.map(item => item.createdAt)
    );
    state.jobs.push({ ...job, createdAt: Math.max(Date.now(), latest + 1) });
    this.save(state);
  }

  apply(operationId: string, installed: InstalledPackage): LocalPackage {
    const state = this.read();
    const job = state.jobs.find(item => item.operationId === operationId);
    if (!job) throw new Error("本机安装任务已移除");
    const current = state.packages.find(item => item.selectionId === job.selectionId);
    if (current && current.createdAt > job.createdAt) return current;
    const local = {
      selectionId: job.selectionId,
      spec: job.spec,
      package: installed,
      createdAt: job.createdAt,
    };
    state.packages = state.packages.filter(item => item.selectionId !== job.selectionId);
    state.packages.push(local);
    this.save(state);
    return local;
  }

  dismiss(operationId: string): void {
    const state = this.read();
    state.jobs = state.jobs.filter(item => item.operationId !== operationId);
    this.save(state);
  }
}
