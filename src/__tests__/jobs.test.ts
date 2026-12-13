import { afterEach, expect, it, vi } from "vitest";
import type { BackendDefinition } from "@tau/plugins/backend";
import { InstallJobs } from "../jobs";
import { machine } from "./fixtures";

vi.mock("@tau/plugins/backend", () => ({ defineBackend: (value: BackendDefinition) => value }));

afterEach(() => vi.useRealTimers());

it("后台恢复后自动应用先前等待的安装，无需重新进入页面", async () => {
  const device = await machine();
  await device.manager.start({ operationId: "install", spec: "npm:fixture" });
  await device.settle("install");
  vi.useFakeTimers();
  const jobs = new InstallJobs(device.context, device.manager);
  device.transport.blocked = true;
  const calls = device.transport.calls;
  await jobs.sync();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(device.transport.calls).toBe(calls);
  expect(jobs.current().error).toContain("后台未授权");
  device.transport.blocked = false;
  await vi.advanceTimersToNextTimerAsync();
  expect(
    (await device.manager.selections()).map(item => ({
      installed: item.installed,
      enabled: item.enabled,
    }))
  ).toEqual([{ installed: true, enabled: true }]);
  expect(await device.manager.jobs()).toEqual([]);
  expect(jobs.current().views).toEqual([]);
  expect(jobs.current().error).toBeUndefined();
});

it("插件停止后不再为等待中的安装查询后台", async () => {
  const device = await machine();
  vi.useFakeTimers();
  const jobs = new InstallJobs(device.context, device.manager);
  device.transport.blocked = true;
  await jobs.sync();
  device.controller.abort();
  const calls = device.transport.calls;
  await vi.runAllTimersAsync();
  expect(device.transport.calls).toBe(calls);
});
