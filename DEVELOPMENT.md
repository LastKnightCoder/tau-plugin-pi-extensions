# 开发与发布

使用 Node.js 22.13 或更新版本，运行 `pnpm install --frozen-lockfile`，再运行 `pnpm test` 和 `pnpm build`。产物位于 `dist/`。

插件 SDK 和 UI 使用 npm 精确版本，不依赖 Tau 主仓源码。`plugin-build.mjs` 来自官方插件模板；`prepare-installer.mjs` 打包固定版本 Pi 的公开包管理器。

同步 package.json、manifest.json 和 CHANGELOG.md 后推送版本 tag，GitHub Actions 会构建并发布 ZIP。插件中心首次提交需要在网页绑定仓库，之后通过工作流提交版本。
