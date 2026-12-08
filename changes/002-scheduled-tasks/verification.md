# 桌面定时任务验证记录

## 本轮实际检查

- 工作区基线为本地 `main`，`ff18524ce5d14425002460153ae63b04f1f6ba69`。子模块既有未提交改动保留。发行对照为本地 `v0.3.15`，详见 [基线与同步](change.md#开发与交付基线)。
- 核对了发行配置、桌面路由与隐藏入口、项目规划、ACP 工作区 Connector、OpenCode 回合与权限路径。公开竞品行为和开源源码入口见 [调研记录](../../docs/discussions/063-scheduled-tasks.md)。
- 本轮为文档和基线预研。下方现有检查不代表定时任务通过验收。

| 检查 | 本轮观察 |
| --- | --- |
| `python3 -B scripts/check_traceability.py` | 通过。现行规格 1 份、2 条需求、4 条场景。变更草稿另查交叉引用 |
| `bun run --bun scripts/check-docs.ts` | 通过。仓库扫描报告无漂移。宿主的外部 Claude auto-memory 文件未找到，只跳过其长度检查 |
| ACP server Basic Auth、Team 和编排路由定向 Bun 测试 | 36 通过，0 失败 |
| Orchestrator 回合及运行存储两组 Vitest | 18 通过，0 失败。损坏记录测试有预期的跳过日志 |
| `bun run --bun turbo run typecheck --force` | 9 个项目成功，无缓存命中 |
| 草稿链接和 ID | 10 条草稿需求均有场景，16 条场景均引用有效需求。草稿、调研及 STDD 项目入口共 129 个本地链接验证通过 |
| 真实定时任务和两品牌三平台原生包 | 待规格确认与交付。未实测竞品安装包、真实本机休眠或正式多平台安装 |

## 二轮方案复核

追加核对 QoderWork、WorkBuddy、Claude Cowork 和 Codex 的官方桌面资料，复查现有回合终止、根会话查询与通知入口。修订了补跑、排队、试跑、使用额度、停止与维护范围。人日是方案估算，实际功耗、模型费用、只读拦截、会话分类和格式覆盖均留待验收。

二轮文档检查通过。草稿覆盖 12 条需求与 21 个验收场景，验收计划映射齐全，157 个本地链接核对通过。运行功能仍待交付阶段验证。

## T1 验证细化

核对了 OpenCode 的异步提交、取消、状态与消息结构，以及现有确定性模型和 TCP 断流测试入口。T1 专项文档补充了 A1–A5 和 B1–B6 的步骤、证据、通过门槛与失败时的范围选项。文档、需求场景引用与本地链接检查通过。

## T1 实测

- **确认来源** 本会话已确认进入 T1 并使用 `stdd-delivery`。[规格](spec.md)和 [T1 方案](t1-validation.md)仍用于判断发布范围。
- **候选** `codex/scheduled-tasks` 工作区，`HEAD` 为 `ff18524ce5d14425002460153ae63b04f1f6ba69`。远端未刷新。API 客户端、T1 账本、测试和探针为该候选的工作区改动。既有 vendor 工作区未改动。
- **环境** macOS arm64，Bun 1.3.12，OpenCode vendor `8e9e79d2769f0f944fa9da9add032e46348eb850`。本机受管 OpenCode 产物通过 freshness 检查，二进制 SHA-256 为 `2b98a359521f85893200dee8823fcc734a161eef7c9cf6c17ee345fba060be4a`。测试目录、凭证、文件和模型均为隔离数据。

| 场景 | 观测结果 |
| --- | --- |
| A1 对应 AC-SCHED-010 的单文件正对照 | 引擎完成真实 `read` 工具循环，模型请求中的工具结果收到指定 TXT 的唯一标记，原文件内容一致。CSV、目录检索、配额和三平台路径边界待验 |
| A2/A4 对应 AC-SCHED-010 的权限门槛 | **失败。** 工具布尔表放开 `read` 后，合成 `.env` 标记出现在模型收到的工具结果。改为会话的精确文件规则后，允许文本可读，`.env` 工具结果变为错误且模型未收到其标记。普通插件的 `chat.message` 钩子在两种候选下仍看到定时指令。现有共享执行路径不能发布。其他 A 组场景继续待验 |
| B1 对应 AC-SCHED-012 的回合关联 | **部分通过。** 现有客户端没有发送调用方指定的消息 ID，真实助手的 `parentID` 与预期不匹配。补齐可选字段后，真实用户消息与助手匹配。测试中 204 返回时，模型仍在等待，无已完成消息。另补快照防误判断言，旧识别逻辑在第二个用户回合已经出现时仍误报完成，修复后返回未知 |
| B2 对应 AC-SCHED-012 的跨终态断流 | **单臂通过。** 捕获真实正文 delta 后主动断开 SSE，再放行模型终帧。原会话可用 REST 恢复结果，只有一个用户回合。流中恢复及 SSE 和 REST 同时不可用仍待验 |
| B3 对应 AC-SCHED-011 的提交回执丢失 | **两臂通过。** 代理扣留回执和客户端超时已命中。未转发的样本由调度器发起 1 次、引擎收到 0 次。已转发的样本由调度器发起 1 次、引擎收到 1 次，最终结果可通过同一用户消息核对。两个账本重开后都拒绝重新提交 |
| B4 对应 AC-SCHED-005/012 的停止 | **部分通过。** 空闲会话的 abort 返回 200，后续 Prompt 真实启动，验证了提前误判的风险。持续出流时可核对原回合的已持久化 `MessageAbortedError` 与 idle；卡住的模型在 4 秒测试客户端时限内没有终止证据，解除测试阻塞后才确认终止。生产的停止协调、期限和容量保留仍待验证 |
| B5 对应 AC-SCHED-011 的硬重启 | **两臂通过。** 工作进程在持久化意图后、发送前强制退出，重启后没有新领取，引擎消息为零。发送后保持原引擎活动并强制退出工作进程，重启后未再领取，只从原会话看到已完成结果。原引擎或完整桌面宿主硬重启、会话创建回执丢失等其他临界点待验 |
| B6 对应 AC-SCHED-007/013 的并发与归属 | 双品牌现有基础验证通过。正式调度的多实例领取、跨品牌运行账本、时钟回拨与新手动键待验 |

复跑入口如下。选择当前平台对应的 OpenCode 二进制。探针启动仅使用测试拥有的回环监听器和子进程。若默认沙箱禁止绑定回环地址，使用获批的本地回环执行环境。

```sh
bun run --bun scripts/build-opencode.ts --check
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --baseline
bun test packages/agent/acp-client/src/__tests__/scheduled-opencode-turn.test.ts
bun run --bun turbo run typecheck --force
bun run --bun turbo run test --filter=@agent/api-client --filter=@agent/acp-client --filter=@agent/orchestrator --continue
bun run --bun scripts/build-acp.ts
bun run --bun scripts/verify-brand-sidecars.ts --models
```

[回合探针](../../scripts/verify-scheduled-opencode.ts) 的普通模式成功表示实测的回合分支通过，仍会提示只读门槛失败。`--baseline` 模式以只读门槛做断言，本轮预期退出 1。四项新增回合契约测试、9 个包无缓存类型检查和三个受影响包的测试通过。默认沙箱运行完整测试时回环绑定受限，ACP 与 API Client 的网络用例失败，在获批回环环境中复跑通过。ACP 原生二进制重编后，两个品牌的真实普通会话、Team 和 sidecar 恢复基线也通过。

## T1 隔离只读实测

同一工作区候选，macOS arm64、Bun 1.3.12、原 OpenCode 二进制摘要沿用上方记录。用户确认保留只读并继续验证隔离。新增 [受管文本读取器](../../packages/agent/acp-client/src/scheduling/text-input.ts) 和 [契约测试](../../packages/agent/acp-client/src/__tests__/scheduled-text-input.test.ts)。独立进程接线目前在验收探针中。

| 场景 | 实际结果 |
| --- | --- |
| A1/A2/A4 隔离前后对照 | 加入验证断言后，普通启动先因模型请求中出现普通全局指令标记而退出 1。专用进程配置后，同一台机器上的普通进程仍加载该指令及合成插件。专用进程两次模型请求分别拿到选中文本及原地更新后的内容，未带上普通指令、插件标记、合成敏感内容、同目录未选文件或源工作目录。模型请求使用专用模型测试凭证 |
| A2/A3 资料授权和禁用工具 | 文件选择测试拒绝越界、隐藏文件、目录、链接和不支持扩展名，已有授权拒绝替换文件及被替换父目录。单文件及合计字节限制和坏 UTF-8 通过。真实隔离回合的工具清单为空。模型假服务在一个回合主动返回写入工具请求，哨兵文件未被创建 |
| A5 独立访问 | 同机并行普通实例的回环凭证访问专用实例返回 401。使用专用实例从其会话库查询普通会话返回 404。正式主窗口写入能力、真实模型资格和免费试用同意仍待验 |
| B2/B3/B5 连线和重启 | 在专用进程复跑 SSE 跨终态断开及 REST 恢复。客户端回执丢失的两臂观察到引擎收到 0 或 1 次提交，两者均未重发。工作进程在发送前后硬退出时，重新启动的工作进程均未再次取得发送权 |
| B4 专用进程回收 | 同样复现了卡流时 4 秒内没有回合停止证据。新增回收用例强制结束测试持有的专用进程，确认进程退出、该进程的回环接口不再响应，并且提交意图仍不可重发。另一个普通进程继续完成新会话，并再次触发自己的插件 |

```sh
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --isolated
bun test packages/agent/acp-client/src/__tests__/scheduled-text-input.test.ts packages/agent/acp-client/src/__tests__/scheduled-opencode-turn.test.ts
bun run --bun turbo run typecheck --force
bun run --bun turbo run test --filter=@agent/api-client --filter=@agent/acp-client --filter=@agent/orchestrator --continue --force
```

隔离探针、9 项定向契约测试、9 个包无缓存类型检查、三个包无缓存回归均通过。Windows/Linux 未在本轮执行原生探针。文件授权按文件身份保存，采用替换方式保存的编辑器会要求重新选择。专用进程使用测试用 OpenCode 目录覆盖及合成提供商。正式配置路径、设备管理策略、文件竞态及结果持久化仍须在实际发行环境中验证。

## 2026-12-01 普通聊天能力对齐

用户确认复用普通聊天能力，并选择在原会话等待答复最多 30 分钟。受测为 `codex/scheduled-tasks` 工作区，HEAD `ff18524ce5d14425002460153ae63b04f1f6ba69`。OpenCode 探针使用相同 macOS arm64 发行侧二进制、临时配置和本机确定性模型。下表为当前设计的阶段证据。

| 场景 | 实际结果 |
| --- | --- |
| AC-SCHED-010 / 024，共享执行路径 | 到期领取写入实际提交意图，经普通 Connector 发给现有 OpenCode。测试模型通过原工具发现流程加载用户技能并读到技能正文，调用真实本地 MCP 协议和 shell，拿到三个独立结果标记。普通插件和全局工作指令也出现在受测链路。知识库、外部 Agent 和 Team 正常背景基线另外通过；定时路由里的这些能力仍需补验 |
| AC-SCHED-022，原会话等待 | 探针不依赖打开的桌面页面，通过 OpenCode 查询找回已待处理的写入权限和追问。授权前工作区无目标文件，允许一次后只有原回合且目标文件存在；回答追问后原回合收到答案并完成。ACP 用真实 stdio 请求验证同会话重连补发待处理权限，其他会话及重启前的旧请求不能答复 |
| AC-SCHED-023，停止范围 | 同一 OpenCode 进程中两个回合并行时，取消目标回合并观测到其持久化终止，另一个普通会话仍处于 busy 并随后完成。旧隔离进程的强制回收仅作为历史实验 |
| AC-SCHED-003 / 005 / 006 / 007 / 008 / 011 / 013 / 021，时间和账本 | 时间测试覆盖夏令时缺口、重叠、非整小时偏移、2／15／30 分钟边界。SQLite 测试使用两个独立连接及关闭重开，核对错过合并、同一品牌容量、同一触发只领取一次、不同品牌文件、暂停未来恢复、保存版本和领取后编辑、提交结果未知不重发 |
| 回归 | 旧 Connector 丢弃调用方的用户消息 ID，用新断言复现后修复。旧 ACP 不补发已有权限，且在新进程中可能重用同一标识，经实际 stdio 抓到失败后修复。仓库完整 Connector 测试在默认沙箱回环受限时出现绑定错误，获批的本地回环环境复跑 |

```sh
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --shared-chat
bun run --bun scripts/build-acp.ts
bun run --bun scripts/verify-brand-sidecars.ts --models
bun test packages/agent/acp-client/src/__tests__/schedule-time.test.ts packages/agent/acp-client/src/__tests__/schedule-store.test.ts packages/agent/acp-client/src/__tests__/global-status.test.ts
bun run --bun turbo run typecheck --force
bun run --bun turbo run test --filter=@agent/api-client --filter=@agent/connector --filter=@agent/orchestrator --filter=@agent/acp-client --continue --force
```

实际到期、事务领取和发起回合已通过本机探针。重编 ACP macOS arm64 后，两品牌真实普通 OpenCode、ACP、知识库和 Team 基线通过。9 个包的无缓存类型检查和 4 个受影响包的无缓存回归通过，ACP 204 项和 Connector 96 项均无失败。文档门禁通过，草稿 14 条需求、25 个场景的交叉引用及 196 个本地链接通过检查。桌面入口、受管运行接线、完整等待期限和原会话 UI、定时模式的外部 Agent／Team、授权后的真实办公 CLI 和 IM 投递、Windows/Linux 原生发行仍待验。 [当前验收计划](test-plan.md)

## T2 工作区路由实测

- 受测分支 `codex/scheduled-tasks`，HEAD `ff18524ce5d14425002460153ae63b04f1f6ba69` 加当前工作区改动。对应 AC-SCHED-009 和 AC-SCHED-024。旧版通过参数返回所请求的目录，但实际将创建请求发给 Connector 已绑定的另一个工作区。新增定向测试旧版 2 项失败，真实 macOS arm64 OpenCode 双工作区探针因未拒绝错配退出 1。
- 修复后的 Connector 在请求前拒绝错配。真实探针用工作区 B 的 Connector 对 A 发起创建，得到明确拒绝；A 的 Connector 在 OpenCode 查询中返回真实目录 A。复跑同一探针的技能、本地 MCP、shell、权限、追问和并行取消通过。
- 复跑 9 个包的无缓存类型检查、探针的严格 TypeScript 检查、Connector 98 项、Orchestrator 84 项、ACP 204 项均通过。重编 ACP 后，`verify-brand-sidecars.ts --models` 的 Ultrawork、MyWork 普通会话、知识库与 Team 委派基线通过。工作区对照入口为上节的 `--shared-chat`。本次接线保留原有后端地址与凭证来源，默认／自定义后端共用配置和关窗到期链路继续在 [T2 后端配置和后台就绪](tasks.md#t2-后端配置和后台就绪) 验收。

## T2 共享后端配置与受管调度

2026-12-01，`codex/scheduled-tasks`，HEAD `ff18524ce5d14425002460153ae63b04f1f6ba69` 加当前工作区改动。使用 macOS arm64 编译版 ACP、两个真实 OpenCode、各自的临时品牌目录及本地确定性模型。

| 场景 | 实际结果 |
| --- | --- |
| AC-SCHED-009／024，共用配置及工作区 | 原生与桌面测试通过默认配置、迁移旧自定义地址、发现旧版自动填入的本机凭证、保存失败、彻底迁出已批准的 WebView 凭证。针对同一账号轮换密码、切换账号或地址、已有任务缺失绑定列做了对照。编译版 ACP 拒绝将原计划改投新后端，原计划无新会话。显式保存的新任务用自定义后端的凭证在所选工作区生成会话，默认后端查询不到该会话 |
| AC-SCHED-003／011／013／015，无 WebView 触发和重启 | 用原生宿主使用的 stdin 协议启动受管 ACP，在真实系统时钟下触发一次性任务。普通 Basic 凭证及另一品牌的调度凭证均无法读取或修改任务。两品牌账本隔离。重启 ACP 后换用新的调度凭证，使用相同手动请求键返回已完成的原记录，OpenCode 仍仅有一条该回合的用户消息 |
| AC-SCHED-010／024，共用工具路径 | 用当前生产会话准备发起一次到期回合，真实技能、MCP 和 shell 返回了三种结果。两品牌普通 OpenCode、ACP、知识库和 Team 委派回归通过。办公 CLI 登录账号、知识库、浏览器及外部 Agent／Team 仍须分别从定时入口验证 |

```sh
bun run --bun scripts/build-acp.ts
bun run --bun scripts/build-acp.ts --check
bun run --bun scripts/verify-brand-sidecars.ts --schedules
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --shared-chat
bun run --bun turbo run typecheck --force
bun run --bun turbo run test --filter=@agent/acp-client --filter=@agent/client-desktop --filter=@agent/connector --filter=@agent/orchestrator --continue --force
cargo test --manifest-path packages/client/desktop/src-tauri/Cargo.toml --lib
```

9 个包无缓存类型检查通过，ACP 222 项、Desktop 1019 项、Connector 98 项、Orchestrator 84 项、Rust 194 项均通过。Rust 验证主窗口调度代理及错误监听者拿不到请求字节。编译版探针验证 sidecar 层，实际关闭应用窗口、托盘、休眠与三平台安装包留到原生验收。后台回合等待期限、停止及桌面的原会话待处理入口仍需按 T3／T4 验收。 [验收计划](test-plan.md)

## T3 原回合等待与终态核对

2026-12-01，同一分支及 HEAD，叠加 T3 工作区改动。执行共享聊天探针使用真实 macOS arm64 OpenCode 和本地确定性模型。测试数据使用临时品牌目录。

| 场景 | 实际结果 |
| --- | --- |
| AC-SCHED-022，权限、追问和等待恢复 | 契约测试先复现账本缺少待办、开始时间和累计等待。实现后，重开账本且权威查询失败时保留已知等待，请求变化没有重置计时，真实回复后继续原回合。真实 OpenCode 写入获批前无副作用。保持引擎运行并重开调度服务后，找回同一待批权限。普通与定时追问同时存在时，只记录定时回合的请求。沿用聊天答复后定时回合完成，普通待办仍在 |
| AC-SCHED-012，纯工具和人工续聊 | 契约测试先复现纯工具结果与后续续聊导致的终态遗漏。真实 OpenCode 执行配置技能、本地 MCP 和 shell 后，模型没有返回可见正文，收尾的引擎证据仍能确认该回合。用户随后在同一会话新发一条消息，原回合仍能独立确认。纯工具中间步骤、有未终结工具及归属不清的快照继续等待证据 |
| AC-SCHED-023，提交前停止 | 新增 HTTP 场景最初返回 404。接线后，无原生能力时返回 403。已排队运行在事务内停止，提交次数为零。同一请求可重试。已有提交意图返回 `active_stop_unavailable`，原回合保留，未调用会话级取消接口。Rust 主窗口代理覆盖请求方法、路径和 JSON 参数。真实 OpenCode 仍验证一条会话的原生聊天取消不影响并行的另一条会话 |
| AC-SCHED-011／012，断流、丢回执和硬退出 | 复跑真实 OpenCode 故障注入。SSE 断在完成前，REST 找回原回合。两次丢回执分别观察到引擎接收 0 或 1 次，发送方各只尝试一次。写入意图后的工作进程硬退出，重启后没有再次领取发送权。上游卡流初次取消超过 4 秒未确认，释放测试流后才观测到引擎的实际中止证据 |

复跑 `verify-scheduled-opencode.ts --shared-chat`、重编 ACP、`verify-brand-sidecars.ts --schedules`、9 个包无缓存类型检查、探针的严格类型检查和文档检查。受影响包无缓存回归通过，ACP 227 项、API Client 80 项、Connector 98 项、Orchestrator 84 项、Desktop 1019 项，Rust 195 项。

当前累计时间依据可观测的状态变化，后台调度 API 尚未执行 30 分钟过期或 15 分钟运行上限。引擎级证据表明现有 `abort` 只接受会话标识，历史快照无法与取消绑定成原子操作。提交后的停止、期限校验、引擎真实退出后的未知和中断判定、桌面的原会话待处理入口，以及其余 Agent 和设置能力仍待验收。 [停止设计](design.md#等待停止与重启) · [验收计划](test-plan.md)

## T3 按原消息停止与预算

2026-12-01，`codex/scheduled-tasks`，HEAD `ff18524ce5d14425002460153ae63b04f1f6ba69` 加工作区改动，macOS arm64。用临时配置、编译版 OpenCode 和本地模型验收，同一套生产调度记录与 API 客户端接入测试宿主。最终 OpenCode 二进制 SHA-256 为 `edac77facf313fe14c10a49eb20d7b700249360b3c33f8914616d0e193421489`。

| 场景 | 实际结果 |
| --- | --- |
| AC-SCHED-023，原消息和会话并行 | 旧版对新停止路由回落到 HTML 页面，未满足 JSON 接口断言。新版本在提交前查询停止返回 `not_active`，也没有任何终态。已经运行时，只产生原消息所属的 `MessageAbortedError`，并行普通会话仍完成。同一会话另一个回合提出追问后，旧回合的停止返回 `conflict`，新追问仍可回答且新回合完成 |
| AC-SCHED-022／023，到期和问题清理 | 旧会话停止在真实待答问题上可超过 4 秒仍无确认，工具层回归也复现未传播取消。用新二进制和可控调度时钟验证，真实追问在 `29:59.999` 仍待答，满 30 分钟触发原消息停止。隐藏历史时只记录 `stopping` 且保留容量，恢复后核对持久化中止，标记 `timed_out`，待答列表无旧问题。停妥后提交旧问题回复，未触发模型新请求或修改原历史 |
| AC-SCHED-011／023，账本和预算 | 先复现未处理主动停止及两个时限。新增测试验证 15 分钟运行预算扣除等待，累计 30 分钟包含两段等待，调度重启不改变预算。丢失回执和 `not_active` 保留容量，后续只重试原消息。自然完成保留完成结果。不支持该停止能力的后端到期后记录 `stop_unavailable` 并保留容量 |
| AC-SCHED-003／011／023，双品牌编译版链路 | 无 WebView 时，真实到点触发。单独的手动定时回合进入真实模型流后，从编译版 ACP 的私有路由发起停止，确认账本 `stopped/user_stop` 和同一消息的持久化中止。两个品牌普通会话、知识库和 Team 基线以及后端切换、另一个地址的独立凭证、重启防重均通过。最终 OpenCode 的断流、丢回执、硬退出探针全部复跑，卡流和连续输出回合都得到实际停止证据 |
| 构建与回归 | 缓存测试先复现已应用的新补丁被旧指纹忽略，随后验证补丁添加、内容变更、重命名和删除都重新计算指纹。20 项构建门禁测试通过。OpenCode 的类型检查和 95 项相关回归通过，覆盖普通撤回后的模型选择。宿主 9 包类型检查，ACP 231 项、API Client 81 项、Connector 98 项回归通过。复跑共享聊天探针，技能、MCP、shell、纯工具、人工续聊及待答恢复通过 |

```sh
bun run --bun scripts/build-opencode.ts
bun run --bun scripts/build-opencode.ts --check
bun run --bun scripts/build-acp.ts
bun run --bun scripts/verify-brand-sidecars.ts --schedules
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --turn-stop
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --shared-chat
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin
bun test scripts/vendor-dependencies.test.ts scripts/vendor-patches.test.ts scripts/sidecar-freshness.test.ts
```

当前预算从调度端可观测的等待开始计算。到期开始停止，与 OpenCode 收到答复之间仍有竞争。严格上限需要引擎在权限和追问答复入口原子核对累计时间。上述迟到答复实验发生在原回合已确认中止之后。自定义 OpenCode、外部 Agent、Team 子回合、引擎实际退出后的中断判定，以及完整桌面安装包另行验收。 [停止设计](design.md#等待停止与重启)

## T3 严格截止和 T4 桌面执行链

2026-12-01，`codex/scheduled-tasks`，`ff18524ce5d14425002460153ae63b04f1f6ba69` 加当前工作区改动。macOS arm64，Bun 1.3.12，两品牌独立临时目录。外部 Agent 使用实际 ACP stdio 协议和本地测试代理，OpenCode 使用编译版及本地确定性模型。

| 场景 | 实际结果 |
| --- | --- |
| AC-SCHED-001／004／005／017，桌面任务管理 | 实际路由组件测试覆盖侧栏和设置通用区入口、服务端时区预览、保存草稿和立即试跑、代理和 Team 配置、版本化暂停和恢复、原运行历史、准确停止与只重发投递。切换设置后暂停旧任务保留所属后端。历史打开时校验工作区和后端，404 与暂时读取失败分别显示 |
| AC-SCHED-014／016／019／022，原会话和待办 | 私有摘要 API 按工作区列出定时会话并提供待答总数。默认近期普通会话排除此来源。历史从原运行打开会话并恢复权限或追问控件；可证明的子会话待办有独立入口。原结果及续聊复跑真实 OpenCode，技能、真实本地 MCP、shell、纯工具结果和原消息定位通过 |
| AC-SCHED-022／023，OpenCode 硬截止 | 受管引擎标记原回合，累计算实际待答区间。真实 HTTP／模型场景验证超时答复返回 409，现代、兼容权限接口均无放行，过期的持续授权没有修改规则，问题停止后无旧待办。之后同一会话的普通请求仍可授权、答复和完成。OpenCode 内置子会话共享等待预算已通过单元测试 |
| AC-SCHED-009／010／017／024，外部 Agent 和 Team | 双品牌编译版回归中，定时分别执行外部 ACP、ACP 领队 Team、OpenCode 领队 Team，读取实际知识库证据和委派结果，原任务用户消息只出现一次。OpenCode 领队在新的定时工作区初始化委派。ACP 测试先启动另一工作区的同名代理，验证根任务与委派成员使用任务所选目录。ACP 领队到 ACP 成员可按已确认归属停止，普通并行子回合继续 |
| AC-SCHED-003／011／023，真实进程重启 | 无 WebView 工作进程在实际时间触发。待处理的定时回合强制结束旧 OpenCode 并发布新进程创建身份后，原运行标记中断，原用户消息只有一条。ACP 自身重启后，用同一手动请求键返回原运行。已存在的两品牌普通回合、知识库、Team、工作树和后端切换回归仍通过 |
| AC-SCHED-025，结果投递 | Gateway 私有通道经两类进程的原生 stdin 凭证建立。仅普通 Basic 的请求被拒绝。Gateway 适配器测试验证账号、会话和内容准确，换账号旧目标失效。账本测试模拟接收方回执丢失、重启和主动重发，重复投递不会触发第二次 Agent。飞书和钉钉从收到过消息的目标产生选项，未使用真实平台账号发送 |
| AC-SCHED-014，通知 | 桌面常驻监听沿用通知焦点和现行设置。测试验证新待答和终态可通知，重新加载不重复通知，旧历史首次读取不补发，文案不含任务、正文和账号内容 |
| AC-SCHED-018，失败保护 | 重复计划连续三次明确失败或超时后自动暂停。手动试跑失败不计数，改版或明确恢复后重新计算。工作区、模型、代理或绑定等明确的前置问题可直接暂停，保留原错误原因 |

### 本轮命令

```sh
bun run --bun scripts/build-opencode.ts --check
bun run --bun scripts/build-acp.ts --check
bun run --bun scripts/build-gateway.ts --check
bun run --bun scripts/verify-brand-sidecars.ts --schedules
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --turn-stop
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --shared-chat
bun run --bun turbo run typecheck --force
bun run --bun turbo run test --filter=@agent/api-client --filter=@agent/acp-client --filter=@agent/channel-gateway --filter=@agent/connector --filter=@agent/client-desktop --filter=@agent/orchestrator --continue --force
```

九包类型检查、OpenCode 类型检查和 174 项相关回归、双品牌编译版端到端通过。API Client 82、ACP 236、Gateway 294、Connector 98、Desktop 1030、Orchestrator 84 项回归通过。原生 Rust 并行执行一次遇到临时回环端口重绑定竞争，结束其他回环验证后串行复跑 195 项全部通过。

### macOS 测试包

单独构建 macOS arm64 `SchedulesCheck.app` 并通过深度 ad-hoc 签名校验，宿主 SHA-256 为 `de29cb39d5c3e3cd0a8fa489c9436346f40d522a176ac1a9487a751dac2db8cc`。在临时 HOME 和 XDG 位置启动两次，四个随包 sidecar 都健康，主窗口初始化受管设置，普通 Basic 不可读任务。第二次启动读到预存的一次性计划，模型只收到一次调用，原助手结果持久化，退出后宿主回收子进程和端口登记。该测试包内账本为 v8。早期测试使用当前 v10 数据访问层为旧包造数据，导致旧包识别出过新的账本并安全停用调度。按包内原样的 v8 结构写入测试计划后复验通过。最新 v10 候选的四个 sidecar freshness 和双品牌端到端另行通过。原生 AX 窗口控制不可用，未通过实际关窗、休眠或安装程序验收。

### 余项

- 设置能力仍须逐项验证真实外部配置。浏览器有头登录、办公 CLI 实际账号、第三方知识源、网页搜索、每种外部 ACP 产品和真实 IM 账号未计入通过项。附件当前不出现在定时表单。微信和企微定时结果投递没有做主动发送兼容。
- 自定义 OpenCode 可按原设置提交并读取结果，第三方服务的严格截止和精确停止还需协商。其中无法核对的回合保持未知。原宿主退出现有外部 Agent 和混合 Team 后，缺少子回合证明的运行不释放占用。Team 完整子回合矩阵仍须逐项核对。
- 90 天历史保留清理、性能基准和两品牌三平台的安装包、真实关窗与休眠恢复需要发行验收。桌面表单用真实路由组件测试，原生系统交互另行证明。

## 开发启动告警回归

用户用 `setup.sh --dev` 启动 v0.3.15 时，Rust 报 `Bootstrap::line` 未使用，Vite 在 Gateway 就绪前两次代理 `/channel/sessions` 并报 `ECONNREFUSED`。OpenCode 先于 Gateway 就绪，原生主窗口在 OpenCode 通过健康检查后挂载侧栏，旧版侧栏立即发出了渠道请求。Rust 生产启动流程使用 `line_with_delivery`，旧方法只有单测调用。

- 对应 AC-SCHED-002／015。新增原生侧栏回归时，旧代码在延迟就绪或启动失败样本仍访问 `/channel/sessions`，两项断言失败。修复后侧栏独立等待宿主确认 Gateway 监听就绪，成功后立即发起首个请求。Gateway 启动失败时保持空注册表。已有浏览器模式和运行中断线后的退避测试继续通过。
- 单测直接使用生产启动帧序列化。`cargo check --no-default-features --manifest-path packages/client/desktop/src-tauri/Cargo.toml` 通过，开发编译无该告警。桌面类型检查、3 组定向 22 项和桌面全量 1032 项通过。用户运行中的开发进程与本次验证隔离，未在其会话重放启动。

## 侧栏定时任务入口回归

2026-12-01 17:28（America/Los_Angeles），Ultrawork v0.3.15 开发版截图显示定时任务挤在功能图标行下方，左对齐留白和选中样式缺失。Radix `TooltipTrigger` 合并 `NavLink` 的函数式 `className` 时将它转为字符串，浏览器没有收到组件预期的样式类。

- 对应 AC-SCHED-001。展开后上排为带标题的新任务与定时任务，下排为四个快捷入口和搜索。定时任务选中态按 `aria-current` 应用样式。折叠入口保留图标、可访问名称和待处理标记。
- 原组件测试复现标签和样式缺失。修复后桌面类型检查和 119 文件 1034 项测试通过。隔离 Chrome 在 1280×800 和 900×600 验证两排布局无横向溢出、定时任务选中背景可见、四个快捷入口进入对应设置分区，以及折叠后入口和底部按钮可达。

## 开发版定时服务不可用回归

2026-12-01 17:28（America/Los_Angeles），Ultrawork v0.3.15 开发版截图显示「定时服务当前不可用」。在独立临时应用数据与工作区，用同版宿主和原生 WebView 复现。ACP 就绪后，HTTP 已返回包含 `Content-Length` 的完整 JSON，连接仍保持打开。原 Rust 转接一直读到连接结束，状态、任务列表和历史在约 10 秒后均报错。OpenCode 已就绪但 ACP 仍在启动时，旧页面也立即报不可用。

- 对应 AC-SCHED-015。Rust 按 `Content-Length` 读取完整响应，在连接保持打开时完成请求，保留原响应大小上限及发送凭证前的监听进程校验。ACP 启动期间显示正在连接，启动结束后按当前服务状态刷新。
- 持有连接的 Rust 回环回归在旧实现失败，修复后 196 项 Rust 回归通过，其中包含 6 项调度 IPC 回归。桌面端类型检查和 119 文件 1035 项回归通过。修复后的 macOS 原生 WebView 验证 ACP 启动时处于连接中，之后状态、列表、历史和预览请求均在 90 毫秒内返回。通过原生 IPC 保存禁用草稿并从列表读回，核对版本、工作区、Agent 和未启用状态。

## 侧栏入口与历史搜索布局复验

2026-12-01 17:54（America/Los_Angeles）的开发版截图显示等高但宽度不同的任务按钮、四个快捷图标和会话搜索仍聚在一起。对应 AC-SCHED-001，展开侧栏现在采用纵向等宽入口，将四项设置快捷入口收进「扩展」菜单，并把搜索放到历史会话标题旁。

- 新断言在旧布局缺少命名扩展菜单及历史会话区域时失败。更新后，隔离 Chrome 的 19 项断言通过。在 1280×800 和 900×600 检查同宽、对齐与横向溢出，并验证定时任务选中态、菜单键盘开关与焦点恢复、四个设置分区跳转、历史搜索输入聚焦及实际过滤、折叠时快捷入口可达。
- 使用合成会话查看简体中文浅色和深色截图。桌面类型检查、119 文件 1035 项回归及规格追踪检查通过。

## 手工验收前交叉审查

2026-12-01（America/Los_Angeles），受测候选为 `codex/scheduled-tasks` 的 `ff18524ce5d14425002460153ae63b04f1f6ba69` 加当前工作区的已追踪及未追踪改动。合入基线为相同 SHA，OpenCode 子模块为 `8e9e79d2769f0f944fa9da9add032e46348eb850` 加当前补丁。审查覆盖执行、Team 和桌面交互、平台及打包、升级。使用临时数据和本地确定性模型复测，保持产品实现只读。

### 当前候选的自动化结果

| 层级 | 结果 |
| --- | --- |
| 静态及单元测试 | 9 项类型检查任务和 13 项 workspace 测试图任务无缓存通过。桌面 Vitest 119 文件 1035 项、ACP 236 项、Rust 196 项通过。文档和规格追踪通过。四个 macOS arm64 sidecar freshness 与干净子模块上四份 OpenCode 补丁均通过。 |
| 真 sidecar 与 HTTP | Ultrawork 与 MyWork 在独立品牌目录同时启动，互相访问受限。分别使用两品牌 `.app` 包内二进制，以相应品牌为调度主实例，均通过无 WebView 到点执行、受管 OpenCode 单 Agent、外部 ACP 单 Agent、ACP 和 OpenCode 两种领队的 Team、定向停止、OpenCode 重启后的旧回合中断、已完成运行的 ACP 重启防重、自定义后端凭证与路由。知识库、委派 MCP 与工作树的双品牌普通路径对照通过。 |
| OpenCode 权限、恢复及副作用 | 共享聊天探针对照实际读取技能、调用 MCP 与 shell、写权限、答复追问、纯工具结果和同会话人工续聊。停止探针观察目标回合持久化取消和并行普通回合完成。断流恢复、丢回执前后各一次或零次实际提交、工作进程强退后不重放通过。旧 T1 专用只读边界仍为历史实验，本轮的工作区权限按已确认的普通聊天方案验证。 |
| Chrome、Vite、Playwright | 临时测试桥实现原生 IPC 契约并转发实际调度 HTTP，系统 Chrome 连接真实编译版 OpenCode 与 ACP。点击验证预览、保存草稿试跑、回到原会话、启用暂停、编辑、试跑、精确停止、删除保留历史、选择 OpenCode 领队和外部成员并验证委派完成。浏览器同时复现下表两项 P2。此层针对界面与真实服务组合。 |
| macOS 打包和搬迁 | 原工作区的构建锁由正在运行的开发会话持有，改用隔离源码快照。重编两品牌 macOS arm64 `.app` 的正式前端和全部 sidecar，本地 ad-hoc 签名通过严格校验。MyWork 从含中文和空格的目录，以独立 HOME 和 XDG 目录冷启动。四个 sidecar 来自搬迁后的包，实际 WebView 初始化受管配置，调度 SQLite 和能力状态就绪，退出后回收监听。Ultrawork 同标识开发会话保持运行，其包内 sidecar 通过独立端到端复测。 |

```sh
bun run --bun turbo run typecheck --force
bun run --bun turbo run test --continue --force
cargo test --no-default-features --manifest-path packages/client/desktop/src-tauri/Cargo.toml --lib -- --test-threads=1
bun run --bun scripts/verify-brand-sidecars.ts --schedules
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --shared-chat
bun run --bun scripts/verify-scheduled-opencode.ts --opencode packages/client/desktop/src-tauri/binaries/opencode-server-aarch64-apple-darwin --turn-stop
```

### 已复现的缺陷

| 严重度与场景 | 实际观察 |
| --- | --- |
| P1，运行中重启占满队列，AC-SCHED-007／011／023 | 真实 SQLite 关闭重开后，已提交 Team 无法核对，即使领队终态可取得，后续单 Agent 仍无法领取。真实外部 ACP stdio 在等待权限时强退，重开后该回合维持 `submitted/stop_unknown`，跨越执行预算后仍阻塞下一项 OpenCode 任务。需要可持久化的可核对终态或可控的恢复路径，保持原已提交回合禁止自动重发。 [Team 核对](../../packages/agent/acp-client/src/scheduling/chat-backends.ts#L290) · [ACP 核对](../../packages/agent/acp-client/src/acp-manager.ts#L220) · [容量限制](../../packages/agent/acp-client/src/scheduling/schedule-store.ts#L299) |
| P1，Team 后台权限不可恢复，AC-SCHED-022 | 使用真实子 Agent 先产生权限请求再订阅实际委派 SSE。收到委派快照但未收到已有权限。对照中，订阅后的新权限正常送达。历史从待处理进入 Team 领队时，刚挂载的面板同样没有该权限，且没有单独打开子会话的答复入口。代码还未转发 Team 子会话追问。 [委派快照](../../packages/agent/acp-client/src/orchestration-routes.ts#L127) · [历史打开入口](../../packages/client/desktop/src/pages/ScheduledTasks.tsx#L351) |
| P1，ACP 累计等待上限，AC-SCHED-022／023 | 使用真实 stdio 权限请求、权限 HTTP 和注入时钟。第一条等候 29 分钟，第二条在累计 30 分钟后 1 毫秒的答复仍返回 200 并继续。答复端按单条请求截止校验，累计限制在调度轮询。 [答复校验](../../packages/agent/acp-client/src/acp-connection.ts#L496) · [单条请求期限](../../packages/agent/acp-client/src/acp-connection.ts#L763) |
| P1，旧自定义地址导致升级卡启动，AC-SCHED-015／024 | 使用旧格式浏览器配置。`http://localhost:7777` 可迁移，原版允许保存的 `localhost:7777` 在原生宿主端就绪时仍把 renderer 置为 blocked。该启动页的退出命令在宿主状态 ready 时会拒绝，用户无法从正常设置修复。 [配置迁移](../../packages/client/desktop/src/lib/opencode-profile.ts#L55) · [宿主退出条件](../../packages/client/desktop/src-tauri/src/lib.rs#L267) |
| P2，最近运行显示旧结果，AC-SCHED-005／019 | Chrome 中同一任务第一次完成、第二次正运行。实际历史为 `completed, submitted`，卡片仍显示 `Latest run · Completed` 且允许再次点击。后端会拒绝重复运行。用实际历史路由和 31 条夹具记录，最近待处理记录也不在首屏。 [接口排序](../../packages/agent/acp-client/src/scheduling/schedule-store.ts#L455) · [页面取最新及分页](../../packages/client/desktop/src/pages/ScheduledTasks.tsx#L242) |
| P2，等价工作区路径无法打开结果，AC-SCHED-009／016 | Chrome 用带中文空格的符号链接创建外部单 Agent 任务。任务已完成，链接和实际目录解析为同一路径，从历史打开仍提示原会话在保存的工作区不可用。后端使用规范路径，页面及计划会话索引仍按保留的路径字面判定。 [实际工作区](../../packages/agent/acp-client/src/scheduling/chat-backends.ts#L38) · [页面比对](../../packages/client/desktop/src/pages/ScheduledTasks.tsx#L36) |

规格还有待交付项。当前工作区／全部工作区筛选、附件、部分创建快捷选项尚未接入。自定义 OpenCode 单 Agent 已实测，自定义 OpenCode 作为 Team 领队明确受限。真实 IM 投递、各办公 CLI、第三方知识源、网页搜索和各外部 Agent 产品仍需有授权的测试配置逐项验收。

运行路径依据品牌命名空间、用户数据目录、实际工作区及宿主端口解析。审查未发现新增运行时逻辑依赖开发者目录。macOS 验证覆盖 arm64 测试 `.app`。Windows x64、Linux DEB／RPM、Mac Intel、正式安装与签名、实际关窗和休眠恢复仍待验。现有 Windows CI 跳过全量 TS 单测，三平台 Rust CI 使用占位 sidecar，须在真实安装产物上另跑调度闭环。

## 管理页关闭、历史搜索及一句话填写

对应 AC-SCHED-001／017。管理页复用设置页顶栏关闭控件，记住进入来源。测试覆盖会话、设置、直达首页回落、过滤参数、反复打开和浏览器返回。历史搜索用 `⌘F`／`Ctrl+F` 或搜索图标打开。组件及隔离 Chrome 检查焦点、空白退出、保留筛选、清除与关闭，以及点击标题或会话行时的收起顺序。

解析用例覆盖简体、繁体与英文，每日、工作日、指定多个星期及一次性日期，另有模糊时间、时间串或无效日期的对照。隔离 Chrome 连接真实 ACP 和 OpenCode，输入「每天早上8点提醒我喝水」，核对 `08:00`、实际调度预览、表单可编辑、保存前零任务零主动运行，以及点击保存草稿后账本仅有禁用任务。浏览器夹具用临时 IPC 桥、用户目录和数据。

桌面类型检查、43 项解析测试和全量 121 文件 1088 项测试通过。最终隔离 Chrome 也通过标题点击收起、管理页交替返回和自然语言草稿的联合回归。首次与浏览器并行的全量测试中，独立的聊天命令菜单 Escape 用例失败一次，定向复跑与浏览器结束后的全量复跑均通过。

## 聊天输入转定时任务草稿

补充 AC-SCHED-001／017。首页和会话页在普通发送前识别明确请求，草稿表单沿用当前工作区、Agent 或 Team、可选模型和当前时区。动作建议通过「设为定时任务」显式打开；问句、引用、二义性时间和有附件的聊天继续走原发送入口。

- 43 项聊天意图用例通过。96 项定向测试覆盖首页与会话分流、Team 字段、启动中等待、取消、已有输入变更及保存回执到达时的精确清理。桌面类型检查和全量 124 文件 1145 项测试通过。
- 隔离 Chrome 与 Vite 连接真实调度 ACP 和 OpenCode。首页输入「每天早上8点提醒我喝水」按 Enter，核对已有工作区与 `08:00`，原 OpenCode 会话数和模型请求数未增加，点击保存后仅写入一条禁用任务及零运行。已有会话输入「每周五 17:30 整理周报」通过按钮打开草稿，核对原工作区后取消，回到原会话且输入完整保留。

## 四项发布阻断修复

候选为 `codex/scheduled-tasks` 工作区，基线 `ff18524ce5d14425002460153ae63b04f1f6ba69`。使用 macOS arm64、独立测试目录、假模型及真实本机 sidecar。以下为四条失败复现的回归记录。

| 场景 | 修复后的观测结果 |
| --- | --- |
| AC-SCHED-011／023，调度重启 | 原回合在持久化提交后从未被重发。真实 ACP 子进程确认取消后，重开账本可核对原回合和 Team 成员终态。另对测试宿主发出 SIGKILL，原执行无法核实终态时，重开账本显示待核对，下一项保持排队。用私有接口明确确认后历史落为中断，原会话保留，下一项提交一次。受控用例拒绝缺少控制凭证、缺少显式确认、仍存在已知活动和重复确认的请求。 |
| AC-SCHED-022，Team 待答恢复 | 真实 ACP 子进程在打开委派流前发出权限请求，首次快照恢复它。真实 OpenCode sidecar 的子会话追问也在首次快照恢复。错配与重复答复被拒绝，原子回合继续执行，其他会话的待答保持独立。React 回归覆盖领队会话中的权限和追问控件。 |
| AC-SCHED-022／023，外部 ACP 累计权限 | 真实 ACP stdio 执行第一条权限等待 29 分钟、执行 2 分钟、第二条权限再等待 1 分钟的模拟时序。此前迟到答复返回 200，修复后在累计期限拒绝并由调度器停止原回合，账本落为 `timed_out/interaction_timeout`。重叠区间、模拟时钟回拨和普通会话有独立对照。 |
| AC-SCHED-015，OpenCode 升级修复入口 | Chrome + Vite 经临时 Tauri IPC 桥启动，旧地址 `localhost:7777` 进入可编辑的连接设置。未保存时不发起会话请求，模拟写入失败后保留原配置。明确选择内置服务并收到写入成功回执后进入工作台。针对不可读配置、无效配置返回和嵌入旧凭证另有前端回归。 |

- 最终无缓存类型检查 9／9、工作区测试 13／13、Rust 测试 196／196 通过。桌面 Vite 生产构建及文档检查通过。
- 用当前源码编译 macOS ACP sidecar，运行 `scripts/verify-brand-sidecars.ts --schedules --binaries-dir <隔离目录>`。两品牌端口、凭证和文件隔离通过。真实 OpenCode、外部 ACP 和两种 Team 领队均完成定时回合。定向停止保留原 OpenCode 消息，OpenCode 强制重启及 ACP 重启均没有重发。自定义连接仍走用户选定的服务。

Team 恢复适用于 sidecar 已收到且仍待答的请求，原有成员执行期限继续适用。缺少可核实终态的旧后台执行需要用户确认原回合及全部成员已经停止。Windows 和 Linux 安装包未在本轮启动验证。

## 通用设置快捷链接

对应用户确认的 AC-SCHED-001。受测为 `codex/scheduled-tasks` 工作区，基线 `ff18524ce5d14425002460153ae63b04f1f6ba69`。

- 实际设置页回归从隐私切到通用、用链接打开独立管理页，再关闭回通用和原会话。旧版缺少新链接，初版替换后仍复现了关闭时回到最初分区的问题。设置保存当前选中的分区后，入口和关闭测试共 12 项通过。
- 隔离 Chrome + Vite 在 900 × 600 窗口中核对单行无边框链接、键盘 Enter 打开同一路由、关闭回通用，以及简体、繁体和英文的实际显示。主侧栏入口及设置快捷导航在同一轮通过。未运行原生安装包。
- 最终桌面类型检查通过。`bun run --bun vitest run --maxWorkers=4` 共 124 个文件、1,150 项测试通过。文档检查和规格追踪通过。

## 管理页布局和运行记录

对应用户确认的 AC-SCHED-001、005、017、019、022。受测为 `codex/scheduled-tasks` 工作区，基线 `ff18524ce5d14425002460153ae63b04f1f6ba69`。

- 更新前在真实页面复现了历史筛选只改变查询参数、编辑表单插入到视口之外。更新后在隔离 Chrome + Vite 中从 8 条任务的末条打开历史，筛选标题聚焦且可见，清除后待答运行排在第一条。核对任务计划的具体星期、单次日期、设备时区、字号、三语及 900 × 600 的深浅主题。编辑先聚焦任务名称，900 × 600 和 1200 × 800 的保存栏保持可用，滚动及取消后恢复原卡片的位置与焦点。
- 实际 SQLite 和私有调度路由验证同时间戳时按账本写入顺序显示最新记录。超过 300 条全局记录、更新的跳过记录、停止和恢复等场景中，待答仍可访问，最近记录与是否允许再次运行分别准确。56 项调度定向测试通过。
- 30 项桌面定向测试通过，覆盖历史入口、待答、菜单操作确认、草稿试跑、原会话答复及编辑回退。全仓 9 项类型检查、13 个测试任务和文档检查通过。
- 用当前源码编译 macOS arm64 ACP sidecar，在隔离目录运行 `scripts/verify-brand-sidecars.ts --schedules --binaries-dir <隔离目录>`。Ultrawork／MyWork 隔离、普通与定时单 Agent、Team、定向停止及重启原回合防重均通过。本轮未运行 Windows 或 Linux 原生安装包。

## 当前工作区整体验收复核

2026-12-01（America/Los_Angeles）。候选为 `codex/scheduled-tasks` 的 `ff18524ce5d14425002460153ae63b04f1f6ba69` 加工作区改动，基线为相同 SHA。定时任务新增文件仍在工作区，需要随候选一并进入正式构建。OpenCode 子模块为 `8e9e79d2769f0f944fa9da9add032e46348eb850` 加当前补丁。复核产品源码保持只读，实测使用临时数据、回环服务和确定性模型。

| 检查 | 实测 |
| --- | --- |
| 全仓与原生宿主 | 9 个类型检查任务、13 个全仓测试任务、桌面 1,155 项、ACP 242 项、Rust 196 项通过。文档及规格追踪通过。桌面定时相关 118 项定向检查通过。另有打包及路径定向 65 项通过，4 项跳过。 |
| 真实调度和对话 | 本机编译版 ACP 与真实 OpenCode、Gateway、Knowledge 同时运行。两品牌隔离、到点领取、受管／自定义 OpenCode 单 Agent、外部 ACP 单 Agent、ACP／受管 OpenCode 领队的正常 Team 回合、受管 OpenCode 定向停止、重启防重通过。首次到期探针的账本记录比计划晚约 16 分 45 秒，按现行错过规则跳过，复跑正常到期。 |
| 真实 OpenCode 权限与故障 | `--shared-chat` 与 `--turn-stop` 通过。实测技能、本机 MCP、shell、审批和追问，目标停止与并行普通回合隔离。额外探针验证 SSE 断流后的原会话恢复、回执丢失时 0／1 次实际送达、硬重启后不重放。探针中历史只读实验仍使用 T1 的失败判据，共享聊天方案按各现有授权执行。 |
| Chrome + Vite + Playwright | 临时 IPC 桥转发实际私有调度 HTTP。设置快捷链接与关闭返回、时间预览、未启用草稿试跑、精确结果会话、菜单启停、编辑、最新活动状态、停止、删除保留历史及真实 OpenCode 领队 Team 结果通过。等价路径的失败见下表。 |
| macOS arm64 搬迁 | 在独立源码和构建目录重建最新 Ultrawork 与 MyWork 测试 `.app`，本地 ad-hoc 签名通过。分别从含中文和空格的目录和隔离用户根冷启动，四个子进程来自搬迁后的包，WebView 初始化受管配置、调度状态 ready，账本写入对应品牌目录，退出后回收进程及监听。直接用搬迁后的 MyWork 包内二进制也通过了真实试跑、Team、停止、重启和自定义服务。该包探针的分钟边界样本比计划晚约 9 分 48 秒，按超出补跑窗口规则跳过，包内执行以手动提交复测。 |
| 跨平台构建 | 当前 ACP 交叉编译产物覆盖 Windows x64、Linux x64／arm64、macOS x64／arm64，Gateway Windows／Linux x64 交叉编译通过。四份 OpenCode 补丁从干净子模块应用及重复检查通过。已有 Windows／Linux OpenCode 缓存未通过当前 freshness 检查。本轮没有 Windows／Linux 原生安装运行、macOS Intel 运行、正式签名公证，以及当前包的系统托盘、休眠和升级真机验收。 |

### 已复现缺陷

| 优先级与场景 | 证据及影响 |
| --- | --- |
| P1，AC-SCHED-005／023，部分 Team 停止不作用于成员 | 真实编译版 OpenCode 领队经实际委派 MCP 生成 ACP stdio 子会话。调用界面使用的停止 API 并获受理后，账本为 `submitted/stop_unknown`，子会话仍可接受原权限答复并完成。当前精确停止只覆盖已绑定的 ACP 领队和 ACP 成员分支。需按原回合范围取消成员，或按能力明确限制停止。 [停止实现](../../packages/agent/acp-client/src/scheduling/chat-backends.ts#L390) |
| P1，AC-SCHED-022／023，Team 成员的权限早于显示期限失效 | 真实 ACP stdio 及 HTTP 答复用缩短的测试等待期限复现。领队与成员都已进入历史的待答状态，成员到达实际期限后 404，领队仍可答。成员使用普通 ACP 默认 5 分钟，还受委派独立期限约束，界面用调度的最长等待推算成员答复期限。 [普通权限定时器](../../packages/agent/acp-client/src/acp-connection.ts#L814) · [界面期限](../../packages/client/desktop/src/pages/ScheduledTasks.tsx#L549) |
| P1，AC-SCHED-011／015，自定义 OpenCode 失联卡住调度队列 | 实际调度服务和 SQLite 配本机 REST 夹具。原后端接受一次提交后失联，切到内置服务并重启，原运行保持 `submitted/stop_unavailable`，停止和确认中断均返回 409，下一项保持排队。需要可核对的旧运行恢复，保持原任务禁止自动重发。 [回合核对](../../packages/agent/acp-client/src/scheduling/opencode-profile.ts#L158) · [恢复分支](../../packages/agent/acp-client/src/scheduling/schedule-service.ts#L227) |
| P2，AC-SCHED-009／016，等价路径无法打开结果 | Chromium 联调在有中文和空格的符号链接目录试跑真实 ACP。仅一次保存和运行，真实路径相同且账本已完成，点击原会话仍报工作目录不可用。同一问题也导致按实际目录查询的调度索引漏掉该会话。 [结果核对](../../packages/client/desktop/src/pages/ScheduledTasks.tsx#L296) · [索引](../../packages/agent/acp-client/src/scheduling/schedule-store.ts#L534) |
| P2，AC-SCHED-014／022，待处理通知漏发 | 实际通知组件的隔离回归分别模拟正在查看 A 的筛选历史时 B 发出待答、以及待答已在独立 `pendingRuns` 中但旧记录被历史上限挡住。两次应发送的通知均为零。 [通知轮询](../../packages/client/desktop/src/lib/notifications/scheduled-notifications.tsx#L69) |
| P2，AC-SCHED-001／009，项目模型按主界面工作区列出 | 实际编辑器和模型选择器配不同工作区的提供商夹具。在 A 创建、选择 B 作为任务工作区，仍可以保存仅在 A 可用的模型。执行预检在 B 拒绝该模型。 [模型选择](../../packages/client/desktop/src/components/chat/model-selector.tsx#L57) · [执行预检](../../packages/agent/acp-client/src/scheduling/prepare-opencode-turn.ts#L89) |
| P2，任务列表超过 IPC 载荷上限 | 通过实际调度 API 保存 88 条允许长度的中文指令后，任务列表响应 8,479,172 字节，超出 Rust 主进程 8 MiB 上限。任务仍写入，桌面无法加载列表。 [读取上限](../../packages/client/desktop/src-tauri/src/scheduling_control.rs#L234) |
| P2，调度准备期间修改可留下空会话 | 实际准备和调度入口配受控 REST。引擎已经创建会话、账本尚未绑定时修改任务，账本阻止提交，但空会话没有回收，也没有定时来源索引。 [提交前失效](../../packages/agent/acp-client/src/scheduling/start-due-run.ts#L56) · [OpenCode 准备](../../packages/agent/acp-client/src/scheduling/prepare-opencode-turn.ts#L180) |

### 发布验收范围

定时任务附件、当前／全部工作区筛选和部分创建快捷选项尚未交付。自定义 OpenCode 单 Agent 的正常流程已验，自定义 OpenCode 作为 Team 领队受产品能力门控。已验证受管测试环境的本地技能、MCP、shell、知识 MCP 等代表能力。各办公 CLI、第三方知识源、浏览器登录、外部 Agent 产品及真实 IM 投递仍需相应测试配置。Windows native IPC 的 PowerShell／netstat 探测频率及企业策略差异待实机测量。Linux 关窗驻留需可用系统托盘。

本轮复跑入口。

```sh
bun run --bun turbo run typecheck --force
bun run --bun turbo run test --continue --force
cargo test --no-default-features --manifest-path packages/client/desktop/src-tauri/Cargo.toml --lib -- --test-threads=1
bun run --bun scripts/verify-brand-sidecars.ts --schedules --binaries-dir "/path/to/test-sidecars"
bun run --bun scripts/verify-scheduled-opencode.ts --opencode "/path/to/opencode-server" --shared-chat
bun run --bun scripts/verify-scheduled-opencode.ts --opencode "/path/to/opencode-server" --turn-stop
```

## 整体验收发现项修复复测

以下复测对应上轮发现的三个发布阻断项及三项常见界面问题。

| 场景 | 修复后的证据 |
| --- | --- |
| AC-SCHED-005／023，Team 停止 | macOS 编译版用真实委派工具分别拉起 ACP 和受管 OpenCode 成员。原领队进入停止终态，ACP 成员取消且旧答复返回 404，OpenCode 成员的原始消息有实际中止记录、待答权限清除。定向回归验证 ACP 领队、普通并行回合继续、停止后拒绝迟到委派，以及在同一会话人工续聊时仍可委派。 |
| AC-SCHED-022／023，Team 答复期限 | 定向用例缩短成员权限期限，观察成员到期后原答复变为无效，同一 Team 中仍有效的领队权限可以继续。历史页测试按可核对的请求有效期限及 Team 剩余等待预算显示最早期限，旧账本缺少期限证据时只显示待答状态。 |
| AC-SCHED-011／023，自定义 OpenCode 恢复 | SQLite 账本和私有路由回归先复现切换后端后无法恢复，再验证重启后只可确认原运行。检查到忙碌或重试，即使接着读取历史失败，也会拒绝确认。恢复原配置并得到确切终态时自动结算。双服务实测关闭原 OpenCode 进程、切换配置并重启 ACP，确认原运行前下一项始终排队。明确确认后，下一项只提交一次，在原服务重启后的原会话中也只找到一次原任务提交。 |
| AC-SCHED-009／016，等价目录 | 真实调度 API 和 Chromium 从带中文及空格的符号链接试跑外部 ACP，确认历史链接进入原会话，两条路径的侧栏数据都标记同一个定时会话。SQLite 回归验证其他目录、远程自定义路径及未授权请求无法借这项校验取得匹配。测试在 Windows 切换为目录联接。 |
| AC-SCHED-014／022，通知 | 通知组件回归覆盖另一任务的筛选历史、同一任务的另一场会话、只出现在独立列表中的旧待答，以及当前可见的确切记录。仅命中当前可处理的记录时去重，重载后已提示的待答不会重复通知。 |
| AC-SCHED-001／009，模型工作区 | 实际任务表单和模型选择器的夹具给 A、B 提供不同的模型。选择 B 后只展示 B 的模型，换回 A 直接保存时丢弃原固定模型。API 请求同时验证保留当前后端和鉴权、传递 Unicode 与 Windows 路径、普通选择器仍使用自己的原目录。 |

编译版 ACP 与真实 OpenCode、Gateway、Knowledge 在隔离用户目录下通过真实到期、两品牌后台试跑、受管与自定义单 Agent 路由、外部 ACP、两种领队的 Team、受管 OpenCode 同消息停止和重启防重。同一组合再经 Chrome、Vite 和 Playwright 验证设置入口、保存草稿、试跑、历史、暂停、停止、删除保留结果及真实 Team 会话。测试使用本机模拟模型，无需客户配置或外部账号。

最终全仓类型检查 9 项、测试任务 13 项通过，其中桌面 1,163 项、ACP 245 项、Rust 宿主 196 项。当前 ACP 编译覆盖 macOS arm64／x64、Windows x64、Linux x64／arm64。Windows 与 Linux 安装和原生运行仍待验证。生产调度和界面路径查验未发现本机账号或临时测试目录引用。

两品牌以最终源码重建本地签名 macOS arm64 调试 `.app`，签名通过严格校验。两个包从含中文和空格的新路径、隔离用户目录分别冷启动。四个进程从各自包启动，WebView 初始化配置及 v11 账本，调度服务 ready，普通 Basic 鉴权无法读取任务列表。退出后收回各自进程和端口。另用最终 MyWork 包内二进制通过双品牌服务隔离、单 Agent、Team、定向停止、引擎重启防重和自定义后端断连恢复。

上一轮记录的超大任务列表超过 IPC 响应上限、提交前编辑后留下空会话，保留在整体验收清单。本轮验证覆盖本地调试包，正式签名、公证及各平台客户安装仍按发布验收执行。

## macOS 实际窗口补验

2026-12-02，macOS 15.8.3 arm64。受测版本为前述 `ff18524ce5d14425002460153ae63b04f1f6ba69` 加已打包的工作区修复。Codex 通过 macOS 辅助功能操作签名调试 `Ultrawork.app` 中的 WKWebView，实际页面地址为 `tauri://localhost`。Tauri IPC、调度账本、OpenCode 和随包 sidecar 均使用真实产品路径。只替换模型为本机确定性服务，配置和工作区放在隔离用户目录中。

| 场景 ID | 步骤和实际结果 |
| --- | --- |
| AC-SCHED-001／002／019，中文创建、关窗到期、原会话 | 聊天输入「请创建一个定时任务：今天 02:31，只回复 UW_NATIVE_BG_01，不要调用工具或发送消息。」打开时区为 `America/Los_Angeles` 的一次性草稿。用界面保存并启用后点击原生红色关窗按钮。到期前账本零运行。02:31:00 到期后原宿主 PID 保持不变，只有一条完成记录。重新显示窗口，从运行历史打开原会话，界面和原会话 API 都显示 `UW_NATIVE_BG_01_OK`，原用户消息只有一条。 |
| AC-SCHED-017／022，试跑和原会话追问 | 在原生窗口新建第二个定时草稿并选「立即试跑」。历史出现「等待你处理」、答复期限和「打开会话答复」。从原会话点击「验收 A」并提交，真实 `question` 工具结束，界面显示 `UW_NATIVE_QUESTION_01_OK`。同一个运行变为完成，原会话只有一条用户消息，任务仍未启用且没有下一次计划。 |
| 原生宿主退出 | 从测试窗口发出 `Cmd+Q`，确认隔离宿主拉起的四个 sidecar 停止，调度监听和运行时端口登记回收。 |

### 用户环境的剩余验收

- 选一个已配置的技能、MCP、CLI 或知识库，在同一工作目录、Agent 和模型下先普通聊天，再保存草稿并立即试跑。可用「请用我已配置的【能力名称】读取【测试项】，只回复验收标记和来源。不要修改文件、上传内容或发送外部消息。」核对两次确有工具调用且返回同一标记。
- 需要验收托盘、通知或系统休眠时，从一次性草稿选本机时间约 3 分钟后，指令用「只回复 UW-SCHED-NATIVE-01」。保存并启用后点击应用原生红色关闭按钮，等到期后从菜单栏打开，运行历史应只有一条完成记录。若另测休眠恢复，使用独立的一次性任务，分别验证到期后 2 分钟内的恢复和超窗跳过。
- Windows、Linux 原生包、真实客户账号及正式发行签名仍需要对应环境。IM 出站验收使用已授权的测试账号和明确的测试收件目标。

## macOS 已有技能对照与 MyWork 补验

2026-12-02，macOS 15.8.3 arm64。使用前述候选的两品牌签名调试 `.app`、隔离用户目录和本机确定性模型。常用配置、真实账号与用户文档保留在原环境。通过辅助功能操作实际 WKWebView，通过只读 SQLite 与 OpenCode API 复核。

| 场景 ID | 结果与实际证据 |
| --- | --- |
| AC-SCHED-010／017／024，Ultrawork 内置 `docx` 技能 | 通过。已安装 Ultrawork 0.3.11 的 `SKILL.md`、`docx_read.py` 和 `docxcommon.py` 与候选测试包内安装结果的摘要一致。候选 0.3.15 在同一工作区、`opencode:default`、同一模型和相同指令下，从普通聊天与定时草稿各执行一次。两场原会话均有真实 `skill` 调用和 `docx_read.py --text` 读取结果，各返回 `DOCX-FIXTURE-DBBA046638`，各只有一条用户消息。Word 文件摘要不变，试跑只产生一条完成记录，任务仍为草稿。 |
| AC-SCHED-001／002／019，MyWork 原生窗口和后台运行 | 通过。在 MyWork 0.3.15 原生聊天创建一次性任务、保存启用，并用红色按钮关窗。到期前账本零运行。02:48:00 PST 到期后，原宿主 PID 40592 保持不变，账本只有一条完成记录。重新显示窗口后，原生历史显示同一条运行。从历史打开实际原会话，界面及 OpenCode API 均看到 `MW_NATIVE_NOTIFY_01_OK`，原用户消息和模型提交均只有一次。 |
| AC-SCHED-014，MyWork 系统通知 | 通过。02:48:12，系统 `usernoted` 接收来自 PID 40592、标识 `com.ultrawork.mywork` 的通知并决定展示。Notification Center 日志确认以横幅显示记录 `C5EB-3D7E`，用户也确认看到完成通知。系统日志中的正文按系统规则隐去。 |
| AC-SCHED-002，MyWork 菜单栏唤回 | 通过，用户协作操作。自动化工具访问系统菜单超时后，用户通过菜单栏 MyWork 图标选择「打开 MyWork」，并确认成功唤回。随后通过辅助功能确认原窗口和实际运行历史，打开与账本同一 ID 的会话。`Cmd+Q` 后，隔离宿主、sidecar 与调度监听均回收。 |

隔离配置初次复跑时，Python 在新的用户目录下看不到原环境已安装的 `lxml`。将现有 Python 库复制到临时目录，并仅给测试命令提供该依赖后，两条路径通过。此项同时验证应用实际调用的技能文件和只读解析流程，模型仍使用本机确定性服务。

## 发布候选收尾复核

2026-12-02。已刷新 `origin/main`，固定合入基线 `ff18524ce5d14425002460153ae63b04f1f6ba69`。本地工作区基于同一提交，无需 rebase。用户同意先提交、推送候选、开草稿 PR 并构建验收工件。该步骤仅用于获得三平台候选证据。

| 验收项 | 本轮结果 |
| --- | --- |
| 本地质量门禁 | 当前候选源码的全仓 9 项类型检查、13 项测试任务及 macOS Tauri 196 项测试通过。文档自检 33 项和规格追踪通过。补丁与打包定向合计 27 项通过，3 项 Debian 实包检查在 macOS 跳过。四份父仓库补丁可从固定 OpenCode 子模块指针逐字节重现 47 个改动路径。 |
| 合入 CI | 候选需要目标为 `main` 的 PR 三平台 CI。新增 Windows 的定时服务及桌面定向套件，以补足 Windows 全仓测试跳过时的覆盖。当前 `main` 的既有绿灯仅对应既有提交。 |
| 正式发行 | 两品牌 Windows/Linux 安装及原生关窗到期和历史恢复仍待验。手动 Release workflow 可构建验收工件，安装和运行需要另行取证。正式 macOS 签名包的系统通知与升级需要实际包。对应能力的真实账号与权限验证按拟发布范围核对。 |
| 已知缺陷与范围 | IPC 上限和空会话均可复现。88 条每条 32,000 个中文字符的有效草稿使列表达到 8,479,084 字节，高于 8 MiB 原生限制。会话创建期间编辑会正确阻止提交，但可留下空会话。当前候选只接收纯文本任务，附件与验收计划仍有范围差异。 |

打包版调度进程恢复实测。两品牌 arm64 包的 ACP 调度进程在隔离环境中跨计划时刻离线约 141 秒。恢复时，逾期约 64 秒的一次性任务各执行一次，逾期约 124 秒的一次性任务只记错过，无会话及提交。重复任务只补窗口内的最近一次，逾期约 32 分钟的触发只记错过。再次重启没有新增提交。该实验与实际设备睡眠分别核验。

草稿 PR [#38](https://github.com/zhgqwx-del/ultrawork/pull/38) 首个候选 `f2e265a360988b8e7235b35263d599a434785fe9` 的远端门禁发现 Windows 检出 CRLF 破坏补丁解析、讨论文件计数漂移、旧 Windows Python 对照测试的 5 秒外层时限，以及 PDF 门禁的依赖变化。修正后，打开 `core.autocrlf` 的模拟干净检出已验证父仓库补丁为 LF，四份补丁可应用到 CRLF 子模块并通过反向检查。文档与本机打包定向 42 项通过，显式 opt-in 的 vendor Global 试验跳过。当前 CI 恢复使用上一次通过的 `pypdf` 7.1.1，同一只读加密信息探针在其上返回 `AES-256`，在 7.2.0 返回 `VNone RNone`。PDF 运行时的 7.2 兼容性另需处理。候选 CI 与工件构建以远端跟进提交为准。

实际睡眠的第一组取证没有发生系统睡眠或唤醒。MyWork 在清醒时分别正常执行两次计划。此组只保留为清醒对照，未计入真实休眠验收。

**AC-SCHED-003／008，macOS 实际休眠恢复通过。** 2026-12-02 America/Los_Angeles，macOS 15.8.3 arm64。使用与候选执行源码一致的隔离 MyWork 原生调试包和回环模型，用户操作系统睡眠及唤醒。电源日志显示 03:24:00 进入睡眠，03:24:57 从短时 DarkWake 回到睡眠，03:28:37 用户唤醒。03:25 的一次性任务只记录 `skipped/missed`，未建会话、未调用模型。03:28 的一次性任务在到期后 37.729 秒提交，只有一条完成记录、一次模型调用和一条原用户消息。宿主和四个 sidecar PID 未变，退出后验证归属进程、监听和临时运行登记均已回收。

跟进候选 `f865fdca2a8114b13c670dd1297a49a85815c31e` 已通过远端文档、Ubuntu Node、Rust 与办公技能作业，以及 Windows Rust。Windows 定时套件暴露测试结束后删除临时目录偶发 `EBUSY`，夹具清理改为在关闭资源后异步有限重试，原断言保留。macOS 办公技能作业仍遇到 Homebrew 的 LibreOffice 下载摘要不符，保留校验并等待重跑。两品牌 Windows/Linux 安装包的实际安装、运行和原生关窗到期仍需单独验收。

### PR #38 缺陷复测

- 超大列表用 88 条各含 32,000 个中文字符的任务复现，原始响应为 8,478,820 字节，超过原生 IPC 的 8 MiB 限制。修复后每页最多 40 条摘要，编辑时经私有通道单取完整正文。测试覆盖三页顺序、游标对应任务被删除后翻页、任务新建、受控读取和末页无历史记录时的标题。Chrome、Vite 和真实 ACP 侧车端到端验证了双向翻页及末页保存，正文逐字保留，版本正确递增。Rust IPC 定向测试验证了分页游标和详情请求的编码及允许列表。
- 受管 OpenCode 单 Agent 的任务在提交前被编辑、停止或最后校验拒绝时，调度先保存已确认的结果，再请求清理新会话。OpenCode 原子校验创建快照、已落库的对话和正在准入的首轮，确认仍为空时才删除。回归覆盖人工首轮先发和清理期间进入、子会话、改名、清理失败以及提交回执不明。自定义 OpenCode 不发清理请求，Team 沿用现有清理路径；无法确认新会话为空时保留会话。
- Windows 定时套件的 `EBUSY` 发生在测试断言执行后的清理阶段。无需验证重启的三条测试改用内存数据库，工作区别名用例先移除 Windows 目录联接，再清理临时目录。磁盘重启断言继续执行。Windows 定向门禁也纳入超大列表和编辑回归。
- GitHub Actions 验收构建与发行使用相同的两个品牌构建矩阵。Windows／Linux 在 GitHub 托管环境另行安装并探测原生宿主启动。托盘唤回、系统通知和真实睡眠使用各平台图形会话另行取证。托管 Windows 预装 WebView2，缺少运行时的装机路径仍需单独验证。

候选 `14a9f1712d3a5a23946ae232730b18e68a53dec2` 的四份补丁从干净 OpenCode 检出应用。使用缓存的编译依赖构建原生 arm64 侧车，经 ad-hoc 签名后，用真实 HTTP 代理固定会话创建与编辑的顺序。无人工消息时返回前清除了空会话，有人工首轮时保留会话且只出现一条原人工消息。两种情况均未提交旧任务。共享技能、MCP 和 shell、问答恢复及精确停止也通过原生探针。

同一候选的 macOS Office 作业中，LibreOffice Fresh 26.8.3 的下载摘要与发布方公布值一致，但与 Homebrew 当时的摘要不同。CI 优先安装 Fresh，失败则使用 Homebrew 独立校验摘要的 LibreOffice Still，打印实际版本并执行原有全部 Office 测试。这次 CI 修正与验收记录更新未改变 `14a9f171` 的产品源码与安装包构建输入。

Windows 在 `14a9f171` 上通过 45 项定时用例。唯一失败为 AC-SCHED-025 通过断言后清理磁盘夹具时的 `EBUSY`。该用例继续使用真实数据库重启。夹具仅在 Windows 首次清理遇到 `EBUSY` 时显式触发一次 GC，兼容 Bun 1.3.12 关闭数据库后部分语句仍等待回收的问题，保留重试上限及最终失败。

CI 候选 `221028d5dec8646a36467930f7798f1f8609df5d` 的 16 个远端作业全部通过。Windows 定时服务 46 项、桌面 23 项。macOS Office 完成全部行为测试。macOS Rust 作业因 GitHub arm64 runner 容量在队列取消后，于同一提交单独重跑并通过。

工件候选 `14a9f171` 的 Ultrawork Ubuntu 22.04 x64 DEB 实际安装、启动和卸载通过，调度就绪，SIGTERM 回收四个侧车并删除运行登记。MyWork DEB 首次启动四个侧车，但安装探针发现登记的 ACP 路径不符。复用原包的第二次运行通过，旧包问题为间歇性。Linux 宿主在启动时只登记已进入正确品牌可执行文件的子进程，监听验证后对照原句柄和创建时间重新采样。确定性回归覆盖继承宿主镜像、不同出生时间、句柄不符和已退出的子进程。安装探针增加系统进程和登记值一致性检查，Linux 修复候选仍需用新包复测。

`14a9f171` 的两品牌 Windows 工件构建成功，实际 NSIS 安装均启动应用及侧车，但宿主未在探针期限内给出四个可核实的进程登记。原 MyWork 包的第二次验收读取到 ACP 已监听 4099，runner 在测试超时后回收仍活着的侧车。宿主的 Windows 进程身份查询改为原生系统接口，启动阶段和调度 IPC 不再同步调用 PowerShell/CIM 获取进程身份。路径、创建时间和存活状态来自同一内核句柄。旧登记提供的时间精度不足时保留进程，并要求用户先关闭该进程。安装探针保留最初的错误及 ACP 日志，失败后交由托管 runner 处置仍有锁的测试目录。新版 Windows 包仍需安装、启动和卸载复验。

`2b6fa51f` 在远端 Windows 原生 Rust 作业通过 190 项，包括 Unicode 子进程路径、创建时间核对和同句柄终止。Ubuntu 桌面全套出现既有命令菜单的单项 Escape 竞态，测试夹具增加一条可观察的键盘监听就绪检查，保留关闭菜单和保留输入正文断言。该夹具修正不改变产品或安装包输入。

`2b6fa51f` 的两品牌 macOS 安装包构建和两品牌 Ubuntu DEB 启动验收成功。Windows 常规及离线 NSIS 均实际启动两个品牌，各有四个侧车和就绪调度服务。MSI 静默安装返回成功，但验收脚本只探测 Program Files。Tauri WiX 安装器会复用 NSIS 卸载后保留的安装位置。脚本现核对允许的两个安装位置中恰好一个出现程序，再执行相同启动和卸载门禁。复验复用原 MSI、EXE 工件。

## MyWork MSI 与 GitHub 原生桌面复验

2026-12-02 PST。用验收提交 `118cd3ff` 和产品工件 `2b6fa51f` 复验 MyWork MSI。Windows Server 2022 runner 的 `msiexec` 安装约 3.6 秒，`C:\Program Files\MyWork\mywork.exe` 约 15 秒内启动四个侧车及调度服务，随后回收测试进程并卸载成功。此前两个 Windows runner 作业因超时未归档日志，仍无法定位旧超时具体阶段。 [通过作业](https://github.com/zhgqwx-del/ultrawork/actions/runs/47006259472/job/143912089872) · [阶段诊断](https://github.com/zhgqwx-del/ultrawork/actions/runs/47006259472/artifacts/15672371538)

同一份 MyWork 工件在 `windows-latest` 的 Windows Server 2025 镜像也通过。安装、启动、回收和卸载的整个作业步骤约 23 秒，MSI 安装和卸载日志确认退出码 0。 [对照作业](https://github.com/zhgqwx-del/ultrawork/actions/runs/47009357849/job/143922881097) · [阶段诊断](https://github.com/zhgqwx-del/ultrawork/actions/runs/47009357849/artifacts/15673813766)

候选 `2b6fa51f` 的两品牌 RPM 校验 SHA-256 后，在 Fedora 44 x64 容器中以 DNF 实际安装。应用以普通用户启动，四个侧车和调度服务均就绪。SIGTERM 退出回收侧车与登记，随后 DNF 卸载成功。 [双品牌 RPM 作业](https://github.com/zhgqwx-del/ultrawork/actions/runs/47006468269)

原生桌面复验用同一归档的 Windows EXE 和 Linux DEB，调用系统窗口关闭，读取实际定时回合，并对通知和托盘动作独立取证。GitHub 的虚拟会话未覆盖设备休眠及其他桌面外壳的兼容性。

- Linux 两品牌 DEB 在 GitHub Ubuntu 的 Xvfb、Openbox 及 Xfce 通知环境通过。关闭前记录原窗口 XID，确认窗口隐藏后才到计划时刻。实际 OpenCode 回合各提交一次且完成一次，`xfce4-notifyd` 确认收到完成通知。调用应用注册的原生托盘菜单后，同一 XID 重新显示并获得焦点。退出后四个侧车及运行登记均完成清理。 [双品牌桌面作业](https://github.com/zhgqwx-del/ultrawork/actions/runs/47037200775)
- Windows 两品牌 NSIS 在 Server 2022 同会话 Explorer 下实际启动。`WM_CLOSE` 隐藏原 HWND，应用在任务完成后仍隐藏。每品牌恰有一次实际 OpenCode 提交和完成记录，Windows Action Center 各收到对应应用标识的完成通知。当前探针未在任务栏或溢出菜单中识别到品牌托盘图标，原窗口唤回待复验。 [Ultrawork 作业](https://github.com/zhgqwx-del/ultrawork/actions/runs/47037195540/job/144016253764) · [MyWork 作业](https://github.com/zhgqwx-del/ultrawork/actions/runs/47037195540/job/144016254056)
- 同一验收提交 `8bc142ab` 三平台 16 个 CI 作业全部通过。Ubuntu Node 在首次依赖安装超时后以同一提交单独重跑通过。 [三平台 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47037177417)

2026-12-03 PST，使用同一组 `2b6fa51f` 产品工件继续核对。

- Windows Server 2025 的两品牌 NSIS 桌面场景全部通过。`WM_CLOSE` 隐藏原 HWND，计划各执行一次，Action Center 收到完成通知。从 Explorer 的隐藏图标区点击真实品牌图标后，同一个 HWND 恢复显示。随后清理测试进程树并卸载。验收脚本为 `431fc3bb`。 [双品牌 Windows 作业](https://github.com/zhgqwx-del/ultrawork/actions/runs/47083839223)
- Fedora 44 两品牌 RPM 的安装、桌面和卸载场景全部通过。Openbox 隐藏窗口后各执行一次。Xfce Notify Daemon 0.9.7 回执确认完成通知，从实际注册的原生托盘菜单唤回相同窗口。退出回收四个侧车和运行登记，随后 DNF 卸载成功。验收脚本为 `4f747a3f`。 [双品牌 Fedora 作业](https://github.com/zhgqwx-del/ultrawork/actions/runs/47084078394)
- Server 2022 再用新探针复验。两品牌仍通过关窗后单次执行和通知。探针取得 Explorer 任务栏窗口，但 UI Automation 没有返回任务栏按钮，无法确认托盘图标与唤回。该环境的唤回测试保持待验。 [Server 2022 对照](https://github.com/zhgqwx-del/ultrawork/actions/runs/47084813275)
- `4f747a3f` 的三平台 CI 16/16 通过。其与产品工件 `2b6fa51f` 的差异限于 CI、验收脚本、记录和测试夹具。 [三平台 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47084063972)

托管桌面证据覆盖 Windows Server Explorer 和 Linux X11。Windows/Linux 设备级休眠与唤醒、目标客户端桌面外壳和真实客户策略需对应环境。本轮实测 macOS 设备休眠沿用上文隔离调试包证据。

## v0.3.16 发行决定

2026-12-03 PST，用户确认暂时没有 Windows/Linux 真机或虚拟机。AC-SCHED-003／008 的 Windows/Linux 设备级睡眠和唤醒保留为延期验收项，本次按已取得的安装、后台调度、通知及托盘证据发行。补验使用支持真实睡眠的系统，分别核对窗口内到期任务只补跑一次、超窗任务只记错过。Windows Server 2022 的托盘证据仍按上文保留。

已刷新 `origin/main` 并确认基线为 `ff18524ce5d14425002460153ae63b04f1f6ba69`。发行前已验候选 `331c6e64` 三平台 CI 16/16 通过。`v0.3.16` 准备提交同步版本、发行说明及状态记录，应用行为沿用已验候选。正式 tag 的构建、签名和发布以该 tag 的作业为准。 [候选 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47088644568)

## 创建体验第一批验收

用户确认先补验收用例再实施 [AC-SCHED-026](spec.md#ac-sched-026) 至 [AC-SCHED-028](spec.md#ac-sched-028)。受测版本为本地 `main` 的 `v0.3.16` 标签提交 `560a55983f2e0c5edf882e196d396693df03c8b7` 加第一批未提交差异。环境为 macOS 15.8.3 arm64、Bun 1.3.12。浏览器使用隔离工作区、真实 Vite/React、OpenCode、调度路由与内存 SQLite。Tauri IPC 由测试桥接。时间解析样例采用固定时钟和 `Asia/Shanghai`，群名为测试数据。

| 场景 | 修改前的可观察失败 | 第一批复测证据 |
| --- | --- | --- |
| AC-SCHED-026 | 纯解析和聊天解析中有 3 条回归仍保留多余「点」。`use-chat-schedule.test.tsx` 的两个首页动作都把残余带进名称和指令，两个新用例均失败。 | 简繁体和全角数字样例得到正确切分。`9点点名签到` 的正文完整。两个现有首页动作均保留原句及工作区、Agent／Team、模型并打开预览。浏览器核对周一至周五 `09:00`、实际指令和下次运行。 |
| AC-SCHED-027 | 首轮 4 项预期失败，分别定位到输入时不更新字段、不请求预览、聊天原句未带入输入框、空白新增焦点仍在名称。后续分别复现了预览在点击时过期和多行原句被单行控件吞掉换行。 | 组件测试覆盖自动字段、手改名称、指令和计划冲突、手动填写、过期与乱序响应、中文输入法组字、多行原句及相对日期的交接。浏览器中新增页自动聚焦一句话输入，`900 × 600` 可操作，两个预览及取消均零写入，显式保存新增一条禁用草稿且零运行。路由测试覆盖草稿和试跑分流，启用入口覆盖当前有效预览和过期拦截。 |
| AC-SCHED-028 | 侧栏新增用例因常驻底色失败。Chrome 真实渲染中，浅色、深色、定时任务页及会话页的 4 项底色断言都失败。 | 路由和键盘用例通过。两种浏览器均核对了浅色、深色下的透明闲置底色、定时任务高亮、已有会话页和折叠态可达性。Tab 焦点与 Enter 返回首页由组件验收验证。 |

### 实际运行

- 在 `packages/client/desktop` 运行 `bun run --bun vitest run --maxWorkers=2 --testTimeout=15000`，125 个文件、1197 项全部通过。此前并行执行时出现 Vitest worker 启动超时和测试失败，低并发首次运行另有一项交接测试失败，相关管理页及交接用例单独通过。最终单独运行全量成功。既有 React `act` 警告仍可见。
- 从仓库根运行 `bun run --bun turbo run typecheck`，9 个包通过。`test-plan.md` 中的三个调度服务套件共 30 项通过。`python3 -B scripts/check_traceability.py`、`bun run --bun scripts/check-docs.ts`、`bun run --bun scripts/gen-zh-hant.ts --check` 与 `git diff --check` 通过。
- 在 `packages/client/desktop` 运行 `bun run --bun e2e/sidebar-extensions.e2e.ts`，设置 `E2E_ENGINE=webkit` 后运行同一脚本。WebKit 引擎安装在隔离的临时测试目录中。同一候选工作区在 Chrome 和 WebKit 各通过 35 项检查。

第一批独立交付时，源码与本机复测完成，已给 Windows 的定时任务步骤补齐解析、草稿交接与侧栏用例。第二批及三平台证据见后续联合验收。 [联合验收结果](#最终候选与原生对照)

## 创建体验第二批与联合验收

用户确认继续实施 [AC-SCHED-029](spec.md#ac-sched-029) 至 [AC-SCHED-031](spec.md#ac-sched-031)，两批共用一个候选做原生安装包和三平台 CI。候选分支 `codex/scheduled-task-creation` 从 `560a55983f2e0c5edf882e196d396693df03c8b7` 建立。本轮获取后核对 `origin/main` 也是该提交。首轮以 `v0.3.16` 和第一批已有改动为行为对照。

| 场景 | 先补验收观察到的差异 | 验收层级 |
| --- | --- | --- |
| AC-SCHED-029 | 旧首页对明确请求没有「创建并启用」，也缺少处理缺项和阻止直接发送的状态。真实渲染和内存账本的新增测试在等待专用按钮时失败。 | 验证专用按钮、普通发送、Enter、IME、缺项提示、附件、预览和取消。验证回执未知时禁止切到无固定 ID 的表单创建。 |
| AC-SCHED-030 | 旧写入路由拒绝 `creationId`，成功链接只能进列表。新增回执和精确任务链接测试分别失败。 | 固定时钟比较预览和账本，覆盖重复计划跨时刻、单次过期、全局暂停、已保存状态和准确链接。核对投递需已验证目标、创建无手动运行和外部发送。 |
| AC-SCHED-031 | 旧状态接口没有创建防重能力，Tauri 查询未转发创建核对参数。 | 用同一 UUID 并发、丢回执、重试和回读，核对编辑、停用及软删后的状态。应用重开只查询品牌内待核对 ID。账本保持版本 11。 |

### 联合候选本机复测

- `bun run --bun vitest run --maxWorkers=2 --testTimeout=15000`，127 个文件、1231 项通过。首次全量发现 13 项旧首页测试夹具缺少新增的 `ConfigProvider`，并有一组断言仍期待首页发送自动跳转。调整夹具与已确认的首页路由后，草稿和设置交接两组 18 项通过，随后全量复测通过。
- `bun run --bun turbo run typecheck`，9 个包通过。调度服务、账本、列表和时间定向回归共 33 项通过。Rust `scheduling_control::tests` 在允许本机隔离回环监听的环境下 8 项通过。繁体字典和文档检查通过。
- 真实 Vite/React、OpenCode 和隔离调度账本的浏览器验证分别运行 Chrome 与 WebKit。验证首页输入框按 Enter 时零写入，按专用按钮后登记一个启用计划且零运行；成功链接打开同一任务。浏览器环境的 Tauri IPC 由测试桥接。
- 核查最低 WebView 兼容时，模拟没有 `structuredClone` 与 `crypto.randomUUID` 的环境，旧实现失败。改用与 IPC 一致的 JSON 快照及 Web Crypto UUID 回退后，回执与首页定向共 21 项通过。此前的浏览器、打包和 CI 记录继续按各自受测提交区分。 [WebKit API 版本说明](https://webkit.org/blog/12445/new-webkit-features-in-safari-15-4/)

### WebView 兼容修复候选

候选源码 `fc8576b9f6948195a5e09f40d18a75edb8081d20`。桌面全量 127 个文件、1232 项通过，9 个包类型检查通过。Chrome 和 WebKit 各通过 38 项浏览器检查。静态检查覆盖原生验证脚本，发布工作流契约 9 项通过。GitHub 两次验证都以同一提交为源。 [草稿 PR #39](https://github.com/zhgqwx-del/ultrawork/pull/39) · [三平台 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47281212738) · [两品牌安装包构建](https://github.com/zhgqwx-del/ultrawork/actions/runs/47281247815)

- 联合补验用「每天9点提醒我喝水，下午5点提醒我写纪要」在首页复现普通聊天分流。保留首句明确的提醒意图后，显示多时点提示，按 Enter 不会创建计划或发送消息；调度意图和首页定向复测 94 项通过。
- 首页创建补验复现了在校验或写入期间离开而丢失回执、同一 WebView 回读成功后遗留原草稿、以及重试被拒绝后失去待核对 ID。分别增加回归。返回首页可查看当次结果，已确认保存时仅清除仍匹配的原草稿，拒绝重试时保留 ID 直到权威查询完成。首页与回执定向 27 项通过。完整应用重开从品牌内的 UUID 恢复，只查询。

### 最终候选与原生对照

产品源码 `2efc10e3b7d4c002cde7435888c137575fc840df`。本机 127 个桌面测试文件、1238 项通过，Chrome 与 WebKit 各通过 38 项端到端检查。服务定向 33 项和原生控制链 Rust 8 项通过。 [最终候选三平台 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47282878137) · [两品牌安装包验收构建](https://github.com/zhgqwx-del/ultrawork/actions/runs/47282901228)

- macOS 签名包预检用 `fc8576b9` 的 Ultrawork Universal DMG，SHA-256 `85932ec160cb0b20d9ef320fad91c49e63bf86069600ac3e09980fcd6f2fa5aa`。只读挂载并复制到含中文和空格的路径，签名和五个双架构程序核对通过。通过 LaunchServices 启动，分别隔离 HOME、XDG 和 WebKit 数据，在真实 `tauri://localhost` 输入「每个工作日9点点」测试句。按 Enter 后账本为零任务、零运行。点击专用按钮后仅一条周一至周五 09:00 的启用任务、零运行，回执链接打开对应任务。空白新增仅展示一句话入口，输入后显示名称、指令和计划，取消无需写入。 [预检归档](https://github.com/zhgqwx-del/ultrawork/actions/runs/47281247815/artifacts/15815828423)
- AC-SCHED-031 原生回退预检使用官方 `v0.3.16` Universal DMG，SHA-256 `4590547762281b601f9b9fc422cb7677c6e907055a6dfbcc7433d970f81e5038`。使用包内 ACP 生成带历史的版本 11 账本。两批首个本地产物读取旧任务与历史，完成一次固定 ID 防重创建。原 `v0.3.16` ACP 重开同一账本后读取两代任务及历史、编辑并执行一次。另以精确标签源码在独立账本重复验证。 [基线发行页](https://github.com/zhgqwx-del/ultrawork/releases/tag/v0.3.16)

| 最终候选验收 | 实测结果 |
| --- | --- |
| macOS、Windows、Linux CI | 产品提交与验收探针提交 `c94fb775437621433b1cf38d8979488f98e35e5f` 各有 16/16 作业通过。产品提交首轮 macOS Node 的既有 SVG 图标居中测试超过 5 秒测试上限，同一提交只重跑该作业后通过。 [产品提交 CI 第 2 次运行](https://github.com/zhgqwx-del/ultrawork/actions/runs/47282878137/attempts/2) · [最终验收探针 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47295755115) |
| macOS 两品牌 Universal DMG | 两个实际归档均通过 SHA-256、只读挂载、Developer ID、严格签名、Gatekeeper 和公证校验。各五个程序均为 ARM64＋x86_64。在 Apple Silicon 运行随包侧车，两品牌分别通过 25 项和 23 项探针，包括固定 ID 去重、到期运行及重启，以及 Ultrawork 包的原版 ACP 回退。Ultrawork DMG `94dbadd6ee8117f57fcfca97063ca4948fcbad130bd3bfa956f2a6f4aeba7259`，MyWork DMG `7709e4bd6a179d4cfcfa6e3d7a50702372efe7cccb9023580456a9efdd186020`。 [Ultrawork 归档](https://github.com/zhgqwx-del/ultrawork/actions/runs/47282901228/artifacts/15817317395) · [MyWork 归档](https://github.com/zhgqwx-del/ultrawork/actions/runs/47282901228/artifacts/15816698439) |
| macOS Ultrawork 实际窗口 | `tauri://localhost` 及四个随包侧车就绪。隔离 WebKit 与工作区中，多时点提醒显示提示，按 Enter 后零任务、零运行、零 OpenCode 会话。工作日重复时间单位正确预览为周一至周五 09:00，专用按钮保存一条启用任务、零运行，回执打开准确任务。空白新增仅展示一句话入口，输入「每天早上9点提醒我喝水」后出现可编辑的名称、指令和计划，取消没有新增任务。退出清理宿主及四个子进程。签名 MyWork 的同标识用户应用运行中，产品宿主启动证据来自此次先前的两品牌独立开发包。 |
| Windows 两品牌 NSIS、离线 NSIS 和 MSI | 三种安装器的实际安装、启动、清理和卸载均覆盖。Server 2025 的双品牌 NSIS 原生窗口验证还通过关窗隐藏、后台到期一次、Action Center 通知、托盘唤回原 HWND。首页 Enter 零写入，按钮登记一条启用的未来任务，运行总数不变。 [双品牌窗口](https://github.com/zhgqwx-del/ultrawork/actions/runs/47287984706) · [MyWork 三安装器](https://github.com/zhgqwx-del/ultrawork/actions/runs/47282901228/job/144872652228) · [Ultrawork MSI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47289208655) · [Ultrawork 离线 NSIS](https://github.com/zhgqwx-del/ultrawork/actions/runs/47295792658) |
| Fedora 44 两品牌 RPM | 实际安装、四个侧车与调度就绪、关窗到期一次、原生通知、托盘唤回、清理及 DNF 卸载通过。 [双品牌作业](https://github.com/zhgqwx-del/ultrawork/actions/runs/47287985190) |
| Ubuntu 22.04 两品牌 DEB | 实际安装、四个侧车和调度就绪、原生关窗、到期运行一次、XFCE 通知、托盘唤回同一窗口、清理及卸载通过。真实输入框按 Enter 保留预览、账本零写入，激活专用按钮只新增一条启用的未来任务且零运行。WebKitGTK 2.50.4 与 Jammy AT-SPI 的角色编号和文本接口差异、长句回读截断均在验收探针中处理。使用精确标签及可编辑状态、XTEST 输入和单行唯一测试句，断言账本完整指令与计划。产品工件保持相同。 [控件树诊断](https://github.com/zhgqwx-del/ultrawork/actions/runs/47288974769) · [长句诊断](https://github.com/zhgqwx-del/ultrawork/actions/runs/47294328727) · [双品牌最终通过](https://github.com/zhgqwx-del/ultrawork/actions/runs/47295797237) |

候选打包复验中的 MyWork macOS 上一轮止于 `bundle_dmg.sh`。现有日志没有脚本的下游错误，未定位成产品缺陷。最终候选相同签名和布局门禁通过。Ultrawork Windows 上传了全部工件。原串联安装的 runner 与 GitHub 失联，Server 2022 串联复验也在时限后取消，两者均未留下定位日志。同一归档的三种安装器拆开复验均通过。 [前一轮 DMG 失败](https://github.com/zhgqwx-del/ultrawork/actions/runs/47281247815/job/144867182411) · [Windows runner 失联](https://github.com/zhgqwx-del/ultrawork/actions/runs/47282901228/job/144872652380) · [Server 2022 串联复验](https://github.com/zhgqwx-del/ultrawork/actions/runs/47292768046)

原生覆盖边界。macOS 实际运行于 Apple Silicon。Windows 与 Ubuntu 的原生首页测试使用英文测试句和系统键盘事件，中文输入法组字覆盖来自桌面交互用例。Windows/Linux 的实际设备休眠和唤醒仍为首版已确认延期场景。验收使用签名或托管测试安装工件，未推送发行标签。 [首版发行决定](#v0316-发行决定)

## 独立复核后的修复验收

以 `b6ef7187e1e03e1a470efa5475832384c3711a23` 为缺陷对照。原有桌面测试 1238 项、调度 48 项、Rust 定时控制链 8 项、Chrome 与 WebKit 各 38 项和三平台 CI 16/16 均通过。新增反例在隔离 SQLite、真实 Hono、桌面组件和两种浏览器中复现。 [对照提交 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47298227021)

| 场景 | 旧实现的可观察失败 | 修复验收 |
| --- | --- | --- |
| AC-SCHED-027／029 | 时区与节假日限定落为正文。缺时刻、同句多个时刻或正文引用问句的明确创建请求会从首页走普通发送。 | 在输入保留的情况下给出具体提示，阻止普通发送与调度写入。合法正文引文和时间数据保留。 |
| AC-SCHED-030／031 | 过期的一次性请求在重试被拒后持续占用首页创建。确认保存后详情瞬时失败会清除回执中的任务 ID。两条回归在旧实现均失败。 | 重试核对原 ID 后才解除过期请求。详情失败保留原 ID 和保存反馈，刷新重试走只读路径。 |
| AC-SCHED-030 | 工作区切换后仍读取旧模型。实际私有入口会为不存在的 Agent、Team 成员或不可用模型返回成功。 | 工作区或后端切换时隔离旧模型状态和迟到结果，固定 ID 新任务校验当前配置。失败零写入和零新会话。先查已有回执，从实际队列运行合法模式。 |
| macOS 安装 | 两品牌原安装包 Info.plist 声明 10.15，含 Intel 和 Apple Silicon 的四个随包侧车最低均为 13.0。旧发布配置在新契约用例中失败。 | 共享配置和实际 `.app` 的最低版本均为 13.0，签名、公证和两架构继续核对。 |

修复产品提交 `d9d2c335c53b9a14f941f8e25a164b2a42c041a7`。本机桌面 127 个文件、1295 项通过。定时服务和 SQLite 六个套件共 50 项、Rust 控制链 8 项、发布契约 10 项通过。9 个包类型检查、繁体字典及 STDD 文档检查通过。Chrome 与 WebKit 单独复跑均为 44/44，覆盖实际 Vite、OpenCode 与隔离 SQLite。先前浏览器走查中有导航超时，分别单独复跑通过。 [三平台 CI 16/16](https://github.com/zhgqwx-del/ultrawork/actions/runs/47629572009) · [验证包构建](https://github.com/zhgqwx-del/ultrawork/actions/runs/47629585236)

- 两品牌 Universal DMG 各通过摘要、只读挂载、Developer ID、App 与 DMG 公证票据、Gatekeeper 及搬迁签名校验。两个 Info.plist 与宿主、四个侧车的 ARM64 和 x86_64 最低版本均为 13.0。Ultrawork DMG SHA-256 `9db6da7a102f626af7c0c2fa857fb81deb3128da22acc2ed0750047f1e7451bd`，MyWork `369c6ce73d87a6abb1154ae4a32a3fa0c303cff7737d4313add23ba7650125bc`。 [Ultrawork 工件](https://github.com/zhgqwx-del/ultrawork/actions/runs/47629585236/artifacts/15980170421) · [MyWork 工件](https://github.com/zhgqwx-del/ultrawork/actions/runs/47629585236/artifacts/15979507900)
- Apple Silicon 上启动最终签名 Ultrawork 验证副本，隔离工作区、WebKit 数据和确定性模型。纽约时区要求和同句多时点保留原句并提示。按 Enter 后是零任务、零运行和零 OpenCode 会话。工作日 `09:00` 经按钮创建一条启用任务，账本记录周一至周五和当前模型，运行数保持零。回执打开同一条记录，随后收回测试宿主与四侧车。MyWork 签名包覆盖静态验包。
- 最终签名 Ultrawork 的四个随包侧车通过真实服务 30 项。固定 ID 覆盖 OpenCode 与 ACP 单 Agent、两类 Team、自定义 OpenCode 后端上的全 ACP Team，创建零立即运行，触发后得到真实执行或委派。空 Team、缺成员、缺 Agent、失效模型均返回 `422`，任务与运行零写入。用官方 `v0.3.16` ACP 写入旧账本，候选保留 schema 11 和历史，回退后可读取两代任务、编辑并运行。所有测试进程回收。
- Windows 两品牌的真实 NSIS 窗口通过。Ubuntu 22.04 两品牌 DEB 和 Fedora 44 两品牌 RPM 原生复验通过。Windows、Ubuntu 的首页窗口验证按 Enter 零写入，专用按钮只新增一条有效未来任务。三个环境覆盖关窗、一次后台执行、通知、托盘唤回及卸载。 [Windows 窗口](https://github.com/zhgqwx-del/ultrawork/actions/runs/47657689027) · [Ubuntu 窗口](https://github.com/zhgqwx-del/ultrawork/actions/runs/47657685990) · [Fedora 后台](https://github.com/zhgqwx-del/ultrawork/actions/runs/47657679663)
- 第一轮串联 Windows 验证中，Ultrawork 完成常规 NSIS 启动。`taskkill` 日志确认宿主已停止，部分后代操作失败使聚合退出码为 128。MyWork 托管 runner 失联。探针提交 `3e55a9045cb96502be06b4ad4700c155a4ea6cbd` 保留原诊断，以已验证宿主及四个侧车实际退出和卸载为判据。四个隔离模拟通过。两品牌离线 NSIS 和 MSI 使用同一批工件分别通过安装、启动、进程回收和卸载。Ultrawork MSI 在独立 Windows Server 2022 作业通过。 [首轮 Ultrawork 日志](https://github.com/zhgqwx-del/ultrawork/actions/runs/47629585236/job/146018825617) · [离线 NSIS](https://github.com/zhgqwx-del/ultrawork/actions/runs/47658042510) · [MyWork MSI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47658064700/job/146109034257) · [Ultrawork MSI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47659013707/job/146112008823)
- 探针提交的三平台 CI 16/16 通过。macOS Node 首轮的既有 SVG 图标测试耗时 6.73 秒，超过 5 秒限时。对同一提交只复跑该作业后通过。 [探针提交 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47658016055/attempts/2)

### 手测清单

1. 在首页输入「每个工作日9点提醒我喝水」，核对周一至周五 09:00 和本机时区。先按 Enter，再点击「创建并启用」。只在点击后出现一条任务和成功回执，「查看任务」打开同一条记录。
2. 输入「每天9点和17点提醒我喝水」或「创建定时任务：每天9点提醒我喝水（纽约时间）」。确认原句保留，有对应提示，按 Enter 后任务列表和普通会话都没有新增。
3. 使用已配置模型的工作区，分别选择单 Agent 和有成员的 Team 创建任务。核对回执打开的工作区、执行者、成员和模型，再在运行历史确认对应的实际执行。

## v0.3.17 收尾与发布门禁

两批创建体验及复核修复在 `d9d2c335c53b9a14f941f8e25a164b2a42c041a7` 的产品版本和 `3e55a9045cb96502be06b4ad4700c155a4ea6cbd` 的独立 Windows 验收探针上取证。准备发布时刷新 `origin/main`，核对基线 `560a55983f2e0c5edf882e196d396693df03c8b7` 已在功能分支历史中。版本准备同步安装包和应用内版本，保留已验收产品逻辑及数据库结构。

在上述待提交版本工作区运行冻结依赖安装、`turbo run typecheck`、桌面 `vitest run`、六个定时服务套件及 `bun test scripts/release-ci.test.ts`，分别通过依赖锁、9 个包、127 个测试文件共 1295 项、50 项及 10 项。文档及需求追踪检查通过。需监听回环端口及检查进程的套件在具备本机权限后复验。Rust 并行运行有一项既有动态端口可用性断言失败，使用 `cargo test --locked --lib -- --test-threads=1` 在同一工作区复跑，201 项通过。

[PR #39 检查](https://github.com/zhgqwx-del/ultrawork/pull/39/checks)记录版本候选的三平台 CI。[发布流水线](https://github.com/zhgqwx-del/ultrawork/actions/workflows/release.yml?query=branch%3Av0.3.17)按合入提交上的版本标签构建验证两个品牌共 12 个安装包，核对大小、SHA-256、macOS Developer ID、公证和最低系统版本后由 [GitHub Release](https://github.com/zhgqwx-del/ultrawork/releases/tag/v0.3.17)提供下载。候选运行证据及实际设备覆盖边界见[复核修复验收](#独立复核后的修复验收)。

## 聊天分流和确认修复

本轮验收覆盖 [AC-SCHED-032](../../specs/scheduled-task-creation/spec.md#ac-sched-032)、[AC-SCHED-033](../../specs/scheduled-task-creation/spec.md#ac-sched-033) 和 [AC-SCHED-034](../../specs/scheduled-task-creation/spec.md#ac-sched-034)。受测内容为 `c44346d22ee9fdf8a3316e80353ec41811b490a9` 加本轮未提交修改，环境为 macOS arm64、Bun 1.3.12。用户已在诊断讨论确认范围，基线和未刷新远端的说明见[变更记录](change.md#聊天分流和确认修复)。

| 检查 | 实际结果 |
| --- | --- |
| 实现前的桌面回归 | 意图和 Home 套件 6 项按预期失败，原句进入普通发送，已有会话的旧判据接受了带示例或否定的句子。创建恢复回归定位到会话草稿的普通保存缺少固定 ID，以及跨路由恢复缺少提交来源。打开预览后的隐式表单提交回归也在旧代码失败。 |
| Chrome 基线对照 | 将最终端到端用例放到 `c44346d2` 的隔离副本，沿用同一浏览器、二进制与依赖。32 项既有断言通过，首次等待截图原句的首页工作日预览超时，命令退出码为 1。 |
| Chrome 完整流程 | 在桌面包运行 `bun run e2e:sidebar-extensions`，50 项通过，其中 AC-SCHED-032 至 034 在首页和已有会话各验证一次。两处原句都预览周一至周五 09:00，确认前零写入。丢弃已提交的回执后按同一 ID 查询，只产生一条任务。推进到期后 OpenCode 只执行一轮，从对应任务历史打开同一会话并看到回复。示例对照各发送一次普通消息。 |
| 工作区类型检查 | `bun run --bun turbo run typecheck` 9/9 通过。 |
| 工作区测试 | `bun run --bun turbo run test --continue --output-logs=errors-only` 13/13 通过，桌面 127 个文件共 1316 项通过，ACP 255 项通过。默认沙箱限制回环地址监听，放行本地测试端口后通过。 |
| Tauri 本机回归 | 在桌面 `src-tauri` 运行 `cargo test --locked --offline --lib -- --test-threads=1`，201 项通过。 |
| 桌面前端构建 | 桌面包 `bun run build` 通过。Vite 报告混合导入和分块大小提示。 |
| 文档和规格追踪 | `bun run --bun scripts/check-docs.ts` 与 `python3 -B scripts/check_traceability.py` 通过。规格追踪覆盖 2 份规格、7 项需求和 13 个场景。 |

浏览器验收使用真实 OpenCode、生产调度路由、内存 SQLite 和本机确定性模型，以测试桥接 Tauri IPC 和可控时钟。连接器不参与投递。本次尚未复验实际安装包的原生 WebView，也未在 Windows 或 Linux 上运行端到端验证。存量系统任务及其历史沿用原调度器。

## 编辑、回执恢复和分流复核修复验收

用户确认修复复核发现的问题。以 `codex/scheduled-task-creation` 的 `c44346d22ee9fdf8a3316e80353ec41811b490a9` 加原有聊天创建改动为对照。最终验证使用同一 HEAD 上的未提交修复，环境为 macOS 15.8.3 arm64、Bun 1.3.12。

| 场景 | 实现前对照 | 修复后 |
| --- | --- | --- |
| [AC-SCHED-035](../../specs/scheduled-task-creation/spec.md#ac-sched-035) | 新建 B 和编辑已保存 B 时，点击旧回执仍显示 B 的指令。保存路径读取的是 A 的 ID。 | 两种情况下均显示 A 的定义，保存仅更新 A 的 ID 和版本。管理页及交接套件 8 项通过。 |
| [AC-SCHED-036](../../specs/scheduled-task-creation/spec.md#ac-sched-036) | 原提交的确定失败无法安全结束核对，切换后端后重试会再次提交。旧调度路由对封存与后端身份参数返回 `400`。取消回执丢失后仍可能走创建重试。 | 先查原 ID，已提交时取回原任务。未提交时只在原 ID 得到服务端封存后结束待核对。验证迟到请求、失效成员、后端切换、取消回执丢失、已保存对照和服务重启。首页与创建恢复共 61 项通过，调度服务、账本、时间三套件共 43 项通过。 |
| [AC-SCHED-037](../../specs/scheduled-task-creation/spec.md#ac-sched-037) | 包含 URL 查询的委托被当作问句，明确超长委托和带引号或行内代码的系统命令被错误分流。 | URL 原文保留，超长明确委托显示限制提示。显式系统调度请求走普通聊天，查询调度器日志仍可预览。聊天意图、草稿入口和句子解析共 202 项通过。 |

- `bun run --bun turbo run typecheck test --continue --force --output-logs=errors-only` 17/17 通过，包含桌面 127 个文件共 1353 项、ACP 257 项。原生 Rust `cargo test --locked --offline --lib -- --test-threads=1` 通过 201 项。两份安装验收脚本严格类型检查和发布契约 10 项通过。繁体字典、项目文档、2 份规格共 7 项需求和 16 个场景的追踪通过。
- 同一端到端脚本在 Chrome 与 WebKit 上各通过 52 项。真实 Vite、OpenCode、调度路由和内存 SQLite 配合可控时钟及 Tauri IPC 桥接。两入口均验证截图原句、明确确认、丢回执后仍只有一个任务、到期仅一轮、历史打开原会话及普通消息发送。另验证从另一表单打开回执和取消后迟到请求无法登记。先前 Chrome 历史、WebKit 首页预览各出现一次等待超时，独立复跑通过。
- 在隔离副本重新构建本地 arm64 macOS 调试 `.app`，临时复制到含中文和空格的安装、用户、工作区及数据路径。原生宿主成功启动随包四个侧车，运行时解析动态端口与数据目录。持久化任务到期仅运行一次，其历史中的原会话返回确定性结果。测试结束后验证宿主和四个侧车均退出。该调试包使用临时 ad-hoc 签名。
- 使用同一调试包的四个侧车运行 `scripts/verify-brand-sidecars.ts --schedules --binaries-dir … --rollback-acp …`，26 项通过。包括 OpenCode 与 ACP 单 Agent、两类 Team 的实际调度和委派、回执去重、切换后端拒绝后封存、重启后迟到请求仍被挡住，以及 `v0.3.16` ACP 重开 schema 11 账本后读取、编辑和运行。官方旧 DMG 的 SHA-256 与前次验收的 `4590547762281b601f9b9fc422cb7677c6e907055a6dfbcc7433d970f81e5038` 相符，提取 arm64 切片并临时 ad-hoc 签名供隔离探针运行。初次探针误选了带新能力的候选包，直接编译的探针对照还出现一次 `connection_failed`。更换准确旧版对照并使用实际随包二进制后通过。
- 新 ACP 已编译为 Windows x64 PE 和 Linux x64、arm64 ELF。本轮候选的 Windows、Linux 原生安装运行、三平台 CI 及正式签名安装包留待提交后的发行验证。模型使用本机替身，实际消息渠道和存量 `launchd` 任务不参与验收。

### 同提交验收候选

已刷新 `origin/main` 并固定基线 `81eb358f2dc8c172d00982f7f11eebf91390741b`。本地隔离验收分支 `codex/schedule-recovery-acceptance` 的候选为 `e9a8364b173c38eab8ba44d3803e7ee0b4ff5d5f`。候选为 CI 增加分支手动触发入口，原有主干与 PR 门禁继续生效。

WebKit 两次在已有会话的原句预览处超时。独立探针确认，输入框可用时会话工作区仍在加载，按 Enter 保留原稿。测试现在等待「Set as scheduled task」可见后再按 Enter，继续验证真实键盘路径。最终候选 Chrome 和 WebKit 各 52/52 通过，全仓类型检查与测试 17/17 通过，冻结依赖安装、打包脚本类型检查、发布契约、繁体字典及规格追踪通过。浏览器等待修复仅修改验收脚本。

用户明确授权后，将 `e9a8364b` 推送到公开验收分支。三平台 CI 和安装工件构建均核对了 GitHub 运行的 `head_sha`。安装工件使用分支手动运行。 [三平台 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47755727320) · [安装工件构建](https://github.com/zhgqwx-del/ultrawork/actions/runs/47755708026)

Windows 的调度服务定向用例通过，桌面定向用例 332/333。一次失败发生在首页原句回归模拟组字结束后连按 Enter 的断言。独立对照只延长 IME 保护计时器，旧测试稳定插入两个换行。等待仅在组字保护结束后可见的「作为聊天消息发送」按钮，再模拟两次普通 Enter，原句、零写入、回执恢复及去重断言均通过。本地测试修复提交 `4b6f3a36d819873fca046ec902a2cc4198d05ec8` 只增加等待条件，在 macOS 复跑与 Windows 作业相同的 13 个桌面定向套件，333 项通过。 [Windows 首次失败日志](https://github.com/zhgqwx-del/ultrawork/actions/runs/47755727320/job/146418513823)

| `e9a8364b` 原生与 CI 验收 | 实测结果 |
| --- | --- |
| 三平台 CI | 15/16 个作业通过。macOS 和 Ubuntu 各 5/5，Windows 4/5，文档 1/1。仅重跑原候选的 Windows Node 作业，仍在组字结束后检查原句的同一断言失败。 [第二次运行](https://github.com/zhgqwx-del/ultrawork/actions/runs/47755727320/attempts/2) |
| Windows 原生 | 两品牌 NSIS 均通过窗口验收。两品牌离线 NSIS 和 MSI 分别通过独立安装、实际启动及清理。主构建的两项 Windows 作业已上传工件，串联安装步骤无可读日志或可用结论。首轮独立 MSI 的 Ultrawork 作业被取消，随后在另一 runner 通过。 [原生窗口](https://github.com/zhgqwx-del/ultrawork/actions/runs/47761895591) · [离线 NSIS](https://github.com/zhgqwx-del/ultrawork/actions/runs/47779112797) · [MyWork MSI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47780533386/job/146498148382) · [Ultrawork MSI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47814285004) |
| Linux 原生 | 两品牌 Ubuntu DEB 和 Fedora RPM 实际安装，覆盖后台到期执行、通知、托盘和清理。Ubuntu 原生首页还核对了回车只预览，专用动作只创建一条有效任务。 [Ubuntu DEB](https://github.com/zhgqwx-del/ultrawork/actions/runs/47761884141) · [Fedora RPM](https://github.com/zhgqwx-del/ultrawork/actions/runs/47761895647) |
| 正式签名包 | 两品牌 macOS Universal DMG 下载后核对了 GitHub ZIP 摘要、工件清单、只读挂载、Developer ID、Hardened Runtime、App/DMG 公证票据、Gatekeeper 和搬迁签名。宿主与四个随包侧车的 arm64/x86_64 最低系统版本均为 macOS 13.0。Ultrawork DMG SHA-256 `6e866d3abfea356c7ee36c31681d78b6ad3ffe23536dbe1baeec80325983ba99`，MyWork `9bf1973dd9c6d0d21f1f8a991b641029fb4be335658528e772757a84e6a3be8e`。 [Ultrawork DMG 工件](https://github.com/zhgqwx-del/ultrawork/actions/runs/47755708026/artifacts/16033215695) · [MyWork DMG 工件](https://github.com/zhgqwx-del/ultrawork/actions/runs/47755708026/artifacts/16032003648) |

上述原生安装验证的运行 SHA 和工件源 SHA 均为 `e9a8364b173c38eab8ba44d3803e7ee0b4ff5d5f`。已检查工件构建和安装复验的发布作业均为跳过。该轮 Windows CI 的诊断与修复验证见下一节。

六份原始 GitHub Actions ZIP 均与工件元数据中的摘要一致。整包下载中断后改为可恢复的分段下载，随后在本地 `e9a8364b` 检出运行 `scripts/release-ci.ts --verify-artifacts`，核对两个品牌六份清单和 12 个安装包的名称、大小与 SHA-256。当前流水线为 macOS DMG 进行 Developer ID 签名与公证，Windows/Linux 使用发行模式安装包。

在本机隔离目录分别使用搬迁后的签名包侧车执行 `scripts/verify-brand-sidecars.ts --schedules --binaries-dir …`，Ultrawork 26/26、MyWork 24/24 通过，覆盖单 Agent、Team、固定 ID 去重、到期执行、切换后端拒绝、迟到写入封存及重启。Ultrawork 同时用官方 `v0.3.16` ACP 完成账本升级与回退。两次测试的子进程均回收。此处运行签名包的原生侧车，未启动已存在单实例套接字的同品牌界面。

### 修正输入法测试后的同提交复验

用户确认公开推送 `4b6f3a36d819873fca046ec902a2cc4198d05ec8` 到同一验收分支。该提交在 `e9a8364b` 上只增加首页测试的等待条件。原句、两次普通 Enter、零写入及回执恢复的断言均保留。分支上的工件构建和原生复验使用同一 SHA，发布作业均跳过。

| `4b6f3a36` 检查 | 实测结果 |
| --- | --- |
| 三平台 CI | 16/16 个作业通过，Windows、Ubuntu、macOS 各 5/5，文档 1/1。Windows 桌面调度 333/333，含 AC-SCHED-032/033。首轮 macOS Node 作业被取消，GitHub 未记录 runner 和执行步骤。对同一 SHA 单独重跑该作业成功，桌面 1353/1353。 [最终 CI](https://github.com/zhgqwx-del/ultrawork/actions/runs/47821346473/attempts/2) · [Windows 原始日志](https://github.com/zhgqwx-del/ultrawork/actions/runs/47821346473/job/146636377490) |
| 本地定向及浏览器 | 全仓类型检查与测试 17/17。Chrome 和 WebKit 各 52/52。两入口用截图原句检查预览、回执重试不重复创建、到期后从历史打开对应会话，以及普通聊天发送。 |
| 工件构建与发行模式安装 | 同一 SHA 的两品牌六个构建作业全部通过。Windows 构建阶段两品牌均实际安装并启动标准 NSIS、离线 NSIS、MSI，验证宿主与四个随包侧车及进程清理。Ubuntu 构建阶段两品牌通过安装启动。 [工件构建](https://github.com/zhgqwx-del/ultrawork/actions/runs/47821355964) |
| Windows 原生窗口 | 两品牌 NSIS 均通过窗口隐藏、调度到期执行、操作中心通知、托盘恢复原窗口、首页确认只登记一条未来任务及进程退出。 [Windows 原生复验](https://github.com/zhgqwx-del/ultrawork/actions/runs/47956459475) |
| Linux 原生窗口 | 两品牌 Ubuntu DEB、Fedora RPM 均通过窗口隐藏、调度到期执行、通知、托盘恢复和进程退出。Ubuntu DEB 额外用 AT-SPI 验证首页 Enter 只预览、专用按钮只登记一条未来任务。Fedora RPM 验证 DNF 卸载。 [Ubuntu DEB](https://github.com/zhgqwx-del/ultrawork/actions/runs/47956452201) · [Fedora RPM](https://github.com/zhgqwx-del/ultrawork/actions/runs/47956458929) |
| macOS 正式签名包 | 两品牌 Universal DMG 核对原始 GitHub 归档摘要、文件大小与 SHA-256，均通过只读挂载、Developer ID、Hardened Runtime、App 和 DMG 的公证校验、Gatekeeper、Finder 安装窗口布局及搬迁后的严格签名校验。宿主和四侧车的 arm64/x86_64 最低系统版本均为 13.0。Ultrawork DMG SHA-256 `0308201307e4ced5a89fd0c510ccf06e516344d9a27ad00b058d9beede9ffc0e`，MyWork `de1bf38ae3ef68c6f2f6f9b94e18634da4959ee6e55cdc2fd02b26c34c373b0e`。 [Ultrawork DMG](https://github.com/zhgqwx-del/ultrawork/actions/runs/47821355964/artifacts/16061727233) · [MyWork DMG](https://github.com/zhgqwx-del/ultrawork/actions/runs/47821355964/artifacts/16060838236) |

实际运行签名包中的原生侧车，Ultrawork 26/26、MyWork 24/24。单 Agent、Team、到期执行、历史回读、切换后端后的封存、迟到写入及重启通过。Ultrawork 附加官方 `v0.3.16` ACP 的账本升级和回退，两次运行均回收了全部测试进程。签名包实测使用隔离侧车和确定性模型。

在 `4b6f3a36` 的本地检出运行 `scripts/release-ci.ts --verify-artifacts`，两个品牌的六份原始 ZIP 均核对原始归档摘要，六份清单和 12 个安装包的名称、大小与 SHA-256 全部通过。三平台 CI、工件构建和三种原生复验共五次运行的 `head_sha` 都是 `4b6f3a36d819873fca046ec902a2cc4198d05ec8`，五次运行最终均成功。本轮完成候选验收，未合并、未打标签、未发布。

### v0.3.18 发布准备

已刷新并固定合入目标 `origin/main` 为 `81eb358f2dc8c172d00982f7f11eebf91390741b`，即正式 `v0.3.17` 的目标提交。发布准备沿用已验候选 `4b6f3a36` 的产品和测试内容，补齐验收记录、变更日志和 `v0.3.18` 版本号及锁文件。上节安装包与 CI 证据对应原候选，正式版本的合入提交、验证工件和标签流水线以实际运行记录为准。 [版本范围](https://github.com/zhgqwx-del/ultrawork/compare/v0.3.17...4b6f3a36)
