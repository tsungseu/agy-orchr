# 验收方法

## 离线功能测试

```powershell
npm ci
npm run format:check
npm run check
npm test
npm run package
agy plugin validate --strict ./dist/agy-orchr
agy plugin validate --strict ./dist/agy-orchr.zip
```

`npm test` 会先打包，再逐个执行测试文件。模型服务使用可控的测试替身。Git 工作树、SQLite、Node 测试进程、标准输入输出和打包后的 MCP、钩子、状态栏均走本机实现。测试会生成 `.accept/unit-*` 临时数据，结束时仅移除属于本次测试且无修改的工作树。Windows 上每种 Git 检查都需要启动本地进程，整套测试可能持续数分钟。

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

诊断用例通过模拟短暂占用、持续占用和 Git 注销后遗留空目录来复现清理故障。只有 `test/fixture.mjs` 处理本次夹具创建的临时仓库，先核对路径、目录身份、Git 登记、分支和脏状态。Git 注销后，原目录必须未重定向且为空，删除失败时最多额外重试 3 次，每次重新核实。持续失败、无关异常、身份变化或非空目录均报错。不会递归清场，也不对生产工作树执行这套操作。

按命令退出码分别核对基线和交付测试。基线失败仅作修复前对照。故障注入结果不能代替 Windows 实机复验，模拟 CLI 回报不能证明供应商实际模型或上游路由。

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
