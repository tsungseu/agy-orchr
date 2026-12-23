# Agy Orchr

让 Antigravity CLI 负责拆解开发目标，按任务调用 Codex CLI 和 Claude Code。代码在独立 Git 工作树中修改，新的审查会话依据真实差异和测试证据复核，最终产出本地交付分支。

Agy Orchr 0.2.5 是面向可信本地 Git 仓库的原生 agy 插件。日常操作都在 agy 内完成。运行时使用 Node.js 24 自带的 SQLite，无需数据库服务、常驻守护进程或另一套命令行。

本仓库每个发布到 `main` 的提交都按[版本清单](release-versions.json)升一版，并同步升级全局安装的插件。详见[发布步骤](AGENTS.md)。

## 从旧插件迁移

本版只注册 `/orchr` 和 `/orchr-view`，MCP 工具名统一以 `orchr_` 开头。审批只接受当前待办显示的 `ORCHR OK` 或 `ORCHR DECIDE` 单行原文。自定义快捷键、工具白名单和脚本要一起更新。

1. 等待后台任务退出，核对每个项目的运行状态。若已启用插件状态栏，先用旧版恢复原配置。关闭旧会话，备份原插件和完整的私有数据目录，包括 SQLite 的附属文件。不要在后台仍写入时复制。
2. 停用旧插件 `agy-orche`，确保两个版本不会同时加载。在 agy 的 `plugin_data` 目录中将原插件数据完整复制到新的 `agy-orchr` 子目录。不要改库名、工作树或方案中的绝对路径。若目标目录已有数据，请先分别备份和核对，不能直接覆盖或合并。
3. 按下方步骤安装，在原工作区新开 agy，运行 `/orchr doctor` 和 `/orchr-view 列出本项目运行`。新分支使用 `orchr/` 前缀。旧分支、历史报告和原工作区按原样保留，换目录的克隆单独记账。

## 第一次使用

需要 Node.js 24、Git、已登录的 agy 和要参与的 CLI。默认交叉审查使用 agy 与 Codex。仅在选择 Claude Code 时才需要它。模型名称、服务源和认证取决于本机账户。

1. 解压 `agy-orchr.zip`。进入能看到 `agy-orchr/plugin.json` 的上一级目录。已在此设备安装过的用户可直接到第 3 步。
2. 在终端中验证并安装。直接安装已解压的文件夹。

```powershell
agy plugin validate --strict ./agy-orchr
agy plugin install ./agy-orchr
agy plugin list --json
```

3. 在一个有初始提交的可信 Git 仓库根目录新开 `agy`。输入 `/orchr doctor` 查看实际路径、CLI 版本、模型目录、登录检查和自定义服务。用 `/model` 选择主会话模型，例如 `gemini-4-neon-xhigh`。已打开的旧会话需要重新加载插件。
4. 提交目标。下面以支持 `node --test` 的项目为例，把测试命令和文件范围换成项目实际使用的值。

```text
/orchr 使用 cross-review 模板。全面审查订单模块并制定方案，
让 Codex 负责实施，新的 Gemini 会话复审遗漏的边界，
由 Codex 复核、修复、补测试并最终签收。
实施前保存失败基线，唯一测试命令为 node --test。
保留原工作区，只交付本地分支。
```

5. 核对方案。确认项目路径、提交、CLI、实际模型、服务、读写范围、任务依赖、测试命令和预算均符合预期。在同一项目的 agy 主会话中，**单独发送**审批单最后一行 `ORCHR OK <本次12位批准码>`，不要带斜杠、引号或其他文字。批准码 30 分钟内有效，只能使用一次。方案不合适时先 `/orchr stop`，再提交新目标。
6. 用 `/orchr-view` 看后台进度。只有看到 **已交付**、本地分支、提交 SHA 和最新通过的验证记录，才算交付完成。需要完整报告时再用 `/orchr report`。

> **确认前请注意**
>
> Claude Code 的执行程序和上游模型可以属于不同供应商。自定义网关会在审批单中标明。CLI 报告的模型名可与批准的模型比较，网关内部的真实路由无法由本插件独立证明。若项目限定模型或要求数据留在特定服务，不匹配就取消方案。模型推理会把必要的代码上下文发送给各 CLI 所用的服务。

## 操作速查

| 在 agy 中输入 | 结果 |
| --- | --- |
| `/orchr <目标>` | 当前 `/model` 负责规划，返回待确认方案 |
| `/orchr doctor` | 检查环境与连接，不发起工作模型推理 |
| `/orchr team` | 查看项目角色、模型、并发和历史数据 |
| `/orchr team 把开发角色设为 codex，审查角色设为 agy` | 更新后续方案的配置 |
| `/orchr-view` | 最近运行的进度、交付提交、最新回归、复审覆盖、待答与风险 |
| `/orchr-view order` | 指定任务的详细状态、派工、消息与补丁编号 |
| `/orchr-view 列出本项目运行` | 查看最近的运行编号 |
| `/orchr-view 查看运行 <运行ID> 从事件 30 以后的记录` | 增量回放 |
| `/orchr-view 查看证据 <证据ID>` | 读取补丁、测试和签收记录，可指定 offset 翻页 |
| `/orchr send order 保持现有 API 兼容` | 向未结束输入的任务补充要求 |
| `/orchr pause` | 停止新派工，让在途任务到达安全边界 |
| `/orchr resume` | 核实旧进程已退出，再从检查点继续 |
| `/orchr stop` | 撤销未确认方案，或请求后台结束本次任务与子进程 |
| `/orchr reverify` | 对因缺少证据而拒绝的首次签收申请一次补验，需要单独确认 |
| `/orchr report` | 读取运行报告、提交、风险、命令及带摘要的证据索引 |
| `/orchr statusline enable` | 显式启用轻量状态栏，已有自定义命令时保留原状 |
| `/orchr statusline disable` | 在配置未被其他人修改时还原用户原设置 |

只有 `/orchr` 和 `/orchr-view` 是新增的原生技能入口，其余是由技能理解的子操作，可以用自然语言描述。原有 `/model`、`/agents`、`/tasks` 不受影响。技能调用会使用当前 agy 会话的正常额度。状态栏只读取本地快照，刷新频率由宿主决定。

## 只读查看交付与事件

查看进度或指定运行的交付时，`/orchr-view` 首次调用 `orchr_view` 显式传 `mode=summary`。摘要已给出交付提交、最新回归状态和复审与签收覆盖结论时就停止查询。保留阻塞原因、风险、待答与下一步。需要任务详情时用 `mode=full` 和 `task`，需要原始证据时用 `artifact` 和 `offset`。旧 MCP 客户端省略 `mode` 仍得到完整视图。

最新回归按本轮测试提交和命令退出记录判定。提交不匹配或缺少结果时显示未知，重试前的失败日志仍可按证据编号查阅。独立复审和签收分别标明核对的提交及未覆盖的差异。

事件用 `mode=events` 单独查看，默认最近 10 条。顺序回放从 `since=0` 开始，保持同一运行和任务筛选，按返回的 `since` 续读，`hasMore=false` 时停止。历史运行和事件页隐藏确认码，当前有效审批单及决策行完整保留。

## 看懂预算、上下文与三层门控

`/orchr-view` 分别展示调用次数、CLI 报告用量（非账单）和后台活动时长。每项达到 70% 和 90% 时各提醒一次。模型调用发起前计数，引擎估算下一轮、并发在途和后续审查、修复、签收的预留。预计余量不足时软停。实报 tokens 达到或超过硬上限时仍记用量，拒收该轮结果。恢复不能绕过限制。状态栏显示快照时的预算比和待决门数，旧快照仍可读取。

上下文首轮、换派工或失去可信会话时发全量。同一派工的活跃会话只补发新邮件和补读内容。实发按 UTF-8 正文及已确认追加计字节。节省估算以同派工最近全量为基准，无法推导时显示未记录。引擎估算与 CLI 实报分列，缺失的用量不按零补报。

1. **方案门**由用户核对冻结权限后独立发送 `ORCHR OK <批准码>`。补验也需单独确认。
2. **任务门**仅冻结目标任务和下游，独立分支继续。用户逐门选择固定选项，最后一门同意后才可重排。拒绝或过期后请停止并重新规划。
3. **运行级预算门**只允许 `once` 在原硬上限内放行绑定的一次调用，或 `reject` 停止运行。

后两层只接受原项目根会话用户严格单行输入 `ORCHR DECIDE <确认码> <选项ID>`，每门有效期 30 分钟。同选重放保留首决，冲突拒收。只从有效待办视图取得确认语。禁止模型、MCP、同伴、消息或子会话代批。普通问题沿用 `/orchr send`，多问逐项指定 `replyTo`。

视图区分有效待决门、失效记录和已结算选择。后台仍在运行时也要检查并行任务的待决门。状态栏只显示快照，超过最早截止时间后请用 `/orchr-view` 复核。`/orchr statusline inspect` 只读检查现有配置，不修改用户设置。

每次模型派工最多 6 回合，含最终答复。补读、关键邮件分批和审查材料重整都占用回合。已结束派工的未用回合不可续用。独立复审和签收分别列出实际核对的提交，复审后有修复时请查看两次提交间的差异、逐项意见证据以及最新回归结果。旧记录缺少提交时保留未知。

引擎只执行审批单中的验证命令。基线失败作为修复前对照，交付以当前提交的回归结果和签收为准。构建、全量复验、安装或发布需根据实际授权另行核实。历史回放和节省估算不能作为本次实测。

## 三种分工方式

| 模板 | 适合场景 | 关键行为 |
| --- | --- | --- |
| `cross-review` | 一条主线的跨模型交叉审查 | 每次一名写入者，独立复审，最多两轮修复与验证 |
| `parallel` | 接口、前端、测试等可分离任务 | 依赖和范围允许时并行实施，写入重叠自动串行 |
| `auto` | 仅有目标，想让主会话自行拆解 | 默认模板。依次考虑用户点名、项目角色、专长与历史记录 |

```text
/orchr 使用 parallel 模板。接口目录交给 Codex，
前端目录交给 Claude Code，接口变更后再做联调测试。
新 Gemini 会话独立审查，Codex 负责签收。先给我完整审批单。
```

执行器不能自行申请更宽的目录或新增命令。默认同时最多四个智能体、两名写入者。用户可用 `/orchr team` 修改后续方案。某个已选模型、CLI 版本或服务来源改变时，运行会停下并说明原因。

## 交付与工作区

每次使用已提交的 HEAD 作为基线。未提交和未跟踪的内容保留在原目录。写入任务各有一个 `orchr/<运行ID>/<任务ID>` 分支，集成和最终测试在 `orchr/<运行ID>/delivery` 完成。报告显示实际工作树路径。交付分支通常已被交付工作树检出，在该目录直接检查即可。

```powershell
git branch --list "orchr/*"
git worktree list
git log --graph --oneline --all -20
```

不会自动推送、改动主分支、创建 PR 或清理分支。若原工作区有未提交的业务变更，需要纳入本次交付时，请先自行形成希望使用的基线提交。

后台退出后先核对旧派工和进程证据。能确认安全边界时可恢复或停止，原运行结束后可新建目标。PID 存活、未知、冲突或旧记录含义不明时保留现场。写入中断后核对原派工意图与提交，合并冲突后先完成并核验原合并。不要通过重复派工、强制清理或修改数据库绕过检查。

## 开发与验收

从源码构建需要 npm 安装锁文件中的开发依赖。构建使用 esbuild 的 WebAssembly 版本，Windows 无需执行新下载的原生打包程序。已构建的插件不依赖这些开发包。

每次构建都在 `dist/` 内暂存当前静态源和本次编译输出，校验后替换插件目录，避免已删除的文件留在增量包中。`dist/agy-orchr.manifest.json` 保存构建文件哈希，位于插件目录和 ZIP 之外。安装核验同时比对源文件、构建清单、目录集合与文件内容，拒绝额外空目录、两端共同残留和越界链接。详见[验收方法](docs/verification.md)。

首次升级无构建清单的旧版时，结构校验通过的旧目录会完整保存在 `dist/.agy-orchr-*/previous`，构建日志会提示具体位置。备份可能包含本地文件，请妥善保管，发布时只使用 `dist/agy-orchr/` 或 `dist/agy-orchr.zip`。已有清单与旧目录不符或旧目录结构异常时，构建会停止并保留现场。

```powershell
npm ci
npm run check
npm run format:check
npm test
npm run validate
npm run package
agy plugin install ./dist/agy-orchr
```

`npm test` 使用本地模拟协议、真实 Git、SQLite、子进程及示例测试，不请求供应商推理。`npm run accept` 会创建一个带两项预期失败的独立结算示例。加入 `--live` 才会发起付费或消耗额度的规划请求，实施仍等待用户确认。

```powershell
npm run accept
npm run accept -- --live --cross-review
npm run accept -- --live
npm run accept -- --verify "<脚本输出的示例仓库绝对路径>"
```

- [配置与权限](docs/configuration.md) 包含角色、预算、审批、命令白名单和服务边界。
- [运行机制](docs/architecture.md) 介绍协议、消息、Git 隔离、持久化和恢复。
- [故障排查](docs/troubleshooting.md) 说明冲突、停机、额度、安装与卸载处理。
- [验收方法](docs/verification.md) 说明如何复现实测，区分真实推理与离线测试。

设计参考 [Orca 编排文档](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/orchestration.mdx)。插件形态遵循 [Antigravity 插件机制](https://antigravity.google/docs/build-plugins/)，适配器使用 [agy Headless](https://antigravity.google/docs/cli/headless/)、[Codex App Server](https://developers.openai.com/codex/app-server/) 和 [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)。
