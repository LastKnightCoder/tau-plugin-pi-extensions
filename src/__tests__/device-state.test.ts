import { expect, it, vi } from "vitest";
import type { JsonValue } from "@tau/plugins";
import type { BackendDefinition } from "@tau/plugins/backend";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { InstallJobs } from "../jobs";
import { object, parseInstalledPackage } from "../model";
import { machine } from "./fixtures";

vi.mock("@tau/plugins/backend", () => ({ defineBackend: (value: BackendDefinition) => value }));

it("旧安装任务只由拥有本机安装目录的电脑接续，其他电脑不抢占或删除", async () => {
  const windows = await machine();
  await windows.manager.start({ operationId: "old-job", spec: "npm:fixture" });
  await windows.settle("old-job");
  rmSync(join(windows.root, "state"), { recursive: true });
  windows.values.set("install-jobs", [
    { operationId: "old-job", spec: "npm:fixture", createdAt: 1 },
  ]);
  const mac = await machine(windows.values);
  expect(await mac.manager.jobs()).toEqual([]);
  expect(windows.values.has("install-jobs")).toBe(true);
  expect((await windows.manager.jobs()).map(job => job.operationId)).toEqual(["old-job"]);
  expect(windows.values.has("install-jobs")).toBe(false);
  await windows.manager.apply({ operationId: "old-job" });
  expect((await windows.manager.selections())[0].installed).toBe(true);
});

it("修改同步来源后，其他电脑不会继续加载该来源的旧安装", async () => {
  const windows = await machine();
  await windows.install("source", "npm:fixture@1");
  const mac = await machine(windows.values);
  await mac.install("mac", "npm:fixture@1", "source");
  await windows.install("update", "npm:fixture@2", "source");
  expect((await mac.manager.selections())[0].spec).toBe("npm:fixture@2");
  expect(await mac.manager.bundles(mac.controller.signal)).toEqual([]);
  expect((await windows.manager.selections())[0].installed).toBe(true);
});

it("Windows 旧记录先在 Mac 迁移后，两台电脑仍只认各自缓存中的安装", async () => {
  // 回归背景：Windows 的 root 随资料库同步到 Mac，曾阻断所有新对话。
  const windows = await machine();
  await windows.install("legacy", "npm:fixture");
  const [bundle] = await windows.manager.bundles(windows.controller.signal);
  const installed = parseInstalledPackage(bundle.source);
  windows.values.delete("package-selections");
  windows.values.set("packages", [
    {
      package: { ...installed, root: "C:\\Users\\pc\\cache\\pi" },
      enabled: true,
      spec: "npm:fixture",
    },
  ]);
  rmSync(join(windows.root, "state"), { recursive: true });
  const mac = await machine(windows.values);
  vi.spyOn(mac.context.storage, "set").mockRejectedValueOnce(new Error("migration interrupted"));
  await expect(mac.manager.selections()).rejects.toThrow("migration interrupted");
  expect(windows.values.has("packages")).toBe(true);
  expect(windows.values.has("package-selections")).toBe(false);
  expect(await mac.manager.bundles(mac.controller.signal)).toEqual([]);
  expect((await mac.manager.selections()).map(item => item.installed)).toEqual([false]);
  expect(windows.values.has("packages")).toBe(true);
  const configuration = windows.values.get("package-selections");
  expect(configuration).toEqual([
    {
      id: installed.installationId,
      name: "fixture",
      enabled: true,
      spec: "npm:fixture",
    },
  ]);
  const [restored] = await windows.manager.bundles(windows.controller.signal);
  expect(parseInstalledPackage(restored.source)).toEqual(installed);
  expect(windows.values.get("packages")).toBeUndefined();
  expect(windows.values.get("package-selections")).toEqual(configuration);
});

it("本地来源的旧资源筛选在所属电脑迁移时完整保留", async () => {
  const windows = await machine();
  const spec = { source: "C:\\private\\extension", extensions: ["chosen.js"], skills: [] };
  await windows.install("old-local", spec);
  const [bundle] = await windows.manager.bundles(windows.controller.signal);
  const installed = parseInstalledPackage(bundle.source);
  windows.values.delete("package-selections");
  windows.values.set("packages", [{ package: installed, enabled: true, spec }]);
  rmSync(join(windows.root, "state"), { recursive: true });
  const mac = await machine(windows.values);
  await mac.manager.selections();
  expect((await windows.manager.selections())[0].local?.spec).toEqual(spec);
  expect(JSON.stringify(windows.values.get("package-selections"))).not.toContain("C:\\private");
  expect(windows.values.has("packages")).toBe(false);
});

it("没有启用来源时无需启动后台即可正常聊天", async () => {
  const device = await machine();
  device.transport.blocked = true;
  expect(await device.manager.bundles(device.controller.signal)).toEqual([]);
});

it("同一来源在两台电脑重装只更新各自快照，启用选择仍会同步", async () => {
  const windows = await machine();
  await windows.install("windows", "npm:fixture");
  const mac = await machine(windows.values);
  const [before] = await windows.manager.bundles(windows.controller.signal);
  const configuration = windows.values.get("package-selections");
  await mac.install("mac", "npm:fixture", "windows");
  await mac.install("mac-update", "npm:fixture", "windows");
  const [after] = await windows.manager.bundles(windows.controller.signal);
  const [macBundle] = await mac.manager.bundles(mac.controller.signal);
  expect(after.source).toEqual(before.source);
  expect(parseInstalledPackage(macBundle.source).root.startsWith(mac.root)).toBe(true);
  expect(macBundle.source).not.toEqual(after.source);
  expect(windows.values.get("package-selections")).toEqual(configuration);
  await windows.manager.edit({ selectionId: "windows", enabled: false });
  expect(await mac.manager.bundles(mac.controller.signal)).toEqual([]);
  expect((await mac.manager.selections())[0].installed).toBe(true);
});

it("安装任务保留在当前电脑与资料库，重启后可接续且不传到另一台电脑", async () => {
  const windows = await machine();
  await windows.manager.start({ operationId: "pending", spec: "npm:fixture", cwd: "C:\\work" });
  await windows.settle("pending");
  expect(windows.values.has("install-jobs")).toBe(false);
  const mac = await machine(windows.values);
  const otherLibrary = await machine(new Map(), { root: windows.root, workspaceId: "other" });
  expect(await mac.manager.jobs()).toEqual([]);
  expect(await otherLibrary.manager.jobs()).toEqual([]);
  const restarted = await machine(windows.values, { root: windows.root });
  const jobs = new InstallJobs(restarted.context, restarted.manager);
  await jobs.sync();
  expect(await restarted.manager.jobs()).toEqual([]);
  expect((await restarted.manager.selections()).map(item => item.installed)).toEqual([true]);
  expect((await mac.manager.selections()).map(item => item.installed)).toEqual([false]);
});

it("本地文件夹的路径各自保存，切换电脑需选择自己的文件夹", async () => {
  const windows = await machine();
  await windows.install("folder", "C:\\private\\extension");
  const mac = await machine(windows.values);
  const [selection] = await mac.manager.selections();
  expect(selection.spec).toBeUndefined();
  expect(selection.local).toBeUndefined();
  const stored = object((windows.values.get("package-selections") as unknown[])[0]);
  expect(Object.keys(stored).sort()).toEqual(["enabled", "id", "name"]);
  expect(JSON.stringify(stored)).not.toContain("C:\\private");
  await mac.install("mac-folder", "/Users/test/extension", "folder");
  expect((await windows.manager.selections())[0].local?.spec).toBe("C:\\private\\extension");
  expect((await mac.manager.selections())[0].local?.spec).toBe("/Users/test/extension");
});

it("缓存文件缺失时保留来源并标记本机未安装，普通对话可继续", async () => {
  const device = await machine();
  await device.install("install", "npm:fixture");
  const [selection] = await device.manager.selections();
  if (!selection.local) throw new Error("夹具未安装");
  rmSync(selection.local.package.root, { recursive: true });
  expect(await device.manager.bundles(device.controller.signal)).toEqual([]);
  expect(
    (await device.manager.selections()).map(item => ({ id: item.id, installed: item.installed }))
  ).toEqual([{ id: "install", installed: false }]);
});

it("当前电脑安装失败不会改动同步配置或另一台电脑的可用快照", async () => {
  const windows = await machine();
  await windows.install("windows", "npm:fixture");
  const mac = await machine(windows.values);
  const before = windows.values.get("package-selections");
  mac.transport.failInstall = true;
  await mac.manager.start({ operationId: "failed", spec: "npm:fixture", replace: "windows" });
  await mac.settle("failed");
  const jobs = new InstallJobs(mac.context, mac.manager);
  await jobs.sync();
  expect(jobs.current().views.map(view => view.state)).toEqual(["failed"]);
  expect(windows.values.get("package-selections")).toEqual(before);
  expect((await windows.manager.selections())[0].installed).toBe(true);
  expect(await mac.manager.bundles(mac.controller.signal)).toEqual([]);
});

it("安装完成前已移除的来源不会因迟到任务重新出现", async () => {
  const device = await machine();
  await device.install("source", "npm:fixture");
  await device.manager.start({ operationId: "update", spec: "npm:fixture", replace: "source" });
  await device.settle("update");
  await device.manager.edit({ selectionId: "source", remove: true });
  await expect(device.manager.apply({ operationId: "update" })).rejects.toThrow("已被移除");
  expect(await device.manager.selections()).toEqual([]);
});

it("较早安装的迟到应用不会覆盖较新的本机快照", async () => {
  const device = await machine();
  await device.install("source", "npm:fixture");
  for (const operationId of ["earlier", "later"]) {
    await device.manager.start({ operationId, spec: "npm:fixture", replace: "source" });
    await device.settle(operationId);
  }
  await device.manager.apply({ operationId: "later" });
  const [before] = await device.manager.bundles(device.controller.signal);
  await device.manager.apply({ operationId: "earlier" });
  const [after] = await device.manager.bundles(device.controller.signal);
  expect(after.source).toEqual(before.source);
});

it("同步配置暂时写入失败时保留本机任务，重试不会丢失安装", async () => {
  const device = await machine();
  await device.manager.start({ operationId: "install", spec: "npm:fixture" });
  await device.settle("install");
  vi.spyOn(device.context.storage, "set").mockRejectedValueOnce(new Error("database unavailable"));
  await expect(device.manager.apply({ operationId: "install" })).rejects.toThrow(
    "database unavailable"
  );
  expect((await device.manager.jobs()).map(job => job.operationId)).toEqual(["install"]);
  await device.manager.apply({ operationId: "install" });
  expect(await device.manager.jobs()).toEqual([]);
  expect((await device.manager.selections()).map(item => item.installed)).toEqual([true]);
});

it("旧材料有未知项或迁移中被替换时保留原件，读取同步配置不抹去未知字段", async () => {
  const device = await machine();
  await device.install("old", "npm:fixture");
  const config = device.values.get("package-selections") as JsonValue[];
  device.values.set(
    "package-selections",
    config.map(value => ({ ...object(value), future: { enabled: 2 } }))
  );
  const original = JSON.stringify(device.values.get("package-selections"));
  await device.manager.selections();
  expect(JSON.stringify(device.values.get("package-selections"))).toBe(original);
  device.values.set("install-jobs", [{ future: true }]);
  await expect(device.manager.jobs()).rejects.toThrow("需要非空文本");
  expect(device.values.get("install-jobs")).toEqual([{ future: true }]);
});
