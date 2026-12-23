# 验收方法

## 离线功能测试

使用 Node.js 24，提前在受信环境缓存锁文件中的开发依赖。记录候选提交及每条命令的退出码。

```powershell
npm ci --offline
npm run release:check
npm run check
npm run format:check
npm test
npm run build
npm run validate
npm run package
agy plugin validate --strict ./dist/agy-orchr
agy plugin validate --strict ./dist/agy-orchr.zip
```

`npm test` 会先构建，再逐个执行测试文件。`npm run package` 会检查版本、重新构建并生成 ZIP。模型服务使用可控的测试替身。Git 工作树、SQLite、Node 测试进程、标准输入输出和打包后的 MCP、钩子、状态栏均走本机实现。测试会生成 `.accept/unit-*` 临时数据，结束时仅移除属于本次测试且无修改的工作树。Windows 上每种 Git 检查都需要启动本地进程，整套测试可能持续数分钟。

| 文件 | 验收内容 |
| --- | --- |
| `test/engine.test.mjs` | 并行、复审、修复循环、未提交工作、回归失败、暂停和预算 |
| `test/messaging.test.mjs` | 同伴问答、消息回执、无效输出、目录分页 |
| `test/recovery.test.mjs` | 制造实际合并冲突后恢复，阻止未知 PID 重派，补验授权一次性 |
| `test/security.test.mjs` | 目录边界、凭据、参数白名单、授权门、过期派工、SQLite 事务及快照 |
| `test/protocol.test.mjs` | CLI 解析、断网、限流、权限拒绝、进程中断、MCP 与钩子 |
| `test/guards.test.mjs` | 包脚本固定、身份与提交核对、项目绑定、状态栏还原 |
| `test/lifecycle.test.mjs` | 后台安全阶段退出、旧派工隔离、恢复与调用及时间预留 |
| `test/checkpoint.test.mjs` | 提交前后中断、证据恢复、人工改动保护及消息回执去重 |
| `test/integration.test.mjs` | 并发冲突后停止新回合，人工合并后先核验原对象 |
| `test/inbox.test.mjs` | 同伴答复、35,929 字节队列、失效重发及未处理消息保留 |
| `test/handoff.test.mjs` | 57,508 字节交接、68,987 字节重整或保留、复审提交及逐项证据 |
| `test/diagnostics.test.mjs` | 有效与失效审批、并行待办、只读状态栏、提交覆盖、回合和临时目录故障注入 |
| `test/view-summary.test.mjs` | 摘要字节、事件游标、历史隐码、审批完整性、回归取证与旧记录 |
| `test/release-tree.test.mjs` | 增量构建与干净构建比对、安装边界、归档校验和替换回滚 |

诊断用例通过模拟短暂占用、持续占用和 Git 注销后遗留空目录来复现清理故障。只有 `test/fixture.mjs` 处理本次夹具创建的临时仓库，先核对路径、目录身份、Git 登记、分支和脏状态。Git 注销后，原目录必须未重定向且为空，删除失败时最多额外重试 3 次，每次重新核实。持续失败、无关异常、身份变化或非空目录均报错。不会递归清场，也不对生产工作树执行这套操作。

按命令退出码分别核对基线和交付测试。基线失败仅作修复前对照。最终候选须保留原断言并通过全量测试，另逐项核对 `test/` 下的 `view-summary.test.mjs`、`release-tree.test.mjs`、`diagnostics.test.mjs`、`hardening.test.mjs`、`budget.test.mjs` 和 `gates.test.mjs` 六组回归。以最新 verify 的 `testedCommit` 与交付 SHA 一致且 `testResults` 完整为通过判定的前提，核对每条命令的退出码和证据编号。不得拿旧轮次或同任务重试前的日志补齐结果。故障注入结果不能代替 Windows 实机复验，模拟 CLI 回报不能证明供应商实际模型或上游路由。

## 查看用量与游标复测

1. 离线样本包含 13 个任务和 250 条事件。按 UTF-8 计工具正文，已交付摘要目标 6,500 B，最多 8,192 B。当前有效审批单和每条决策行必须完整返回，不为字节目标截断。核对历史运行、过期记录和事件页均隐藏确认码。
2. 固定运行和任务筛选，用 `mode=events`、`since=0`、`limit=10` 开始回放。每页最多 4,096 B，连续三页公共内容合计最多 400 B，空页最多 512 B。逐页使用返回的 `since`，到 `hasMore=false` 停止。将事件序号与原始筛选结果逐条比对，覆盖稀疏序号、长中文和 emoji，确认无丢失、无重复，空页游标不前移。
3. 在同一项目、同一份运行历史、相同宿主 CLI、模型和推理设置下，分别用新会话通过 `/orchr-view` 提交同题 `只读查看当前项目运行 <运行ID> 的交付状态、测试及提交`。两次均用同一个实际运行编号替换 `<运行ID>`。核对首查显式带 `mode=summary` 和指定 `run`，已有提交、最新测试状态及覆盖结论时立即结束。不要为旧日志、预算详情或报告提示追加查询。
4. 记录候选 SHA、插件版本、CLI 实报模型、每次工具调用及宿主实际回传字节，累计所有工具回传，并从宿主取得整个会话的 tokens。保留对照条件及缺报项，不用后台预算、离线正文大小或估算节省量代替实测。0.2.0 的同题记录为 14 次查看、112,946 B 回传、79,998 tokens，仅适用于原运行样本。新版本目标一次调用，最多三次，回传合计不超过 16,384 B。25,000 tokens 是期望目标，超过时按相同条件复测，列出两次结果并说明差异和可能原因。

## 构建、安装与发布核验

1. 在隔离副本中添加临时静态 Markdown 文件并打包，删除该源文件后保留 `dist/` 再打包。用相同源码与锁定依赖在干净副本打包，比对文件路径、内容哈希、`dist/agy-orchr.manifest.json` 和 ZIP 字节。核对旧静态文件及已消失的共享块均未入包，构建清单留在 ZIP 外。另以无清单的 0.2.0 目录模拟首次升级，加入本地 Markdown 文件。核对直接打包和安装校验均拒绝缺失清单，首次写入清单失败时原目录完整恢复，成功后旧目录按提示完整保留在发布目录和 ZIP 外。
2. 仅在隔离夹具中注入额外空目录、构建与安装两端相同的残留文件、越界链接和损坏的归档条目，确认校验拒绝。分别模拟编译失败、目录及清单替换失败、ZIP 替换失败，核对原构建或原归档仍可用。夹具的归档替身不能代替实际 ZIP 验证。
3. 按[发布步骤](../AGENTS.md)核对相邻版本与唯一父提交。最终候选经 Gemini 新会话和 Astra 复核，修复后重新验证。备份全局插件及完整私有数据，核对实际升级与回滚。用 `agy plugin list --json` 查明已启用插件的真实根目录，在新会话核对 MCP 名称、版本及工具列表。用 `release:check` 的 `--base` 和 `--installed` 核对旧远端完整 SHA 与真实安装目录，不能用构建目录、插件父目录或私有数据代替。

## 实际模型运行

1. 确认安装了本项目构建的插件，确保本机 agy 和 Codex 能访问指定模型。并行演示另外需要 Claude Code。检查允许把示例代码发送到审批单中列出的服务。
2. 执行下面的一种验收方式。每条准备或规划命令创建新的隔离 Git 示例仓库，不会修改其他仓库。

```powershell
# 仅准备，离线复现初始的两个失败
npm run accept

# 真实规划，使用一名 Codex 开发者
npm run accept -- --live --cross-review

# 真实规划，Codex 与 Claude Code 并行
npm run accept -- --live
```

3. 进入脚本输出的示例目录并打开 agy。离线准备时，先使用 `/model` 选择模型，再粘贴脚本输出的目标。`--live` 仅发送规划请求，默认选择 `gemini-4-neon-xhigh`。已生成方案时直接 `/orchr-view`。确认范围、模型、命令和额度，之后单独发送确认语。
4. 观察基线为 8 项中 6 项通过。初次实施只允许处理小计和库存两个函数。即使此时 8 项全部通过，独立审查仍应发现 `shippingFee(5000)` 没有免运费。修复时补上边界测试，确认所有回归通过。
5. 在没有未完成的前台操作后，退出启动任务的 agy 再重新进入原示例目录。核对运行编号一致。可在任务尚未完成时使用 `/orchr send` 补充已批准范围内的要求。用 `/orchr-view` 查看回执和接管情况。
6. 交付后从源码根目录执行 `npm run accept -- --verify "<示例仓库绝对路径>"`。该检查读取本机持久记录，核对实际执行者、并行时段、验收结果、提交和原工作区。源码压缩包中的原始示例不含既往运行数据库。对于他人提供的证据包，应使用下列独立复验方式。

## 独立复验交付包

进入证据 ZIP 内与某次运行 ID 同名的目录。`summary.json` 中包含初始和交付的完整 SHA。以下命令在新的目录中执行，不依赖插件、供应商或数据库服务。

```powershell
git clone checkout-service.bundle checkout-service
Set-Location ./checkout-service
git bundle verify ../checkout-service.bundle
node --test
git switch --detach <summary.json中的交付SHA>
node --test
node ../independent.mjs .
```

第一次测试应有 2 项失败，第二次应全部通过。`independent.mjs` 使用固定种子检查 1000 组订单，穷举 10,403 种库存组合以及 0 到 10,000 分的 10,001 种金额，共 21,404 项。该复验在导出的副本上独立运行，未列入任务本身唯一批准的 `node --test` 命令。

## 平台

Windows 10 是已执行实机验收的平台。代码对 POSIX 路径、可执行文件、权限、进程组和终止信号做了分支处理。macOS、Linux 尚未验证各宿主版本、CLI 安装布局、权限策略和会话退出行为。在这些平台首次使用时建议先执行离线测试和内置示例，不把 Windows 的通过结论直接外推。
