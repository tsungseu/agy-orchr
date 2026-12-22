# Agy Orchr 发布到 main

仅适用于本仓库。每个发布到 `main` 的提交都须升一版并同步升级全局安装。内部派工、分支和合并留在本地，发布流程不得自动改动它们或其他项目。保留用户项目和私有数据。本文不构成推送或执行任何操作的授权。

1. 记录旧远端 `main` 的完整 40 位 SHA 和版本。查看 [版本清单](release-versions.json)，改版前运行 `npm run release:next`。只取相邻下一项，禁止跳版或批量发布。末项没有默认下一版，由维护者在清单末尾追加，保留已有顺序。
2. 同步 `package.json`、`package-lock.json` 两处、`plugin/plugin.json`、`README.md` 开头、`src/mcp.ts` 一处及 `src/adapters.ts` 两处版本。
3. 运行 `npm run release:check`、`npm run check`、`npm run format:check`、`npm test`、`npm run build`、`npm run validate` 和 `npm run package`。由两个模型独立复审变更及验证证据，修复后重新验证。
4. 以旧远端 `main` 为唯一父提交，在本地形成一个发布提交。确认跟踪内容干净，运行 `npm run release:check -- --base <旧远端SHA>`。
5. 等待后台任务退出，备份现有全局插件及完整私有数据。首次更名按 README 迁移，避免新旧插件同时加载。使用 `agy plugin install ./dist/agy-orchr` 升级全局安装，保留用户配置和项目数据。
6. 运行 `agy plugin list --json` 核对启用的插件名称、版本和实际安装位置。在新会话中核验 MCP 初始化返回的 `serverInfo.name`、`serverInfo.version` 及 `orchr_` 工具列表。
7. 运行 `npm run release:check -- --base <旧远端SHA> --installed "<实际全局安装的 agy-orchr 插件根目录>"`。目录须直接包含已安装的 `plugin.json`，不得使用构建目录、插件父目录或私有数据目录代替。
8. 全部核验通过并确认远端仍指向旧 SHA 后，在已有推送授权范围内将这一个提交快进推送到 `main`。复核远端 SHA 与本地发布提交一致，并再次核对发布版本、全局安装和 MCP。
