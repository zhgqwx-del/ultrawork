# Ultrawork / MyWork 桌面定时任务预研

2026-11-30 · 讨论中 · [变更、决策与评审入口](../../changes/002-scheduled-tasks/change.md)

## 2026-12-01 范围调整

用户要求首版复用普通聊天现有能力。T1 发现共享进程会加载已配置工具和插件，这是新目标所需的行为。定时仍由 ACP sidecar 触发，经 Connector 在所选工作区启动正常会话。共享引擎需要按会话停止，等待已有权限和追问，结果投递单独追踪。以下保留旧只读方案的竞品、代价与实验判断，发布范围和工作量按新方案重新验收。 [当前方案](../../changes/002-scheduled-tasks/change.md) · [交付进度](../../changes/002-scheduled-tasks/tasks.md)

复核官方文档后，QoderWork 是普通聊天执行能力的直接对标，WorkBuddy 的本地任务适合作为待确认、历史聚合及结果投递的交互对标。当前设计保留按任务时区和有界补跑。优先补齐自定义服务配置一致、关闭窗口后的依赖就绪和设置能力逐项验收。成功聊天转草稿、显式技能和连接器入口及更完整计划类型可分开评审。 [能力验收矩阵](../../changes/002-scheduled-tasks/test-plan.md#设置能力逐项验收) · [交互建议](../../changes/002-scheduled-tasks/ux-design.md#交互评审建议)

## 竞品如何调度和交付结果

| 产品 | 创建与结果 | 调度归属与边界 | 可以借鉴的机制 |
| --- | --- | --- | --- |
| **QoderWork** | 表单或对话创建。支持一次、间隔、小时、天、周、月。每次新建对话，沿用已配置的 MCP、技能、连接器和本地文件读写，侧栏可继续对话 | 本地客户端按系统时区调度，休眠或关机时跳过，可手动触发，页面有保持系统唤醒选项 | 从成功会话转为计划，运行历史关联实际对话，可向明确的 IM 会话推送结果。 [定时任务](https://docs.qoder.com/zh/qoderwork/scheduled-tasks) · [IM 频道](https://docs.qoder.com/zh/qoderwork/im-channels) |
| **WorkBuddy** | 手动、对话和模板创建，可选择模型、专家、技能和连接器。每项本地计划聚合历次运行，可打开历史继续对话 | 本地任务区分默认权限和完全访问，默认权限下敏感操作等待确认。另有云端沙箱任务，本机离线时也能运行 | 依赖和权限在表单可见。已验证的企业微信连接可推送结果。模型下线的自动切换限部分模型及提交前。 [定时任务](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Automation-Guide) · [模型配置](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Model) |
| **OpenClaw** | CLI 和 Agent 均可管理，支持一次、间隔、Cron。可指定会话目标或单独执行，运行结果有历史及多渠道投递 | 由常驻 Gateway 执行。当前官方文档描述共享 SQLite 保存任务、运行状态和历史。启动恢复规则随任务类型及配置而变 | 调度器持久化定义和历史，执行会话独立，先校验运行权限与容量。 [工作原理](https://docs.openclaw.ai/automation/cron-jobs/how-it-works) · [管理任务](https://docs.openclaw.ai/automation/cron-jobs/managing-jobs) · [恢复配置](https://docs.openclaw.ai/gateway/config-automation) |
| **Hermes Agent** | 自然语言、CLI、Cron 和工具管理，支持一次、周期、暂停、停止、立即运行。通常新开会话，可挂载技能，结果可写本地或投递 IM | 本地模式由 Gateway 调度。没有可用 Gateway 的独立 tick 会跳过 Agent 任务。开发文档另有托管触发器接口 | 将触发、执行和投递分开。并发领取、时区和宽限应有明确数据和测试。 [用户指南](https://hermes-agent.nousresearch.com/docs/user-guide/features/cron) · [内部设计](https://hermes-agent.nousresearch.com/docs/developer-guide/cron-internals) |
| **Claude Cowork** | 左侧 Scheduled、手动表单或对话确认。每次形成独立会话，可查看计划和历史，能选审批模式 | 当前文档以远程执行为主。选择本地文件夹会开启「需要此电脑」，此类任务仍要求设备唤醒且 Claude Desktop 运行，选项受组织设置影响 | 在创建时直说任务去哪运行、需要什么权限；对话生成计划后让用户确认。 [Claude Cowork 官方帮助](https://support.claude.com/en/articles/13854387-schedule-recurring-tasks-in-claude-cowork) |
| **MuleRun** | Toolbox 日历或对话创建。一次、周期和间隔，结果回到 MuleRun 或连接的 IM | 依赖用户的 MuleRun Computer 云主机实例。实例运行即可触发，浏览器可关闭 | 云执行需要明确的资源主体、生命周期、凭证和结果存储。渠道只是交付目的地。 [Scheduled Tasks](https://help.mulerun.com/features/scheduler) · [产品能力](https://help.mulerun.com/features/) |
| **Codex / ChatGPT 桌面** | 可创建独立任务或延续现有会话。Scheduled 集中回顾，项目任务可选本地目录或 Git worktree，未读提示帮助检查结果 | 项目任务需要机器开机、目录存在且桌面客户端运行。Web 任务使用上传文件和连接工具，有独立的可用性和数据边界 | 复用会话结果和应用内收件箱。任务要明确工作目录、隔离方式和审批边界。 [当前官方指南](https://learn.chatgpt.com/docs/automations?surface=app) · [Codex 自动化能力更新](https://openai.com/index/codex-for-almost-everything/) |

竞品资料按上述日期查阅。闭源桌面产品的行为来自公开官方资料，未逐一安装试跑。公开资料没有说明的错过策略、审批细节和本地边界不外推。Cowork 与 Codex 的产品能力均按当前文档核对，避免把旧版的桌面发布说明套用到当前云端或本地模式。

## 开源实现能借到什么

- **OpenClaw** 的 `ops-lifecycle.ts` 将调度器启动、状态装载和运行恢复接到 Gateway 生命周期，`jobs-scheduling.ts` 维护下一次时间及逾期判断，`ops-run.ts` 把手动运行纳入队列和运行确认。有合适的宿主后，可按「计划、单次运行、执行器」三个职责切分，便于测试重启后哪些运行能继续入队。 [生命周期源码](https://github.com/openclaw/openclaw/blob/main/src/cron/service/ops-lifecycle.ts) · [调度状态源码](https://github.com/openclaw/openclaw/blob/main/src/cron/service/jobs-scheduling.ts) · [运行入口源码](https://github.com/openclaw/openclaw/blob/main/src/cron/service/ops-run.ts)
- **Hermes** 的 `jobs.py` 维护任务及下次执行时间，任务文件写入使用临时文件和替换。`scheduler.py` 用进程级和任务级领取约束隔离重叠执行，`scheduler_provider.py` 把触发器与执行及交付拆开。值得保留职责边界，首版可以用单 owner 和数据库事务实现更窄的故障语义。 [任务状态源码](https://github.com/NousResearch/hermes-agent/blob/main/cron/jobs.py) · [调度执行源码](https://github.com/NousResearch/hermes-agent/blob/main/cron/scheduler.py) · [触发器源码](https://github.com/NousResearch/hermes-agent/blob/main/cron/scheduler_provider.py)

以上是直接阅读上游公开源码的定点核对，链接指向查阅时的主分支路径。本轮无须安装或下载整库，也没有复制上游实现。[既有架构对比](011-architecture-comparison.md)保留较早的 OpenClaw、Hermes 和 OpenCode 调研背景。

## Ultrawork 和 MyWork 的现有地基

| 层面 | 已核对的项目现状 | 对方案的影响 |
| --- | --- | --- |
| 需求与 UI | 需求和功能清单将定时任务列为规划。早期原型有侧栏列表和确认卡片的模拟数据，正式侧栏仍写着 TODO 且隐藏。正式路由里没有任务页。 [需求](../requirements.md) · [功能清单](../../design/product/feature-checklist.md) · [侧栏](../../packages/client/desktop/src/components/layout/left-sidebar.tsx#L378) · [路由](../../packages/client/desktop/src/router.tsx#L36) | 复用命名和导航模式。旧原型的「最近五条」放到独立管理页，避免挤压现有会话树 |
| 包与发行 | 根 workspace 保留 `packages/proactive/*` glob，规划中的 `@agent/proactive-cron` 目录和构建入口均缺失。Tauri 安装包包含四个现有 sidecar。两品牌从同一源码构建。 [架构规划](../architecture-phase1.md) · [Tauri 构建配置](../../packages/client/desktop/src-tauri/tauri.conf.json#L38) · [Release CI](../../.github/workflows/release.yml) | 当前缺的是整条运行链。把新调度模块编入现有二进制可沿用当前发行矩阵 |
| 运行生命周期 | 关窗成功隐藏后，应用和 sidecar 仍在运行。显式退出会关停 sidecar。Windows/Linux 托盘初始化失败时，关窗会退出。OpenCode 就绪后，ACP sidecar 后台启动。 [ADR-074](../decisions/074-close-to-background.md) · [宿主启动](../../packages/client/desktop/src-tauri/src/lib.rs#L7179) | 调度若驻留 ACP sidecar，可跨 WebView 重载，保留现有平台生命周期与端口机制 |
| 会话和分发 | ACP sidecar 已承载编排与 Team 路由，通过按工作区的 Connector 创建 OpenCode 会话。OpenCode `prompt_async` 的 204 只代表提交。窗口里的交互式完成、断流、免费模型回退另有逻辑。 [sidecar 入口](../../packages/agent/acp-client/src/index.ts) · [Connector 组装](../../packages/agent/acp-client/src/orchestration.ts) · [回合等待](../../packages/core/orchestrator/src/turn.ts) | 可复用确定工作区和发送的链路。调度还须确认 SDK 回执、最终输出及断流后的快照，收不到终态时显示真实状态 |
| 权限 | 当前 vendor 中 OpenCode 内置 Agent 的默认规则较宽。Connector 的布尔 `tools` 表作为会话权限持久化，可能覆盖创建时的规则。外部 ACP 的工具、模型和问题能力也并不一致。 [OpenCode Agent 默认值](../../vendor/opencode/packages/opencode/src/agent/agent.ts#L91) · [权限写入](../../vendor/opencode/packages/opencode/src/session/prompt.ts#L1304) · [ACP 能力](../../packages/agent/acp-client/src/inproc-acp-backend.ts#L25) | 验证只读候选策略时，必须从执行端确认未知工具、本地越界、插件和 MCP 都被拦住，不能用提示词或拒绝弹窗作安全边界 |
| 品牌和数据 | 宿主发布经校验的品牌上下文，运行租约按品牌隔离。通知已有三平台插件和配置，通知点击唤回及投递观测有已知限制。 [ADR-075](../decisions/075-independent-brand-releases.md) · [通知 ADR](../decisions/053-completion-notifications.md) | 调度状态落独立品牌数据目录，应用内历史负责可查和可恢复，横幅和系统通知提供辅助 |

源码对照以本地 `main` 和 `v0.3.15` 为准。子模块工作区存在既有改动，相关发布行为仍须用构建流程应用的受管补丁和实际签名安装包确认。

## 方案选择

| 方案 | 好处 | 代价与适用时间 |
| --- | --- | --- |
| WebView 定时器 | 页面原型最短路径 | 应用路由重载和 WebView 生命周期会干扰执行，离线状态和落盘恢复分散。适用于演示 |
| **现有 ACP sidecar 内的独立调度模块** | 已有 Bun、Hono、品牌上下文、认证及 OpenCode Connector；后台和安装打包路径清晰 | 同进程故障域。需隔离 SQLite 初始化、计时和执行资源，保证调度故障时编排、Team 和普通对话仍可用。推荐首版 |
| Tauri Rust 持有完整调度器或新增常驻 sidecar | Rust 可观测原生窗口和通知；独立进程可以隔离调度故障域 | Rust 路径需重接 Agent 调用与事件状态；新 sidecar 还需三平台打包、端口、准确退出、租约和恢复。调度压力或运行承诺改变时复评 |
| 系统级常驻服务或云 | 前者可在应用退出后仍运行；后者可摆脱个人设备在线条件 | 系统级服务要分别实现安装、权限、唤醒、更新与宿主互斥，设备关机依然无法执行。云端要解决数据和凭证授权、文件可达性、费用和同步 |
| 把计划交给外部 Agent 的原生 Cron | 可沿用某些 Agent 的特性 | 只覆盖部分后端。同一计划可能跨运行进程、授权域和品牌，用户难以统一查询或停止。未来可按显式能力设计互操作 |

首版范围以「设置一次、到点自动生成可追踪的结果」为验收目标。对标最有价值的扩展是会话创建草稿和可控投递；是否扩展到退出后或者全天候执行，取决于用户任务是否真正需要持续可用的运行环境。 [方案与后续切片](../../changes/002-scheduled-tasks/design.md)

## 桌面体验复核

初稿已经覆盖任务、运行、会话的闭环，可进入产品评审。真实发布仍需解决两项工程问题，一是能否在共享 OpenCode 中证明只读边界，二是断流、停止及重启后能否识别实际回合状态。首版对标目标是让用户重复完成有产出的本机工作。频率选项和定时表单齐全，也无法替代可用的数据来源。

| 差距 | 建议 |
| --- | --- |
| QoderWork 能从对话创建、使用附件及现有工具、写本地文件。WorkBuddy 提供模板和推送。本方案的文本只读路径适合已有本地资料，不足以完成在线早报、整理 Excel 或自动发报告 | 首版用两条本地文本范例和可试跑的草稿降低门槛，发布前以真实文件验证每日摘要、周报和会前提纲。下一步先评审「从对话创建待确认草稿」，然后根据试用需求在手动 Markdown 导出、只读数据源和定向投递中选择一个增量。 [QoderWork](https://docs.qoder.com/zh/qoderwork/scheduled-tasks) · [WorkBuddy](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Automation-Guide) |
| QoderWork 提供保持系统唤醒，WorkBuddy 设置也区分本地任务执行期间的保持唤醒。两者都涉及系统电源行为 | 首版说明托盘、休眠和错过规则。睡眠前防空闲休眠、已休眠后的唤醒、合盖和关机分别处理。只有发现漏跑显著时才评估明确的电源选项，先验证各平台默认策略、电池与恢复。 [QoderWork](https://docs.qoder.com/zh/qoderwork/scheduled-tasks) · [WorkBuddy 系统设置](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Setting) |
| Codex 有独立任务和已有会话续跑，项目也可选 worktree。Claude Cowork 的本地目录计划和远程计划有各自的审批及运行条件 | 首版沿用独立会话，结果集中入历史。将来开放写入前明确目录、授权、写入冲突及重跑规则。按项目隔离、续聊和云端各自验证。 [Codex](https://learn.chatgpt.com/docs/automations?surface=app) · [Claude Cowork](https://support.claude.com/en/articles/13854387-schedule-recurring-tasks-in-claude-cowork) |

### 首版交付标尺

1. **用户能完成一项真实工作。** 用合成工作日志、纯文本会议记录及受支持的表格文本测试。模型需要引用当前资料里的事实，不用预填答案充当成功。范例明确当前支持的输入与输出。如果用户的主要输入是附件、邮件或日历，先确定一个可验证的数据源，再确认首发范围。
2. **错过与过期可预期。** 初稿用同一个 2 分钟约束恢复和排队。三个日常任务同时设为 09:00 时，只要第一个跑了 3 分钟，另外两条就可能都被跳过。修订稿分开限定。重复任务在恢复后可补最近一次，原时刻后最迟 30 分钟启动，排队最多 15 分钟。一次性任务仍只给 2 分钟。用 09:12 恢复、09:29 入队和更晚恢复验证上限及文案。个别严格准点的重复任务需要「永不补跑」时，先用用户实际用例决定是否增加任务级策略。 [时间规格](../../changes/002-scheduled-tasks/spec.md#req-sched-004)
3. **故障能被用户识别、停止并恢复。** 区分可确认的运行条件、队列过期、权限及额度原因，共用「到点时应用未能调度」表达无法定位原因的错过。相同配置连续失败时暂停，提供批量暂停自动运行和单次停止。应用能说明下一次何时运行、什么时候需要处理。 [故障与维护规格](../../changes/002-scheduled-tasks/spec.md#req-sched-011)

### 可能的负作用和验证办法

| 可能的负作用 | 首版处理和验证 | 仍需接受的代价 |
| --- | --- | --- |
| 本地休眠、托盘退化、用户退出导致漏跑，重复任务在恢复后可能较预期晚 | 表单和详情展示本机条件及延迟启动。双品牌三平台测关窗、锁屏未休眠、休眠、显式退出和恢复。一次性任务过期后由用户决定是否再跑 | 必须准点且电脑经常关机的任务需要另一种运行环境 |
| 模型费用或免费额度被自动运行消耗，与普通任务共享限额 | 明示试跑及频率成本。同品牌单定时并发、总时限、可确认失败暂停、无自动重放。核对模型请求数，率先覆盖同一时间多任务和双品牌各自执行 | 模型服务的收费与内部重试仍可能超过一次前台请求，两品牌共享一个提供商账号时仍可能互相消耗额度 |
| 本地资料被传给模型，或任务借助工具触及越界文件 | 明示数据去向和读取范围。由引擎端约束目录、格式和读取量，验证本地链接、敏感文件、隐式加载、普通对话与第三方工具隔离。日志、通知和诊断只保留排错所需字段 | 对所选目录内容的业务敏感性仍需用户判断，文件名筛选不能穷尽敏感内容 |
| 大量会话、闪烁和提示干扰交互 | 自动会话归定时任务历史，复用只读查看和复制。重复失败限制系统提醒，应用内保留结果。建议 90 天运行明细，保留原会话索引和去重水位 | 仍会增加本地会话、SQLite 与索引开销，用户需能删除长期保留的会话 |
| 常驻耗电、后台回合抢占资源，调度故障波及 ACP/Team | 无计划时停止扫描。有计划用有界扫描和并发上限，不强杀共享引擎。对比功能关闭、无任务、启用多项计划、正常交互加后台任务四组的空闲唤醒、CPU、内存、响应和文件增长。验证错误库不会拖累普通对话与 Team | 共用进程仍处于同一故障域。实际测到有不可接受的干扰时，才重新评估拆分 sidecar |
| 出现结果未知、空会话、回退后误补跑 | 发送前记录提交意图，确认回合终态，未知结果保留为中断。受管回退先加维护标记，恢复从未来继续。把预备失败的空会话留在定时功能的查询范围，避免出现在普通侧栏 | 用户可能需要查看部分结果并手动重跑。自行换回旧包的间隔未必可识别，按普通停机窗口恢复 |
| OpenCode 升级影响权限、普通对话或历史查询 | 权限及会话分类尽量缩小改动面。每次升级 vendor 时用已复用的真 sidecar 用例验证普通回合和受控回合的行为 | 若需维护 vendor 补丁，后续版本会增加兼容核对和回归成本 |

修订范围的工程估算为 **17–28 人日**，包括两品牌三平台验收。主要变数是共享引擎的权限和生命周期能否用窄改动验证。若需要较深的引擎改造，暂估再加 5–10 人日。先用 3–5 人日验证关键链路并校准总量。以上为计划估算，实际工时、耗电、延迟和模型账单需交付阶段取证。 [分项估算](../../changes/002-scheduled-tasks/tasks.md)
