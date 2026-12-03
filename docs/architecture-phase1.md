# Desktop Agent - Phase 1 Architecture Design

> **Implementation Status Note (更新于 2026-06-10)**
>
> 本文档是 Phase 1 的完整架构设计。当前 **Desktop Client**、**Channel Gateway (DingTalk + WeChat)**、**Knowledge Sidecar** 与 **ACP Client Sidecar（Agent OS 阶段1）** 已实现，其余抽象层模块仍为规划状态。
>
> **已实现 vs 规划对照：**
>
> | 模块 | 状态 | 说明 |
> |------|------|------|
> | Desktop Client (Tauri) | ✅ 已实现 | React 19 + Vite 7 + Tailwind 4（原设计为 SolidJS，实际采用 React） |
> | @agent/api-client | ✅ 已实现 | TypeScript SDK，REST + SSE |
> | @agent/server-manager | ✅ 已实现 | Sidecar spawn + health check |
> | @agent/brand | ✅ 已实现（2026-10-29） | 构建/renderer 共用纯身份 + Node/Bun 运行时上下文；Rust 宿主派生品牌路径、持有数据租约并下发 sidecar/MCP/agent。默认 Ultrawork，首个 MyWork 发行版；决策见 [ADR-075](./decisions/075-independent-brand-releases.md)，原生验收边界见 [testing §16](./testing.md#16-独立品牌发行版的验证adr-075) |
> | @agent/channel-gateway | ✅ 已实现 | 独立 sidecar :4097, DingTalk Stream Mode + WeChat ilink, Bridge 会话桥接, Hono on Bun.serve, 配置持久化 `~/.ultrawork/channels.json` |
> | @agent/knowledge-sidecar | ✅ 已实现 | 独立 sidecar :4098, 本地文件夹 RAG (TF-IDF + FTS5 + RRF) + 第三方平台 IMA adapter + MCP bridge, DB `~/.ultrawork/knowledge/kb.db`（ADR-026） |
> | @agent/acp-client | ✅ 阶段1（claude/gemini/qoder 达标） | 独立 sidecar :4099 (Tauri 托管), ACP 驱动外部 agent（claude 经 `@agentclientprotocol/claude-agent-acp` 0.44〔token/cost 页脚 + thoughtLevel 思考力度〕；gemini 经 `--experimental-acp`、qoder 经 `qodercli --acp`，per-agent 怪癖修复见 gotchas §8）+ turn 整形成 opencode SSE 形状（复用 ADR-029 渲染器）+ 权限回环（permission-dock）+ 知识库 MCP opt-in；会话级绑定（一会话一 agent）；配置 `~/.config/ultrawork/agents.json`（Settings 预置模板一键填充）。会话历史持久化（W4b：整形消息落盘 `~/.local/share/ultrawork/acp-sessions/` + session/load 懒恢复 + replay 抑制）已实现。详见 ADR-027 + `agent-os-target-architecture.md` |
> | @agent/connector | ✅ 已实现（阶段2，2026-06-11） | 控制+事件统一层：Desktop/Gateway 全部后端调用经 connector（OpenCodeBackend 包装 api-client + 统一 SSE transport；ACPBackend 收编 :4099 客户端）；会话↔agent 绑定 sidecar 持久化 + hydration；capabilities 声明门控（ADR-030） |
> | @agent/orchestrator | ✅ 阶段3 全量已实现（2026-06-12，含 017 Team 页） | 编排层（ADR-031）：spawn/await/steer/cancel 原语 + 治理护栏（maxConcurrent/maxDepth=1/超时/子会话 tools deny）+ DAG 调度（Pipeline/Fan-out 同一执行器，按步 worktree 隔离）+ agent 驱动 delegate（`delegate-mcp` stdio shim → 阻塞 `POST /orchestration/delegate` 回 D-2 契约；ACP per-session / opencode 全局双注入）+ QueueOwner 实现；宿主在 ACP sidecar :4099（`/orchestration/*` HTTP+SSE），Desktop 编排面已统一进主聊天流（018：Home segmented「单 Agent | Team 协作」出生锁定 → Team 会话进侧栏混排+徽标〔TeamSessionsProvider 注册表驱动〕→ Session 页合流〔TeamHeader 成员条 + opencode 每轮 system+task deny / ACP `_meta.systemPrompt` 注入平移〕；Leader = ROOT 会话〔A-4〕自动标题生效，存量挂父会话侧栏补显；`/orchestration` 回归纯流水线页）+ 主对话 delegate 卡片/dock；普通会话物理隔离（非 Leader opencode prompt 恒 deny `orchestrator_*`），「编排模式」开关已移除 |
> | @agent/ui | 🔲 规划中 | 组件直接在 desktop/src/components 中，未抽为独立包 |
> | 桌面定时任务 | ✅ 已实现（v0.3.16） | ACP sidecar 托管调度与 SQLite 账本，通过普通聊天路径运行 OpenCode、外部 ACP 或 Team，桌面宿主管理后台驻留和系统通知。 [设计与验收](../changes/002-scheduled-tasks/change.md) |
> | @agent/workspace | 🔲 规划中 | 工作区切换已用 `x-opencode-directory` header 实现，但 ~/.ultrawork/ 目录管理未实现 |
> | @agent/notifier | 🔲 规划中 | |
> | @agent/proactive-heartbeat | 🔲 规划中 | |
> | @agent/proactive-cron | 🔲 规划中 | |
>
> **技术栈变更：**
> - UI 框架：SolidJS → **React 19**（文档中提到 SolidJS 的地方均应理解为 React）
> - 样式：TBD → **Tailwind CSS 4 + shadcn/ui (Radix primitives)**
> - 状态管理：SolidJS Context → **React Context** (SidebarProvider, SessionsProvider, ConfigProvider, ThemeProvider, I18nProvider, WorkspaceProvider, SSEProvider, ModelProvider)
> - 路由：**react-router-dom v7**
>
> **Desktop 后续新增功能（文档发布后实现）：**
> - MCP 服务持久化：localStorage → `opencode.json` + 全局 `~/.config/ultrawork/opencode.json`，重启自动恢复
> - Browser MCP：内嵌 Node.js v22 + Playwright MCP 默认 + DevTools 可选（`~/.ultrawork/node/` + `~/.ultrawork/mcp/`）
> - 品牌 Logo：棱镜 SVG 设计 + 全平台图标 + in-app Logo 组件
> - 内置命令隐藏：/init, /review 对普通用户不可见
>
> 已实现功能详见 [`docs/requirements.md`](./requirements.md) 和 [`docs/archive/progress-raw.md`](./archive/progress-raw.md)。

---

## TL;DR

本文分两部分：

- **Part I = 已实现的现状架构**——可信赖为当前事实。已落地六大件：
  **Desktop Client**（Tauri + React 19）、**Channel Gateway**（独立 sidecar :4097，DingTalk Stream Mode + WeChat ilink）、**Knowledge Sidecar**（独立 sidecar :4098，本地 RAG + IMA + MCP）、**ACP Client Sidecar**（独立 sidecar :4099，ACP 多 agent 后端，Agent OS 阶段1）、**@agent/api-client**（REST/SSE SDK）、**@agent/server-manager**（sidecar 生命周期）。
- **Part II = 规划中的设计草案**——Agent Workspace 身份/记忆持久化、Proactive Services、Process Lifecycle 进程注册表（🔲 未实现）。原「连接抽象 @agent/connector」草案已被 ADR-030 取代并于阶段2 落地（✅ 见 Part I 状态表）。**阅读现状时可跳过 Part II。**

> 更宏观的远期愿景（多端 Web/Mobile、企业管理、Control Plane、跨端协同）见 [`architecture-full.md`](./archive/architecture-full.md)。

## 目录

**Part I · 现状（已实现）**
- [Overview](#overview) · [System Architecture](#system-architecture) · [Integration Strategy](#integration-strategy)
- [Directory Structure](#directory-structure) · [Package Dependency Graph](#package-dependency-graph)
- [Data Flow](#data-flow)（IM Channels 已实现流程）· [Agent Workspace](#agent-workspace)（`~/.ultrawork/` 现状布局）
- [Key OpenCode Server APIs](#key-opencode-server-apis) · [Build Pipeline](#build-pipeline) · [Deployment Topology](#deployment-topology)
- [Error Handling & Resilience](#error-handling--resilience) · [Configuration Management](#configuration-management)
- [Technology Stack](#technology-stack) · [Feature Summary (Phase 1)](#feature-summary-phase-1) · [Development Priority](#development-priority) · [Design Decisions](#design-decisions)

**Part II · 规划中（🔲 未实现 · 设计草案）**
- ~~连接抽象 @agent/connector~~（✅ 已按 ADR-030 落地，见 Part I）· Agent Workspace 持久化（IDENTITY/SOUL/MEMORY/HISTORY）· Proactive Services Layer · Process Lifecycle Model

## Overview

A desktop-grade AI agent built on top of OpenCode's server capabilities. Phase 1 focuses on:

- **Desktop Client (Tauri)**: ✅ Full-featured desktop application as the primary platform
- **IM Channel Integrations**: ✅ DingTalk (Stream Mode), WeChat (ilink) / 🔲 Feishu, Slack via Channel Gateway
- **Knowledge Base**: ✅ Local folder RAG + third-party (IMA) sources via Knowledge Sidecar, exposed to the Agent over MCP (ADR-026)
- **Local/Remote Mode Operation**: ✅ (local) / 🔲 (remote) OpenCode running as sidecar (Desktop) or remote server (Channels)
- **Agent Workspace**: 🔲 Persistent identity, personality, and memory across sessions
- **Desktop Scheduled Tasks**: ✅ Local text schedules hosted in the ACP sidecar, using the regular chat backends
- **Proactive Services**: 🔲 Standalone Heartbeat and Cron services

Core strategy: use OpenCode as a **headless server** (compiled binary, spawned as sidecar or deployed remotely), and build the desktop client, channel gateway, and proactive services independently.

**Phase 1 Scope Exclusions:**
- Control Plane (centralized enterprise management)
- Context Awareness (environment sensing, browser extension)
- Web/Mobile clients
- Session Coordination Hub (cross-surface session continuity)

## System Architecture

> **图示更新于 2026-09-08**：下方两张 ASCII 图反映**当前实现**（含 `@agent/connector` / `@agent/orchestrator` / ACP Sidecar / Team 模式）。
> `images/architecture-phase1.png` 与 `architecture-phase1-dataflow.png` 生成于 connector 落地（2026-06-11）**之前**，画的是规划期形态（含至今未实现的 `@agent/workspace` / Proactive Services），**仅作历史参考**——以本节 ASCII 图为准。
> 分层的决策依据见 [ADR-030](./decisions/030-agent-connector-control-layer.md)（控制统一）+ [ADR-031](./decisions/031-multi-agent-orchestration.md)（编排）+ [agent-os-target-architecture.md](./agent-os-target-architecture.md) §2-§3。

### 分层总览（四层）

> 图中的 **①②③ 是「三个统一点」的编号**（沿用 [agent-os-target-architecture.md](./agent-os-target-architecture.md) §2：①渲染统一 / ②控制统一 / ③编排），**不是层号** —— ① 落在协议/进程层内部（ACP Sidecar 的 turn-shaper）。

```
┌────────────────────────────────────────────────────────────────────────────────────┐
│  产品 / UI 层                                                                      │
│    Desktop (Tauri 2 + React 19)                  Channel Gateway :4097             │
│      Home「单 Agent | Team」出生锁定               钉钉 / 微信 / 企微 / 飞书 adapter │
│      /session/:id · /orchestration                bridge.ts: new OpenCodeBackend() │
│      sse-context.tsx: new Connector()             （不建 Connector，见最右侧箭头）  │
└──────┬──────────────────────────────────────────────┬───────────────┬──────────────┘
       │ ① 每一轮对话：call(REST 语义)                │ ② 编排入口：  │ ⚠ 绕过 ② 层
       │   + subscribe(事件流)，按会话绑定派发         │   编排页       │   直连 :4096
       │                                              │   Team 会话创建│   只借用
       │                                              │   delegate 回连│   OpenCodeBackend
       │                                              │  （HTTP+SSE    │   这个类，拿到
       │                                              │    :4099）     │   统一 SSE
       │                                              ▼               │   transport
       │        ┌─────────────────────────────────────────────────────┐ │
       │        │  ③ 编排层：@agent/orchestrator（core/orchestrator） │ │
       │        │    原语 spawn / await / steer / cancel + 治理护栏   │ │
       │        │    pipeline DAG（Pipeline = Fan-out 同一执行器）    │ │
       │        │    delegate（D-2 契约回卷）· worktree · QueueOwner  │ │
       │        │    宿主 = ACP Sidecar :4099，故能扛 WebView 重载    │ │
       │        └───────────────────────────┬─────────────────────────┘ │
       │                                    │ 只消费 ② 层原语            │
       │                                    │ （自持 per-workspace Connector）
       ▼                                    ▼                           │
┌─────────────────────────────────────────────────────────────────────┐ │
│  ② 控制统一层：@agent/connector（core/connector）        ADR-030    │ │
│    Connector = 后端注册表 + BindingStore 按会话派发 + 双流合并       │ │
│    AgentBackend 契约 = createSession / prompt / cancel / fetchHistory│ │
│      / getPlan / replyPermission / subscribeSession / subscribeGlobal│ │
│    BackendCapabilities 逐项声明门控（刻意非最小公约数，D-5）        │ │
│    BindingStore 会话 ↔ agentId（"opencode:default" / "acp:claude"） │ │
│    sse-transport 一份 —— 三套 SSE 收敛于此                          │ │
│                                                                     │ │
│      ├─ OpenCodeBackend = ApiClient + 全局 /event 流                │ │
│      │                    （todo.updated → 统一 plan.updated）      │ │
│      └─ ACPBackend      = :4099 REST + per-session SSE 引用计数池   │ │
└──────┬───────────────────────────────────────────┬──────────────────┘ │
       │ REST/SSE :4096                            │ HTTP/SSE :4099      │ REST/SSE :4096
       ▼                                           ▼                     ▼
┌────────────────────────────────────────────────────────────────────────────────────┐
│  协议 / 进程层（Tauri 启动时拉起的 4 个 sidecar，lib.rs 顺序：opencode 阻塞就绪 → │
│                 其余三个后台线程并行）                                             │
│                                                                                    │
│    opencode-server :4096       vendor/opencode 编译的二进制                        │
│                                ◄ Desktop 经 Connector 到达 · Gateway 直连到达      │
│                                                                                    │
│    acp-client :4099            ① 渲染统一 turn-shaper：                            │
│                                  ACP session/update → opencode 事件形状            │
│                                + 进程生命周期 + per-agent 怪癖修复                 │
│                                + 编排层宿主（见 ③）+ Team 注册表                   │
│        └─ ACP stdio JSON-RPC 子进程： claude · gemini · codex · qoder · hermes      │
│                                                                                    │
│    knowledge-sidecar :4098     本地 RAG + IMA，经 MCP 暴露给 agent                 │
│                                （不在控制链路上，是 agent 主动去调它）             │
│                                                                                    │
│    channel-gateway :4097       进程上是 sidecar（Tauri 拉起、同一套 Basic auth），  │
│                                角色上是 :4096 的客户端 ⇒ 画在产品层，这里只列进程   │
└────────────────────────────────────────────────────────────────────────────────────┘
```

> **Gateway 是控制链路的例外（gotchas §4）**：`bridge.ts` 持有 `Map<workspace, OpenCodeBackend>`，从 `@agent/connector` 只 import `OpenCodeBackend` + `UNLIMITED_SSE_RETRY`——复用到的是 **sse-transport**，不是 **Connector 派发层**。没有 `BindingStore`、没有 `capabilities` 门控 ⇒ IM 渠道会话恒定跑 opencode。接入多 agent 的改法是把 `OpenCodeBackend` 换成 `Connector` 并 `registerBackend(ACPBackend)`，不是加 adapter。

> **③ 编排层不直接说协议**：`orchestrator` 只 import `@agent/connector`，自己按 workspace 持有 Connector 实例（组合根 `acp-client/src/orchestration.ts`），调用箭头是**回指 ② 层**的——把它画在 :4099 里只表示「宿主进程是 ACP Sidecar」（这样编排能扛住 WebView reload），不表示它绕过统一层。

### 单 Agent vs Team：两条路径

Team **不是并列的第二套 runtime**，而是「普通会话 + Leader 身份 + delegate 工具」的叠加——Leader 就是一个进侧栏的普通 ROOT 会话，Team 身份只存在于注册表里：

```
  单 Agent 模式                        Team 模式（ADR-031 + discussions 017/018）
  ─────────────                        ─────────────────────────────────────────
  Home「单 Agent」+ 选 agent           Home「Team」+ 选 Leader + 成员多选
        │                                    │ POST :4099 /orchestration/team/sessions
        │ connector.createSession            ▼
        ▼                              Leader = ROOT opencode 会话（进侧栏 + 自动标题）
  一会话绑一 agent（BindingStore）     成员/leader 记在 team-sessions.json 注册表
        │                                    │
        │ connector.prompt                   │ connector.prompt（Leader 的每一轮）
        ▼                                    │   opencode leader：每轮带 system
   opencode  或  ACP agent                   │                   + tools{task:false}
                                             │   ACP leader     ：创建时把 orchestrate
                                             │                   + systemPrompt 烘进去
                                             ▼
                                       Leader 调 delegate 工具
                                             │ stdio MCP（acp-client delegate-mcp shim）
                                             ▼
                                       POST :4099 /orchestration/delegate
                                             │ 阻塞 + progress keepalive 防 MCP 超时
                                             │ DelegateManager → Orchestrator.spawn()
                                             ▼
                                       Connector.createSession() 起子会话（侧栏隐藏）
                                             │ runTurn()：opencode 等 idle+finish 双信号
                                             │            ACP 阻塞 prompt 返回即终态
                                             ▼
                                       D-2 契约回卷
                                       { deliverable, sessionId, tokens, cost, artifacts }
```

`/orchestration` 纯流水线页（Pipeline / Fan-out）走的是**同一个** `Orchestrator`，只是把入口从 delegate 工具换成 recipe 层（`pipeline.ts` 的 DAG 执行器）。

### 三条控制路径对照

> 「统一」只覆盖前两条。第三条是 IM 渠道，与 Desktop 单 Agent 的差别**不在协议层而在有没有经过 ② 层**。

| 路径 | 入口 | 经 Connector？ | 能绑 ACP agent？ | 能开 Team？ | 代码位置 |
|------|------|:---:|:---:|:---:|------|
| Desktop 单 Agent | `sse-context.tsx` 建一个 `Connector`，注册 OpenCodeBackend + ACPBackend | ✅ | ✅ | — | `desktop/src/lib/sse-context.tsx` |
| Desktop Team / Pipeline | :4099 orchestrator，自持 per-workspace `Connector` | ✅（二级） | ✅ | ✅ | `acp-client/src/orchestration.ts` |
| IM 渠道 | `bridge.ts` 直接 `new OpenCodeBackend()` | ❌ | ❌ 恒 opencode | ❌ | `channel/gateway/src/bridge.ts` |

两个连带后果：`OpenCodeBackend.prompt` 的 `orchestrator_*` deny 缺省是 connector 层给的，bridge 不走 connector 所以**自己再传一遍**（gotchas §9）；给渠道加多 agent 能力 = 换成 `Connector`，不是加 adapter（gotchas §4）。

### 分层边界的代码事实

> 「统一」是**能力声明式**的，不是最小公约数式的。下表是当前真实边界，改动前先对照。

| 边界 | 代码事实 | 位置 |
|------|---------|------|
| 后端选择 = 会话级绑定 | `backendFor(sessionId)` 查 `BindingStore`，未绑定回落 default(opencode) | `core/connector/src/connector.ts` |
| 后端类开放注册 | `BackendKind = string`，`registerBackend()` 加后端零改上层 | `core/connector/src/types.ts` |
| 能力非对称 | `BackendCapabilities` 逐项声明，调用方门控（ADR-030 D-5） | `core/connector/src/types.ts` |
| 回合终态**两种语义** | opencode = fire-and-forget，等 `session.status` idle **+** 终态 finish 双信号；ACP = 阻塞 prompt，返回即终态 | `core/orchestrator/src/turn.ts` |
| 递归护栏**两套** | opencode 子会话 `tools:{"orchestrator_*":false}`；ACP 子会话不注入 `mcpServers` | `orchestrator.ts` / `acp-client/src/inproc-acp-backend.ts` |
| prompt 选项含后端专有字段 | `tools` / `system` = opencode-only；`attachments` 需 `capabilities.image` | `types.ts` 的 `PromptOptions` |
| backend-specific 面直接漏出 | `OpenCodeBackend.api` 暴露 ApiClient（provider/model/mcp/file 未进统一接口） | `backends/opencode.ts` → `desktop/src/lib/use-api.ts` |
| **Gateway 未接入 Connector** | 只 `new OpenCodeBackend(...)`，无 Connector / 无绑定派发 ⇒ IM 渠道会话不能用 ACP agent、不能开 Team | `channel/gateway/src/bridge.ts` |
| Team 子会话交互 | 委派流首帧恢复仍待答的权限和 OpenCode 追问。答复核对领队、委派、子会话和请求，由原引擎处理 | `core/orchestrator/src/delegate.ts`（gotchas §9） |

## Integration Strategy

OpenCode is included as a **Git submodule** in `vendor/opencode`, tracking the `dev` branch.

- Each build compiles OpenCode into a standalone binary
- The binary is spawned as a sidecar process by Desktop (Tauri) or deployed as remote server
- Desktop client connects directly via REST + SSE (local mode)
- IM channels connect through the Channel Gateway (remote mode)
- Agent workspace provides persistent context across sessions

## Directory Structure

The monorepo uses a **two-level directory structure** focused on Phase 1 requirements.

### Module Overview

| Layer | Package | Functional Positioning |
|-------|---------|----------------------|
| **Core** | `@agent/api-client` | OpenCode Server SDK - Type-safe REST API calls and SSE event streaming. Foundation for all OpenCode communication. |
| | `@agent/server-manager` | Process Lifecycle Manager - Spawns OpenCode sidecar, monitors health, handles crash recovery with auto-restart. |
| | `@agent/connector` | ✅ **② 控制 + 事件统一层**（[ADR-030](./decisions/030-agent-connector-control-layer.md)，阶段2 / 2026-06-11）—— `AgentBackend` 可插拔后端（`BackendKind` 开放注册，首发 OpenCodeBackend / ACPBackend）+ `BackendCapabilities` 声明门控（刻意非最小公约数）+ `BindingStore` 会话↔agent 绑定 + `sse-transport` 三流收敛 + 统一 `ConnectorEvent` 事件模型。分层图见 [§System Architecture](#system-architecture) |
| | `@agent/orchestrator` | ✅ **③ 编排层**（[ADR-031](./decisions/031-multi-agent-orchestration.md)，阶段3 全量 / 2026-06-12，含 017-018 Team 页）—— 原语 spawn/await/steer/cancel + 治理护栏（maxConcurrent / maxDepth=1 / 超时 / 子会话 tools deny）+ pipeline DAG（Pipeline = Fan-out 同一执行器）+ worktree 隔离 + agent 驱动 delegate（D-2 契约回卷）+ QueueOwner。**只消费 connector 原语，不碰协议细节**；宿主进程 = `@agent/acp-client` :4099 |
| | `@agent/ui` | UI Component Library - Shared React components (chat, diff, markdown, dialogs) ensuring consistent UX. 🔲 规划中，当前组件在 desktop/src/components 内 |
| | `@agent/workspace` | Runtime Workspace Manager - Manages ~/.ultrawork/ directory in user's home. Handles IDENTITY.md, SOUL.md, MEMORY.md, HISTORY.md read/write and session context injection. Unified user-level storage for agent identity and memory. 🔲 规划中，工作区切换已用 x-opencode-directory header 实现 |
| | `@agent/notifier` | Notification Dispatcher - Outbound notification to multiple targets: desktop (Tauri), IM channels (DingTalk/Feishu/Slack webhooks), and file output. 🔲 规划中 |
| **Client** | `@agent/client-desktop` | ✅ Desktop Application - Full-featured Tauri app with local sidecar, React 19 + Vite 7 + Tailwind 4. |
| **Channel** | `@agent/channel-gateway` | ✅ 已实现 — IM Gateway Service. 独立 sidecar :4097 (Tauri 托管), DingTalk Stream Mode (WebSocket) + WeChat ilink (HTTP 长轮询), Bridge 会话桥接, Hono on Bun.serve, 配置持久化 `~/.ultrawork/channels.json`. **四个 adapter 均已实现：钉钉 / 微信 / 企微 / 飞书**（`src/adapters/{dingtalk,wechat,wecom,feishu}`）；Slack 待实现. ⚠️ 只 import `OpenCodeBackend`，未用 `Connector` 派发 ⇒ 渠道会话绑不了 ACP agent. |
| **Knowledge** | `@agent/knowledge-sidecar` | ✅ 已实现 — Knowledge Base Service. 独立 sidecar :4098 (Tauri 托管), 本地文件夹 RAG (Parent-Child 分块 + TF-IDF + FTS5 BM25 + RRF) + 第三方平台 IMA adapter (Wiki/Notes) + MCP stdio bridge, DB `~/.ultrawork/knowledge/kb.db` (SQLite WAL). 详见 ADR-026. |
| **Agent** | `@agent/acp-client` | ✅ 阶段1（claude / gemini / qoder / hermes / codex 达标） — ACP Client Sidecar. 独立 sidecar :4099 (Tauri 托管), spawn 外部 agent 子进程（ACP stdio JSON-RPC）, `TurnShaper` 整形成 opencode SSE 形状复用 ADR-029 渲染器, 权限挂起回环→permission-dock, 会话历史持久化, 三阶段优雅关闭. 配置 `~/.config/ultrawork/agents.json`. **同时是编排层宿主进程**（`/orchestration/*` · `/team/*` · `delegate-mcp` stdio shim）. 详见 ADR-027 / ADR-031 + agent-os-target-architecture.md. |
| **Proactive** | `@agent/proactive-heartbeat` | 🔲 Heartbeat Service - Independent background service. Periodically reads task/session state, uses LLM to summarize progress, updates HEARTBEAT.md, notifies users. |
| | `@agent/proactive-cron` | 🔲 Cron Service - Independent background service with HTTP API. Receives job definitions from Desktop UI or via IM channels, executes scheduled LLM tasks, delivers results via notifier. |

### Package Naming Convention

| Layer | Directory | Package Name Pattern | Example |
|-------|-----------|---------------------|---------|
| Core (shared) | `packages/core/*` | `@agent/<name>` | `@agent/api-client` |
| Client Apps | `packages/client/*` | `@agent/client-<name>` | `@agent/client-desktop` |
| Channels | `packages/channel/*` | `@agent/channel-<name>` | `@agent/channel-gateway` |
| Proactive | `packages/proactive/*` | `@agent/proactive-<name>` | `@agent/proactive-heartbeat` |

### Full Directory Tree

```
your-agent/
├── package.json                  # Workspace root (Bun workspaces)
├── turbo.json                    # Turborepo pipeline config
├── bun.lock
├── AGENTS.md                     # AI quick reference (onboarding handbook)
│
├── .ai/                          # AI collaboration tooling
│   ├── session.md                # Current session state (committed)
│   ├── handoff/                  # Historical handoff notes
│   ├── commands/                 # Shared custom AI commands
│   └── prompts/                  # Reusable prompt templates
│
├── vendor/
│   └── opencode/                 # Git submodule (tracking dev branch)
│
├── scripts/
│   ├── build-opencode.ts         # Compile vendor/opencode to binary
│   └── dev.ts                    # Local development launcher
│
├── docs/
│   ├── architecture-phase1.md    # This file - Phase 1 architecture
│   ├── archive/architecture-full.md  # Full system architecture (future vision, frozen)
│   └── ai-context/               # Shared AI knowledge base
│       ├── README.md             # Index and navigation guide
│       ├── team/                 # Team-wide standards
│       ├── project/              # Project-specific knowledge
│       ├── experience/           # Accumulated wisdom
│       └── business/             # Business logic
│
├── packages/
│   │
│   │  =============================================
│   │  core/ - Shared Foundation
│   │  =============================================
│   │
│   ├── core/
│   │   │
│   │   ├── api-client/           # @agent/api-client
│   │   │   │
│   │   │   │  [Functional Positioning]
│   │   │   │  TypeScript SDK for OpenCode Server REST API.
│   │   │   │  Provides type-safe API calls and SSE event streaming.
│   │   │   │  Foundation dependency for all modules communicating
│   │   │   │  with OpenCode. Independently publishable to npm.
│   │   │   │
│   │   │   ├── src/
│   │   │   │   ├── client.ts     #   REST call wrappers (session, message, permission)
│   │   │   │   ├── events.ts     #   SSE event subscription, parsing, reconnection
│   │   │   │   └── types.ts      #   Types auto-generated from OpenAPI spec
│   │   │   └── package.json
│   │   │
│   │   ├── server-manager/       # @agent/server-manager
│   │   │   │
│   │   │   │  [Functional Positioning]
│   │   │   │  OpenCode Server process lifecycle manager.
│   │   │   │  Responsible for spawning sidecar binary, health monitoring,
│   │   │   │  crash recovery with auto-restart.
│   │   │   │  Used internally by @agent/connector for local connections.
│   │   │   │
│   │   │   ├── src/
│   │   │   │   ├── spawn.ts      #   Start binary as child process / connect to existing
│   │   │   │   ├── health.ts     #   Periodic health check, crash detection, auto restart
│   │   │   │   └── config.ts     #   Runtime config: port, password, working directory
│   │   │   └── package.json
│   │   │
│   │   ├── connector/            # @agent/connector
│   │   │   │
│   │   │   │  [Functional Positioning] 🔲 规划中
│   │   │   │  Connection abstraction for OpenCode Server.
│   │   │   │  Supports both local (sidecar) and remote (network) modes:
│   │   │   │  - Local: Uses server-manager to spawn/manage binary
│   │   │   │  - Remote: Direct connection to existing server
│   │   │   │  Provides consistent interface for all clients.
│   │   │   │  Handles health checking and reconnection.
│   │   │   │  Default mode: local for Desktop, remote for Channel Gateway.
│   │   │   │  Integrates @agent/workspace for transparent context injection
│   │   │   │  and post-session fact extraction across all consumers.
│   │   │   │
│   │   │   ├── src/
│   │   │   │   ├── connector.ts  #   Main entry: createConnector(), mode detection
│   │   │   │   ├── local.ts      #   LocalConnection: wraps server-manager + api-client
│   │   │   │   ├── remote.ts     #   RemoteConnection: api-client with auth
│   │   │   │   ├── health.ts     #   Unified health checking for both modes
│   │   │   │   ├── reconnect.ts  #   Reconnection strategy with exponential backoff
│   │   │   │   ├── auth.ts       #   Remote authentication (API key, JWT)
│   │   │   │   ├── context.ts    #   Workspace context injection on session create
│   │   │   │   ├── hooks.ts      #   Session lifecycle hooks: onSessionEnd -> extractFacts
│   │   │   │   └── types.ts      #   ConnectionConfig, ConnectionStatus, Connection interface
│   │   │   └── package.json      #   deps: @agent/api-client, @agent/server-manager,
│   │   │                         #         @agent/workspace
│   │   │
│   │   ├── ui/                   # @agent/ui
│   │   │   │
│   │   │   │  [Functional Positioning] 🔲 规划中（当前组件在 desktop/src/components 内）
│   │   │   │  React UI component library for Desktop client.
│   │   │   │  Handles real-time SSE streaming display, code rendering,
│   │   │   │  and interactive dialogs. Theme-aware and responsive.
│   │   │   │
│   │   │   ├── src/
│   │   │   │   ├── chat/         #   Message list, input box, streaming text renderer
│   │   │   │   ├── diff/         #   File diff display with syntax highlighting
│   │   │   │   ├── permission/   #   Permission request confirmation dialog
│   │   │   │   └── markdown/     #   Markdown renderer with code block support
│   │   │   └── package.json
│   │   │
│   │   ├── workspace/            # @agent/workspace
│   │   │   │
│   │   │   │  [Functional Positioning] 🔲 规划中
│   │   │   │  Runtime workspace manager for ~/.ultrawork/ directory
│   │   │   │  in user's home. Unified user-level storage.
│   │   │   │  Handles:
│   │   │   │  - ~/.ultrawork/ directory creation on first launch
│   │   │   │  - opencode/ config scaffolding from bundled defaults
│   │   │   │  - IDENTITY.md and SOUL.md reading for system prompt
│   │   │   │  - MEMORY.md read/write with fact deduplication
│   │   │   │  - HISTORY.md append with rotation (monthly/weekly/size)
│   │   │   │  - Context bundle assembly for session initialization
│   │   │   │
│   │   │   ├── src/
│   │   │   │   ├── workspace.ts  #   Main entry: init ~/.ultrawork/, Workspace class
│   │   │   │   ├── config.ts     #   ULTRAWORK_DIR constant, WorkspaceConfig
│   │   │   │   └── index.ts      #   Exports
│   │   │   └── package.json
│   │   │
│   │   └── notifier/             # @agent/notifier
│   │       │
│   │       │  [Functional Positioning] 🔲 规划中
│   │       │  Unified outbound notification dispatcher.
│   │       │  Routes notification payloads to configured targets:
│   │       │  - Desktop system notifications (Tauri API)
│   │       │  - IM channels (DingTalk/Feishu/Slack incoming webhooks)
│   │       │  - File output (write to specified path)
│   │       │  Lightweight formatting per target.
│   │       │
│   │       ├── src/
│   │       │   ├── notifier.ts   #   Main entry: dispatch to configured targets
│   │       │   ├── types.ts      #   NotificationPayload, NotifyTarget, NotifyConfig
│   │       │   ├── targets/
│   │       │   │   ├── file.ts   #   Write notification to file
│   │       │   │   ├── session.ts #  Create/append to OpenCode session
│   │       │   │   ├── desktop.ts #  Tauri notification API / system notification
│   │       │   │   ├── dingtalk.ts # DingTalk incoming webhook (HTTP POST)
│   │       │   │   ├── feishu.ts #   Feishu incoming webhook (HTTP POST)
│   │       │   │   └── slack.ts  #   Slack incoming webhook (HTTP POST)
│   │       │   └── formatter.ts  #   Format payload per target (markdown variants)
│   │       └── package.json      #   deps: none (standalone, uses fetch for webhooks)
│   │
│   │  =============================================
│   │  client/ - Desktop Application
│   │  =============================================
│   │
│   ├── client/
│   │   │
│   │   └── desktop/              # @agent/client-desktop
│   │       │
│   │       │  [Functional Positioning] ✅ 已实现
│   │       │  Full-featured desktop application built with Tauri + React 19.
│   │       │  The primary client platform in Phase 1:
│   │       │  - Spawns OpenCode Server as sidecar process
│   │       │  - Native OS integration (opener plugin for external links)
│   │       │  - Workspace directory selection via x-opencode-directory header
│   │       │  - 8 React Contexts for state management
│   │       │
│   │       ├── src/              #   React 19 frontend
│   │       │   ├── App.tsx       #   Application root, routing setup
│   │       │   ├── pages/        #   Home, Session, Settings, WorkspaceSelector
│   │       │   ├── lib/          #   Contexts, hooks, utils (sse-context, config-context, etc.)
│   │       │   └── components/   #   chat/, session/, settings/, layout/, ui/
│   │       ├── src-tauri/        #   Rust backend for native capabilities
│   │       │   └── src/
│   │       │       ├── lib.rs    #     Tauri commands, sidecar spawn, IPC bridge
│   │       │       └── server.rs #     OpenCode health check, connection management
│   │       └── package.json      #   deps: @agent/api-client, @agent/ui,
│   │                             #         @agent/connector, @agent/workspace
│   │
│   │  =============================================
│   │  channel/ - IM Platform Integrations
│   │  =============================================
│   │
│   ├── channel/
│   │   │
│   │   └── gateway/              # @agent/channel-gateway
│   │       │
│   │       │  [Functional Positioning] ✅ 已实现 (DingTalk)
│   │       │  IM platform integration gateway service.
│   │       │  Bridges between IM platforms and OpenCode Server.
│   │       │
│   │       │  实现细节 (Issue#13-17 迭代):
│   │       │  - 独立 sidecar 进程 (bun build --compile, :4097)
│   │       │  - 与桌面端同生同死 (Tauri 托管)
│   │       │  - 钉钉: dingtalk-stream v2.1.4 WebSocket Stream Mode
│   │       │  - 无需公网 IP / ngrok
│   │       │  - 配置持久化: ~/.ultrawork/channels.json (mutex 防竞态)
│   │       │  - 回复策略: sessionWebhook 优先 + REST API fallback
│   │       │  - 安全策略: permission 自动批准 "once", question 自动拒绝
│   │       │
│   │       │  Handles:
│   │       │  - DingTalk Stream Mode WebSocket connection (not webhook)
│   │       │  - User-to-session mapping and lifecycle (Bridge pattern)
│   │       │  - Sequential Promise queue per session
│   │       │  - SSE event subscription for reply aggregation
│   │       │  - Permission auto-response, Question auto-reject
│   │       │  - Message format: Markdown via sessionWebhook
│   │       │
│   │       ├── src/
│   │       │   ├── index.ts      #   导出入口
│   │       │   ├── types.ts      #   ChannelConfig, ChannelStatus, ChannelAdapter 接口
│   │       │   ├── channel-manager.ts # Adapter 注册/生命周期管理
│   │       │   ├── gateway-server.ts  # Hono HTTP API (6 endpoints: CRUD + connect/disconnect)
│   │       │   ├── bridge.ts     #   OpenCode 会话桥接 (chatId→sessionId + Queue + SSE)
│   │       │   ├── adapters/
│   │       │   │   └── dingtalk/
│   │       │   │       ├── index.ts
│   │       │   │       ├── dingtalk-adapter.ts # DWClient 封装
│   │       │   │       ├── dingtalk-types.ts   # 钉钉消息结构
│   │       │   │       └── token-manager.ts    # access_token 缓存+刷新
│   │       │   └── adapters/     #   (预留: feishu/, slack/)
│   │       ├── __tests__/
│   │       │   ├── channel-manager.test.ts
│   │       │   ├── config-store.test.ts
│   │       │   ├── gateway-server.test.ts
│   │       │   └── adapters/dingtalk/dingtalk-adapter.test.ts
│   │       └── package.json      #   deps: @agent/api-client, dingtalk-stream, hono
│   │
│   │  =============================================
│   │  proactive/ - Background Services
│   │  =============================================
│   │
│   └── proactive/
│       │
│       ├── heartbeat/            # @agent/proactive-heartbeat
│       │   │
│       │   │  [Functional Positioning] 🔲 规划中
│       │   │  Independent background service that periodically
│       │   │  examines task/session state, interacts with OpenCode
│       │   │  using LLM to summarize progress and analyze status,
│       │   │  writes structured output to HEARTBEAT.md, and
│       │   │  notifies users via desktop notifications when notable
│       │   │  events occur (status changes, blockers, completions).
│       │   │  Default interval: 30 minutes. Configurable by user.
│       │   │
│       │   ├── src/
│       │   │   ├── heartbeat.ts  #   Main entry: timer loop, session inspection
│       │   │   ├── collector.ts  #   Gather session state, messages, tool usage from OpenCode
│       │   │   ├── analyzer.ts   #   LLM-powered summarization and status analysis
│       │   │   ├── writer.ts     #   HEARTBEAT.md file writer (atomic write, git-friendly)
│       │   │   └── config.ts     #   Interval, output path, notification targets, LLM model
│       │   └── package.json      #   deps: @agent/connector, @agent/notifier, @agent/workspace
│       │
│       └── cron/                 # @agent/proactive-cron
│           │
│           │  [Functional Positioning] 🔲 规划中
│           │  Independent background service with HTTP API.
│           │  Receives job definitions from Desktop UI (REST API calls).
│           │  Executes LLM-powered tasks on schedule:
│           │  - Fixed time, interval, or cron expressions
│           │  - Each task uses connector -> OpenCode -> LLM
│           │  Delivers results via @agent/notifier to configured targets.
│           │
│           ├── src/
│           │   ├── server.ts     #   HTTP API server: CRUD endpoints for jobs
│           │   ├── scheduler.ts  #   Cron engine, job registry, execution loop
│           │   ├── parser.ts     #   Parse cron expressions, intervals, fixed times
│           │   ├── executor.ts   #   Execute job: create session, send prompt, collect result
│           │   ├── jobs.ts       #   Job definition types, built-in job templates
│           │   ├── store.ts      #   Persist job definitions and execution history
│           │   └── config.ts     #   Max concurrent jobs, retry policy, notification targets
│           └── package.json      #   deps: @agent/connector, @agent/notifier
```

## Package Dependency Graph

> **更新于 2026-09-08**：下图由各包 `package.json` 的 workspace 依赖**逐个核对**重画。旧版是规划期的图（把 connector 画在 `@agent/workspace` 之下、喂 proactive 服务），与实现不符 —— `@agent/workspace` / `@agent/notifier` / proactive 两包至今 🔲 未实现。

```
  核心层（被依赖者在上；边 = 真实 package.json 依赖）

  @agent/api-client             叶子：无 workspace 依赖。OpenCode REST/SSE SDK + 类型
  ├── @agent/server-manager     sidecar spawn / health / stop
  └── @agent/connector          ② 控制+事件统一层（ADR-030）
      └── @agent/orchestrator   ③ 编排层（ADR-031）—— 只消费 connector 原语（api-client 仅 import type）

  应用 / 可执行层（依赖 → 右侧）

  @agent/client-desktop           →  api-client · connector · server-manager · orchestrator(仅 import type)
  @agent/acp-client        :4099  →  api-client · connector · orchestrator   ← 编排层宿主进程
  @agent/channel-gateway   :4097  →  api-client · connector                  ⚠ 见下方注
  @agent/knowledge-sidecar :4098  →  （无 workspace 依赖 —— 经 MCP 与 agent 交互，不在控制链路上）

  ⚠ Gateway 依赖 connector 包，但只 import { OpenCodeBackend, UNLIMITED_SSE_RETRY } —— 没有
    Connector 实例、没有绑定派发，所以 IM 渠道会话只能跑 opencode（详见 §System Architecture）。
```

<details>
<summary>🔲 规划中：Proactive Services 数据流（Heartbeat / Cron，尚未实现，仅存档设计意图）</summary>

> 原图附带的设计意图（一并存档）：Heartbeat 与 Cron 的所有 OpenCode 交互都经 `@agent/connector`，以获得自动的 workspace 上下文注入；Heartbeat 另直接 import `@agent/workspace` 写 `HEARTBEAT.md`。三个包（`proactive-heartbeat` / `proactive-cron` / `workspace`）至今均未实现。

```
                  PROACTIVE SERVICES

                             INBOUND                    OUTBOUND
                          (commands)                 (notifications)

Desktop (UI) ──(REST)───┐                    ┌───> Desktop (Tauri notification)
                        │                    │
Channels ──> Channel ──>│ OpenCode           ├───> Channels (IM webhooks)
(DingTalk,   Gateway    │ (LLM interprets,   │
 Feishu,                │  calls MCP tools)  ├───> Files (HEARTBEAT.md, reports/)
 Slack)        │        │        │           │
               │        v        v           │
               │  +-----+--------+------+    │
               │  |@agent/proactive-    |    │     +-------------------+
               │  |cron (HTTP API)      |────+────>|  @agent/notifier  |
               │  +----------+----------+    │     +-------------------+
               │             |               │
               │  +----------+----------+    │
               │  |@agent/proactive-    |────┘
               │  |heartbeat            |
               │  +----------+----------+
               │             |
               │  +----------+----------+
               └─>|@agent/connector     |  (all services use connector for OpenCode
                  |(workspace context)  |   + automatic workspace context injection)
                  +---------------------+
```

</details>

### Package Dependencies Table

> ✅ = 已实现并在产物里；🔲 = 规划中（包尚不存在）。依赖列 = `package.json` 里的 `@agent/*`。

| Package | Path | Functional Summary | Internal Dependencies |
|---------|------|-------------------|----------------------|
| `@agent/api-client` | `core/api-client` | ✅ OpenCode REST/SSE SDK, type-safe API calls | none |
| `@agent/server-manager` | `core/server-manager` | ✅ Sidecar lifecycle: spawn, health check, auto-restart (local only) | `@agent/api-client` |
| `@agent/connector` | `core/connector` | ✅ **② 控制+事件统一层（ADR-030）**：`AgentBackend` 可插拔后端（OpenCodeBackend/ACPBackend）+ capabilities 声明门控 + `BindingStore` 会话↔agent 绑定（sidecar 持久化 hydration）+ `sse-transport` 三流收敛 + `onSessionCreate` hook 挂载点 | `@agent/api-client` |
| `@agent/orchestrator` | `core/orchestrator` | ✅ **③ 编排层（ADR-031）**：spawn/await/steer/cancel 原语 + 治理护栏 + pipeline DAG（Pipeline=Fan-out 同一执行器）+ delegate（D-2 契约）+ worktree 隔离 + QueueOwner。**只消费 connector 原语，不碰协议细节**；宿主进程 = `@agent/acp-client` | `@agent/api-client`（**仅 `import type`**）, `@agent/connector` |
| `@agent/acp-client` | `agent/acp-client` | ✅ ACP Client Sidecar :4099：spawn 外部 agent（stdio JSON-RPC）+ `turn-shaper` 整形成 opencode SSE 形状 + 权限回环 + 历史持久化；**同时是编排层宿主**（`/orchestration/*` · `/team/*` · `delegate-mcp` shim） | `@agent/api-client`, `@agent/connector`, `@agent/orchestrator` |
| `@agent/client-desktop` | `client/desktop` | ✅ Tauri + React 19 app：全部后端调用经 connector；编排/Team 面经 :4099 HTTP+SSE | `@agent/api-client`, `@agent/connector`, `@agent/server-manager`, `@agent/orchestrator`（**仅 `import type`**，运行时实体在 acp-client） |
| `@agent/channel-gateway` | `channel/gateway` | ✅ IM 渠道网关 :4097（钉钉 Stream / 微信 ilink / 企微 / 飞书）+ Bridge + SessionStore + Hono。⚠️ **只 import `OpenCodeBackend`，未用 `Connector` 派发** ⇒ 渠道会话绑不了 ACP agent、开不了 Team | `@agent/api-client`, `@agent/connector` |
| `@agent/knowledge-sidecar` | `knowledge/sidecar` | ✅ 知识库 sidecar :4098：本地 RAG（FTS5 + BM25/TF-IDF + RRF）+ IMA adapter + MCP bridge。经 MCP 暴露给 agent，**不在 connector 控制链路上** | none |
| `@agent/ui` | `core/ui` | 🔲 React component library（当前组件仍在 `desktop/src/components`） | — |
| `@agent/workspace` | `core/workspace` | 🔲 `~/.ultrawork/` identity/soul/memory/history 管理（工作区切换现由 `x-opencode-directory` header 实现） | — |
| `@agent/notifier` | `core/notifier` | 🔲 出站通知分发（desktop / IM / file） | — |
| `@agent/proactive-heartbeat` | `proactive/heartbeat` | 🔲 周期性进度摘要 + server watchdog | — |
| `@agent/proactive-cron` | `proactive/cron` | 🔲 定时 LLM 任务 + HTTP API | — |

### Workspace Configuration

```jsonc
// package.json (root)
{
  "name": "agent-monorepo",
  "private": true,
  "workspaces": [
    "packages/core/*",
    "packages/client/*",
    "packages/channel/*",
    "packages/proactive/*"
  ]
}
```

## Data Flow

![Phase 1 Data Flow](images/architecture-phase1-dataflow.png)

> Desktop 自阶段2 起经 **`@agent/connector`** 发起会话流（prompt/cancel/history/subscribe 按会话绑定派发；backend-specific REST 仍经 `useApi()` 取 connector 持有的 ApiClient）。下面是**已实现的 IM 渠道数据流**。

### IM Channels Flow (DingTalk) ✅ 已实现

```
Gateway startup (index.ts)
  -> new ChannelManager() + new Bridge()
  -> manager.registerFactory("dingtalk", createDingTalkAdapter)
  -> manager.setMessageHandler(bridge.handleMessage)
  -> manager.init()  // 从 ~/.ultrawork/channels.json 加载配置，autoConnect 自动连接
  -> Bun.serve(:4097)

User sends message in DingTalk (IM)
  -> dingtalk-stream WebSocket (Stream Mode, no public IP needed)
    -> DingTalkAdapter.handleRobotMessage()
      -> ACK immediately (prevent server retry)
      -> Parse RobotMessage → IncomingMessage
      -> Route: single chat → senderId / group → "group:{conversationId}"
    -> Bridge.handleMessage(msg)
      -> enqueue(chatId, ...) — sequential queue per chat
      -> getBackend(workspaceDir) — per-workspace OpenCodeBackend（经 @agent/connector；REST 仍是 ApiClient）
      -> sessionMap: find/create OpenCode session for chatId
      -> ensureSSE(workspaceDir) — per-workspace SSE connection (exponential backoff reconnect)
      -> ensurePolling() — permission/question poll backup (3s interval)
      -> client.promptAsync(sessionId, text)
        -> SSE events accumulate text in textParts Map
        -> session.status: idle → flushAndReply()
          -> Merge textParts, truncate to 20KB (DingTalk limit)
          -> msg.reply(content)
            -> DingTalkAdapter.replyViaWebhook() (sessionWebhook, 30min TTL)
              -> If webhook expired → fallback sendMessage() (REST API + access_token)
                -> User sees response

If permission requested (via SSE or poll):
  -> Bridge auto-approves with "once" (no interactive card — IM 用户无法交互审批)
If question asked:
  -> Bridge auto-rejects (IM 场景不支持交互式问答)

Note: 文档原设计的 interactive card 权限交互和 renderer 格式化尚未实现。
      当前直接发送 markdown，由钉钉客户端渲染。
```

### IM Channels Flow (Feishu / Slack) 🔲 规划中

Feishu 和 Slack adapter 尚未实现，预留了 `adapters/` 目录结构。

## Agent Workspace

`~/.ultrawork/` 是一个**统一的用户级目录**（非按项目），承载 Ultrawork 各模块的运行时数据。**当前已实现的部分**是该目录下的配置与数据存储（Channel Gateway 配置、知识库 DB、sidecar 副本、Browser MCP 运行时、默认工作区等，见下表 ✅ 项）。

> 🔲 文档原设想的「agent 身份/人格/记忆跨会话持久化」（IDENTITY.md / SOUL.md / MEMORY.md / HISTORY.md 及读写生命周期）**尚未实现**，设计草案见 [Part II · Agent Workspace 持久化](#规划agent-workspace-持久化identity--soul--memory--history)。

### ~/.ultrawork/ 目录布局（现状）

```
~/.ultrawork/                          # User's home directory
├── channels.json                      #   ✅ Channel Gateway 配置持久化 (mutex 保护)
├── session-map.json                   #   ✅ 钉钉/微信 chatId → sessionId 映射
├── node/                              #   ✅ 内嵌 Node.js v22 (Browser MCP 运行时)
├── mcp/                               #   ✅ Browser MCP 安装目录
│   ├── playwright/                    #     Playwright MCP server
│   └── chrome-devtools/               #     Chrome DevTools MCP server
├── sidecars/                          #   ✅ 启动期复制的 sidecar 副本（ADR-028 Option C）
│   ├── knowledge-sidecar              #     从 .app/Contents/MacOS/ 复制；MCP 路径稳定
│   └── .knowledge-sidecar.source      #     幂等 marker（源端 size:mtime-ns）
├── knowledge/                         #   ✅ 知识库 SQLite + FTS5 数据（ADR-026）
│   └── kb.db
├── workspace/                         #   ✅ 默认工作区目录（ensure_default_workspace）
├── chrome-profile/                    #   ✅ Browser MCP Chrome user-data-dir
├── config.json                        #   🔲 Global settings, version info
├── IDENTITY.md                        #   🔲 Who the agent is (factual identity)
├── SOUL.md                            #   🔲 How the agent behaves (personality & style)
├── MEMORY.md                          #   🔲 Long-term factual memory (with dedup)
├── HISTORY.md                         #   🔲 Chronological event log (rotated)
├── credentials/                       #   🔲 API keys, tokens (gitignored)
└── cache/                             #   🔲 Session cache, history archives
    └── HISTORY.2026-02-01.md          #   Archived history (rotated)

~/.config/ultrawork/                   # XDG config（与 OpenCode CLI 隔离，ADR-020）
├── opencode.json                      #   ✅ MCP 全局配置（写入原子 + Mutex 串行，ADR-028）
└── sidecar-auth.json                  #   ✅ Sidecar 凭证（首启随机 32B hex，0600，ADR-028）

~/.local/share/ultrawork/              # XDG data
├── auth.json                          #   ✅ Provider API keys（OpenCode 管理，0600）
└── opencode*.db*                      #   ✅ OpenCode SQLite (sessions, messages)
```

> **注**: ✅ 标记的文件/目录已在实现中使用，🔲 标记的属于 @agent/workspace 规划，尚未实现。
> Sidecar 副本机制：`.app/Contents/MacOS/<name>` 是源（DMG 自带），启动期 `ensure_sidecar_copies` 复制到 `~/.ultrawork/sidecars/<name>`，MCP 注册的路径指向用户级副本。详见 [ADR-028](./decisions/028-release-readiness-hardening.md)。

### Why Unified User-Level Directory?

The Desktop Agent is a **personal assistant** tied to the user, not to specific projects:

1. **One user = one identity** - The agent's personality doesn't change per project
2. **Unified memory** - Facts learned in project A should be available when working on project B
3. **Simpler UX** - No confusion about "which directory am I reading from"
4. **Works with IM channels** - DingTalk/Feishu messages aren't project-bound

## Key OpenCode Server APIs

A conversation client needs approximately 8 endpoints:

| Endpoint              | Purpose                          |
|-----------------------|----------------------------------|
| `session.create`      | Create a new session             |
| `session.prompt`      | Send message (returns SSE stream)|
| `session.messages`    | Get message history              |
| `session.list`        | List sessions                    |
| `session.abort`       | Abort current generation         |
| `permission.reply`    | Respond to permission request    |
| `question.reply`      | Answer agent question            |
| `event.subscribe`     | Subscribe to SSE event stream    |

Full API spec available at `http://localhost:4096/doc` when server is running.

## Build Pipeline

```jsonc
// turbo.json
{
  "pipeline": {
    "build:opencode": {},
    "build": {
      "dependsOn": ["^build"],
      "outputs": ["dist/**"]
    },
    "dev": {
      "dependsOn": ["build:opencode"],
      "persistent": true
    }
  }
}
```

```jsonc
// package.json (root)
{
  "workspaces": ["packages/*"],
  "scripts": {
    "build:opencode": "bun run scripts/build-opencode.ts",
    "dev:desktop": "turbo run dev --filter=desktop",
    "dev:gateway": "turbo run dev --filter=channel-gateway",
    "build": "bun run build:opencode && turbo run build",
    "update:opencode": "cd vendor/opencode && git pull origin dev && cd ../.. && bun run build:opencode"
  }
}
```

## Updating OpenCode

```bash
# 1. Pull latest
cd vendor/opencode && git fetch origin dev && git checkout dev && git pull

# 2. Rebuild binary
cd ../.. && bun run build:opencode

# 3. Regenerate types if API changed
curl http://localhost:4096/doc > packages/api-client/openapi.json
bunx openapi-typescript packages/api-client/openapi.json -o packages/api-client/src/types.ts

# 4. Verify compatibility
turbo run test
```

## Deployment Topology

### Local Development

```
localhost:4096  ->  OpenCode Server
localhost:4097  ->  Channel Gateway (optional)
Desktop App     ->  Tauri (embedded sidecar on random port)
```

### Production

```
+-------------------------------------------------------------------------+
|  Employee Desktop                        |  Shared Server (Team)        |
|  +-------------------+                   |  +------------------------+  |
|  |  Desktop App      |                   |  |  OpenCode Server       |  |
|  |  +-------------+  |                   |  +------------------------+  |
|  |  |OpenCode     |  |                   |            ^                 |
|  |  |Server       |  |                   |            |                 |
|  |  +-------------+  |                   |  +------------------------+  |
|  +-------------------+                   |  |  Channel Gateway       |  |
|                                          |  +------------------------+  |
|                                          |            ^                 |
|                                          |            | webhooks        |
|                                          |  +--------+--------+         |
|                                          |  | DingTalk/Feishu |         |
|                                          |  +-----------------+         |
+-------------------------------------------------------------------------+
```

## Error Handling & Resilience

### OpenCode Server Crash Recovery

```
server-manager monitors OpenCode Server health:

Normal operation:
  server-manager -> health check every 5s -> OpenCode Server
                                                  |
                                                  v
                                              200 OK

Crash detected:
  server-manager -> health check fails (3 consecutive)
                          |
                          v
                    Log error + emit event
                          |
                          v
                    Restart OpenCode binary
                          |
                          v
                    Wait for health check pass
                          |
                          v
                    Notify UI: "Agent restarted"
```

### LLM Provider Failures

| Failure Type | Handling Strategy |
|--------------|-------------------|
| Rate limiting (429) | Exponential backoff, queue requests |
| Server error (5xx) | Retry with backoff, up to 3 times |
| Timeout | Retry once, then fail with user message |
| Invalid API key | Surface error to UI, prompt for reconfiguration |

### Reconnection Strategy

```typescript
const reconnectConfig = {
  initialDelay: 1000,        // 1 second
  maxDelay: 60000,           // 1 minute max
  multiplier: 2,             // exponential backoff
  jitter: 0.1,               // 10% randomization
}
```

## Configuration Management

### Configuration Hierarchy

```
Priority (highest to lowest):

1. Environment variables         (runtime override)
2. CLI arguments                 (per-invocation)
3. Project config (.agent.json)  (per-project)
4. User config (~/.config/agent) (per-user)
5. System defaults               (built-in)
```

### Environment Variables

```bash
# OpenCode Server
OPENCODE_PORT=4096
OPENCODE_HOST=127.0.0.1
OPENCODE_SERVER_PASSWORD=auto    # "auto" generates random password

# LLM Providers (fallback if not in secure storage)
ANTHROPIC_API_KEY=sk-ant-...
OPENAI_API_KEY=sk-...

# Feature flags
TELEMETRY_ENABLED=false

# Logging
LOG_LEVEL=info                   # debug, info, warn, error
```

### Desktop Credential Storage

```typescript
// Tauri secure storage (uses OS keychain)
// macOS: Keychain
// Windows: Credential Manager
// Linux: Secret Service API (libsecret)

import { Store } from "tauri-plugin-store-api"

const secureStore = new Store(".credentials.dat")

async function saveLLMApiKey(provider: string, key: string) {
  await secureStore.set(`llm.${provider}.apiKey`, key)
  await secureStore.save()
}
```

## Technology Stack

| Layer               | 设计 | 实际采用 |
|---------------------|------|---------|
| Runtime             | Bun | ✅ Bun |
| Build               | Turborepo | ✅ Turborepo |
| UI Framework        | SolidJS | ✅ **React 19** (变更) |
| Desktop Shell       | Tauri (Rust) | ✅ Tauri 2 (Rust) |
| Gateway Server      | Hono (on Bun) | 🔲 未实现 |
| OpenCode Server     | Bun (compiled binary) | ✅ Go (compiled binary) |
| Styling             | TBD (Tailwind / Vanilla Extract) | ✅ **Tailwind CSS 4 + shadcn/ui** |
| Routing             | - | ✅ react-router-dom v7 |
| Bundler             | - | ✅ Vite 7 |

## Feature Summary (Phase 1)

### Desktop Client Features

| Feature                        | 状态 | Description                                           |
|--------------------------------|------|-------------------------------------------------------|
| Chat UI                        | ✅ | Real-time SSE streaming, markdown rendering, 7 种 Part 类型 |
| Session Management             | ✅ | Create, list, delete sessions, 按日期分组, 活跃状态追踪 |
| Permission Dialogs             | ✅ | Permission Dock + Question Dock (单选/多选) |
| File Diff Viewing              | ✅ | ArtifactPreview 50/50 split-screen (code/md/image/diff) |
| Model Management               | ✅ | ModelDialog + ModelSelector + prompt_async model override |
| MCP Management                 | ✅ | MCP Panel + useMCPServers hook + opencode.json 持久化（已从 localStorage 迁移） |
| Skills Panel                   | ✅ | 按来源分组 + 点击填入 + 管理入口 |
| Workspace Directory            | ✅ | WorkspaceSelector + x-opencode-directory header |
| Settings                       | ✅ | 通用/模型/远程服务/技能管理/关于/帮助/主题/语言 |
| i18n                           | ✅ | 中英双语 |
| Browser MCP                    | ✅ | 内嵌 Node.js v22 + Playwright MCP 默认 + DevTools 可选（~/.ultrawork/node/ + mcp/） |
| Brand Logo                     | ✅ | 棱镜 SVG 设计 + 全平台图标 + in-app Logo 组件 |
| Built-in Command Visibility    | ✅ | /init, /review 对普通用户隐藏 |
| Credential Storage             | 🔲 | Secure OS keychain integration (当前用 OpenCode 内置 auth) |
| Workspace (~/.ultrawork/)      | 🔲 | Project-bound agent workspace configuration |

### Channel Gateway Features

| Feature                        | 状态 | Description                                           |
|--------------------------------|------|-------------------------------------------------------|
| DingTalk Integration           | ✅ | dingtalk-stream WebSocket Stream Mode, sessionWebhook reply + REST API fallback |
| Feishu Integration             | 🔲 | Bot webhook, outgoing messages, interactive cards     |
| Slack Integration              | 🔲 | Bot webhook, outgoing messages, blocks                |
| Session Pool (chatId→session)  | ✅ | Bridge.sessionMap 内存映射 + sequential queue per chat（未持久化，重启后新建 session） |
| Stream Buffering               | ✅ | Bridge.textParts 按 partID 累积 + idle flush + 3min timeout fallback |
| Config Persistence             | ✅ | ~/.ultrawork/channels.json + mutex 防竞态 + 重启自动恢复 autoConnect |
| Gateway HTTP API               | ✅ | Hono 6 端点: CRUD + connect/disconnect + health (CORS 仅限 Tauri/dev) |
| Permission Auto-handling       | ✅ | SSE + poll 双通道，自动批准 "once" + 自动拒绝 question |
| Message Adaptation             | 🔲 | 当前直接发 markdown，未做平台特定格式化 |
| Interactive Cards              | 🔲 | Permission/question 交互卡片（当前自动处理，不发卡片） |

### Knowledge Base Features (ADR-026)

| Feature                        | 状态 | Description                                           |
|--------------------------------|------|-------------------------------------------------------|
| Knowledge Sidecar (:4098)      | ✅ | 独立 sidecar 进程 (bun build --compile)，Hono HTTP API + MCP stdio bridge |
| 本地文件夹 RAG                  | ✅ | md/txt/代码 50+ 格式，TF-IDF embedding，FTS5 BM25 全文检索 |
| 混合检索 (BM25+向量+RRF)        | ✅ | 关键词 + 语义 + RRF 融合排序，AI 通过 MCP tool 自主调用 |
| Parent-Child 双层分块           | ✅ | 父块 ~60 行（LLM 上下文）+ 子块 ~12 行（精确匹配） |
| 文档解析 (PDF/docx/xlsx/pptx) | ✅ | 纯 TS 库（unpdf/mammoth/xlsx/jszip），零外部依赖 |
| SSE 索引进度                    | ✅ | 异步索引 + EventSource 实时进度条 + 当前文件名 |
| 文件监听                        | ✅ | fs.watch recursive + 双层 debounce → 自动增量重索引 |
| Settings Knowledge Tab          | ✅ | 添加/移除/重建索引 + 索引进度 UI |
| 第三方平台 Adapter (IMA)         | ✅ | KnowledgeAdapter 接口 + IMA 适配器 + 凭证配置向导 + 测试连接 + 跨源搜索 |
| 统一 ID-based API                | ✅ | knowledge_sources 表 + Schema v3 迁移 + 向后兼容 folderPath 路由 |
| Filter Chips 知识源分类          | ✅ | 全部/本地文件夹/第三方平台/自定义 API 筛选 |
| ONNX 神经 Embedding             | 🔲 | bun compile 兼容性待解决，当前 TF-IDF 可接受 |
| @知识库名 显式触发               | 🔲 | 输入框 @ 菜单选择知识源 |
| Sidebar Knowledge Panel         | 🔲 | 知识源开关 / 手动搜索 / 最近引用 |

### Agent Workspace Features 🔲 全部规划中

| Feature                        | Description                                           |
|--------------------------------|-------------------------------------------------------|
| ~/.ultrawork/ Directory        | Unified user-level workspace for agent state          |
| IDENTITY.md                    | Factual agent identity (name, role, skills)           |
| SOUL.md                        | Agent personality and communication style             |
| MEMORY.md                      | Long-term factual memory with line-level dedup        |
| HISTORY.md                     | Chronological event log with rotation (size/date)     |
| opencode/ Config               | Auto-scaffold OpenCode config on workspace init       |
| Session Context Injection      | Auto-assemble identity + personality + memory         |
| Post-session Fact Extraction   | Extract and deduplicate learnings after each session  |

### Proactive Services Features 🔲 全部规划中

| Feature                        | Description                                           |
|--------------------------------|-------------------------------------------------------|
| Heartbeat Service              | Periodic LLM-powered progress summary                 |
| HEARTBEAT.md Output            | Git-friendly, human-readable status file              |
| Cron Service + HTTP API        | REST API for job CRUD                                 |
| Cron MCP Tools                 | MCP tool definitions enabling cron management via LLM |
| Cron Expression Support        | Standard 5-field cron, interval, and fixed-time       |
| Built-in Job Templates         | Dependency check, code review, test health, reports   |
| Desktop Notifications          | Tauri system notifications for notable events         |
| IM Channel Notifications       | Push to DingTalk/Feishu/Slack via webhooks            |
| Token Budget Control           | Per-day budget cap with pause-on-exceed               |

## Development Priority

### Core Infrastructure (P0)

| Feature                              | Complexity |
|--------------------------------------|------------|
| api-client SDK                       | Low        |
| server-manager + sidecar spawn       | Medium     |
| connector (local + remote mode)      | Medium     |
| ui basic components                  | Medium     |
| Desktop app shell (Tauri)            | Medium     |
| workspace: .agent/ init + SOUL.md    | Low        |

### Agent Workspace (P1)

| Feature                              | Complexity |
|--------------------------------------|------------|
| .agent/ directory init + structure   | Low        |
| .opencode/ config scaffolding        | Low        |
| IDENTITY.md reading + prompt inject  | Low        |
| SOUL.md reading + prompt injection   | Low        |
| MEMORY.md read/write + dedup         | Medium     |
| HISTORY.md append + rotation         | Low        |
| Post-session fact extraction (LLM)   | Medium     |
| Memory consolidation cron job        | Medium     |

### Channel Gateway (P1)

| Feature                              | Complexity | 状态 |
|--------------------------------------|------------|------|
| Gateway HTTP server + health check   | Low        | ✅ |
| DingTalk adapter                     | Medium     | ✅ |
| Session pool management (Bridge)     | Medium     | ✅ |
| Stream buffering                     | Medium     | ✅ |
| Config persistence + auto-reconnect  | Low        | ✅ |
| Feishu adapter                       | Medium     | 🔲 |
| Slack adapter                        | Medium     | 🔲 |
| Interactive card renderer            | Medium     | 🔲 |
| Markdown format adaptation           | Low        | 🔲 |

### Proactive Services (P2)

| Feature                              | Complexity |
|--------------------------------------|------------|
| Heartbeat Service (core loop + writer)| Low       |
| LLM-powered session analysis         | Medium     |
| Cron scheduler engine                | Medium     |
| Cron HTTP API server                 | Medium     |
| Cron job executor (session + LLM)    | Medium     |
| @agent/notifier core + desktop target| Medium     |
| Built-in job templates               | Low        |
| Token budget management              | Medium     |

## Design Decisions

### Why Server-Only mode?

OpenCode's architecture is client/server by design. The server contains all agent logic, LLM provider abstraction, tool execution, and MCP support. By only consuming the server API, we get:

- Full agent capabilities without reimplementation
- Automatic benefit from OpenCode's ongoing development
- Freedom to build any UI on any framework
- Clean separation of concerns

### Why Git submodule (not fork)?

- Easy to pull upstream updates: `git pull origin dev`
- No merge conflicts with our code (it's in `vendor/`, we never modify it)
- Binary output is the contract boundary, not source code

### Why ~/.ultrawork/ directory (not per-project .agent/)?

The Desktop Agent is a **personal assistant** tied to the user, not to specific projects:

- **One user = one identity** - The agent's personality doesn't change per project
- **Unified memory** - Facts learned in project A should be available when working on project B
- **Simpler UX** - No confusion about "which directory am I reading from"
- **Works with IM channels** - DingTalk/Feishu messages aren't project-bound
- **Single location** - Easy to backup, reset, or migrate agent state

### Why scaffold opencode/ config?

- Out-of-box experience: users get a working agent setup immediately

### Why workspace context injection via @agent/connector (not per-consumer)?

Four options were considered for how workspace context (identity, soul, memory, history) reaches LLM sessions across all consumers:

| Option | Approach | Rejected Because |
|--------|----------|------------------|
| A. Library + per-consumer | Each consumer imports workspace, loads context independently | Duplicated logic; remote consumers (Channel Gateway) can't access local files |
| B. Workspace HTTP service | Workspace becomes a resident process with REST API | Adds process to manage; overkill for file reads |
| C. OpenCode extension | Modify OpenCode to natively load workspace files | Couples to upstream; OpenCode is a vendor dependency |
| **D. Connector integration** | Connector intercepts session lifecycle, injects workspace context transparently | **Chosen** |

Option D (connector integration) was chosen because:

- **Zero per-consumer logic** -- consumers create sessions via connector as before; workspace context is injected transparently
- **Works for remote mode** -- connector on the server side loads workspace locally, remote consumers (Channel Gateway) benefit without file access
- **Workspace stays a library** -- no new process, no new HTTP API, no operational complexity
- **Single integration point** -- context injection and fact extraction logic lives in one place, not scattered across Desktop, Gateway, heartbeat, and cron
- **Post-session hooks are centralized** -- fact extraction and memory/history append happen in connector's `onSessionEnd`, regardless of which consumer triggered the session
- Enables the client UI to manage OpenCode settings by writing to a known location

### Why separate IDENTITY.md and SOUL.md?

- IDENTITY is **factual** (name, role, skills) -- stable, rarely changes
- SOUL is **behavioral** (personality, communication style) -- tunable per-project
- Clean separation allows mixing different identities with different personalities

### Why SolidJS?（历史设想 → 实际采用 React 19）

> ⚠️ **此为早期设想，最终未采用。实际实现为 React 19**（生态成熟、shadcn/ui + Radix 组件可用、团队熟悉度高）。下列为当初倾向 SolidJS 的考量，保留作决策记录。

- Consistent with OpenCode's existing `packages/app`
- Fine-grained reactivity model suits real-time SSE streaming
- Smaller bundle size than React

## Phase 2 Roadmap (Not in Scope)

The following features are planned for Phase 2:

- **Control Plane**: Centralized enterprise management, policies, metrics
- **Context Awareness**: Environment sensing, browser extension, proactive suggestions
- **Web/Mobile Clients**: Lightweight browser and mobile clients
- **Session Coordination Hub**: Cross-surface session continuity and identity federation
- **Workspace Central Registry**: N:1 workspace-to-project mapping

---

# Part II · 规划中（未实现 · 设计草案）

> 以下内容为 **设计草案，尚未实现**（原散落在 Part I 各处，现统一收拢）。AI 阅读现状时可跳过本部分；实现这些模块时再参考。
> 更宏观的远期愿景（多端、企业管理、Control Plane、跨端协同）见 [`architecture-full.md`](./archive/architecture-full.md)。

## 规划：连接抽象 @agent/connector

> ✅ 已按 [ADR-030](./decisions/030-agent-connector-control-layer.md) 落地（阶段2，2026-06-11），实现与本草案有出入（补 SSE/ACP backend/capabilities，去掉记忆注入耦合）——以 ADR-030 与代码为准；下文仅作历史设计留档。
>
> ⚠️ **本草案已被 [ADR-030](./decisions/030-agent-connector-control-layer.md) 取代/细化**（2026-06-08；06-09 D-8 再泛化）。ADR-030 修正了本草案两处缺陷——① 漏了 SSE 统一（本草案误以为 `api-client.events.subscribe()` 存在）、② 未含 ACP backend（本草案早于 ACP/ADR-027）——并把 connector 重定义为「后端无关的控制 + 事件统一层 + **开放可插拔 backend 类**」：D-8 按「协议族（`acp-stdio` / `product-native`〔HTTP+SSE 或 WebSocket〕 / `acp-remote`）× adapter」建模，**非「local/remote OpenCode」两连接**。**以 ADR-030 + [agent-os-target-architecture.md](./agent-os-target-architecture.md) 为准**；下方草案保留作历史参考。

### Connection Establishment (via @agent/connector)

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        Connection Flow (Local Mode)                      │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                          │
│  createConnector({ mode: "local" })                                     │
│       │                                                                  │
│       ├──► server-manager.spawn()     → Start OpenCode binary           │
│       │         │                                                        │
│       │         └──► health.waitReady()  → Wait for server ready        │
│       │                                                                  │
│       └──► api-client.create(localUrl)  → Create SDK instance           │
│                 │                                                        │
│                 └──► Return Connection { client, status, ... }          │
│                                                                          │
└─────────────────────────────────────────────────────────────────────────┘
```

### Connector API

```typescript
// @agent/connector/src/types.ts

interface ConnectionConfig {
  mode: "local" | "remote"
  
  // Local mode options (Desktop)
  local?: {
    binary?: string           // Path to opencode binary (default: auto-detect)
    workingDir?: string       // Project directory (default: cwd)
    port?: number             // Server port (default: auto-assign)
    autoRestart?: boolean     // Restart on crash (default: true)
  }
  
  // Remote mode options (Channel Gateway)
  remote?: {
    baseUrl: string           // e.g., "https://agent.company.com"
    apiKey?: string           // API key authentication
    jwt?: string              // JWT token authentication
    timeout?: number          // Connection timeout (default: 30000ms)
  }
  
  // Common options
  healthCheckInterval?: number  // Health check interval (default: 5000ms)
  reconnect?: {
    enabled: boolean          // Auto-reconnect on disconnect (default: true)
    maxRetries?: number       // Max retry attempts (default: Infinity)
    backoff?: "linear" | "exponential"  // Backoff strategy (default: exponential)
  }
}

interface Connection {
  readonly client: ApiClient           // OpenCode API client
  readonly status: ConnectionStatus    // Current connection status
  readonly mode: "local" | "remote"    // Active connection mode
  
  connect(): Promise<void>             // Establish connection
  disconnect(): Promise<void>          // Close connection
  reconnect(): Promise<void>           // Force reconnection
  
  onStatusChange(cb: (status: ConnectionStatus) => void): () => void
  onError(cb: (error: ConnectionError) => void): () => void
}

type ConnectionStatus = 
  | { state: "disconnected" }
  | { state: "connecting" }
  | { state: "connected"; serverVersion: string }
  | { state: "reconnecting"; attempt: number }
  | { state: "error"; error: ConnectionError }
```

### Connection Mode by Client

| Client | Default Mode | Notes |
|--------|-------------|-------|
| Desktop | `local` | Spawns OpenCode as sidecar |
| Channel Gateway | `remote` | Connects to shared/deployed server |

### Connector Usage Example

```typescript
// Desktop App - Local mode
const conn = createConnector({
  mode: "local",
  local: {
    workingDir: "/path/to/project",
    autoRestart: true
  }
})
await conn.connect()

// Use API after connection
const session = await conn.client.sessionCreate()
await conn.client.sessionPrompt(session.id, { ... })
```

### Desktop Client Flow

```
App startup
  -> createConnector({ mode: "local" })
    -> conn.connect()
      -> Connection established
  -> Load workspace context

User input
  -> conn.client.sessionPrompt(sessionId)
    -> OpenCode Server
      -> SSE Stream response
        -> api-client.events.subscribe()
          -> ui renders chunks in real time

If permission requested:
  -> ui/permission dialog
    -> api-client.permissionReply()

Session end
  -> workspace.extractFacts(session.messages)
    -> workspace.appendMemory(newFacts)
    -> workspace.appendHistory(sessionSummary)
```


## 规划：Agent Workspace 持久化（IDENTITY / SOUL / MEMORY / HISTORY）

> 🔲 未实现。`~/.ultrawork/` 目录已存在并被 Gateway/Knowledge 等使用（见 Part I「~/.ultrawork/ 目录布局（现状）」），但下列 agent 身份/人格/记忆持久化文件与读写生命周期尚属设计草案。

### Workspace Initialization

On first application launch:

```
Desktop app starts
  |
  v
@agent/workspace checks ~/.ultrawork/
  |
  v
Does ~/.ultrawork/ exist?
  |
  ├── No  -> Full initialization:
  │         1. Create ~/.ultrawork/ directory
  │         2. Create config.json with version info
  │         3. Create IDENTITY.md with default template
  │         4. Create SOUL.md with default template
  │         5. Create MEMORY.md and HISTORY.md with headers
  │         6. Create cache/, credentials/, opencode/ subdirectories
  │         7. Create opencode/config.json with defaults
  │
  └── Yes -> Verify structure integrity, create missing files with defaults
  |
  v
Workspace ready. Load context for session.
```

### File Specifications

#### IDENTITY.md -- Agent Identity (Factual)

Defines **who** the agent is -- factual, stable attributes.

```markdown
# Identity

## Profile
- **Name**: Atlas
- **Role**: Senior full-stack engineer
- **Team**: Platform Engineering

## Expertise
- **Primary Languages**: TypeScript, Rust, Go
- **Frameworks**: SolidJS, Hono, Tauri
- **Domains**: Real-time systems, API design, database optimization
```

#### SOUL.md -- Agent Personality & Style

Defines **how** the agent behaves -- personality traits, communication style.

```markdown
# Soul

## Personality
- Concise and direct; avoid unnecessary preamble
- Prefer working code over lengthy explanations
- Challenge assumptions when you spot design flaws

## Communication Style
- Use technical terminology without simplification
- When suggesting changes, show diffs not descriptions
- Ask clarifying questions before making large refactors

## Work Approach
- Read existing code before proposing changes
- Favor minimal, focused changes over sweeping refactors
- Run tests after every modification

## Boundaries
- Never commit directly to main branch
- Always run tests before declaring a task complete
- Flag security-sensitive changes for human review
```

#### HEARTBEAT.md -- Periodic Status Snapshot

Written by `@agent/proactive-heartbeat` on a schedule.

```markdown
# Heartbeat

> Auto-generated by agent. Do not edit manually.
> Last updated: 2026-03-02T14:30:00Z

## Status: In Progress

## Active Sessions

### feature/auth-flow (session-abc123)
- **State**: Working
- **Summary**: Implementing JWT token refresh. Middleware interceptor done.
- **Recent Tools**: Write(src/auth/refresh.ts), Bash(bun test)
- **Test Results**: 42 passed, 2 failing

## Since Last Heartbeat (14:00 -> 14:30)
- Completed: Auth middleware integration
- In Progress: Token storage layer
- Issues: 2 test failures in expiry edge cases
```

#### MEMORY.md -- Long-term Factual Memory

Distilled knowledge the agent has learned across all projects and sessions.

```markdown
# Memory

> Agent-managed long-term memory. Auto-updated at session end.
> Facts are deduplicated and consolidated periodically.

## Project Facts
- Database: PostgreSQL 15 with row-level security enabled
- CI requires Node 20 (not 22); see .github/workflows/ci.yml
- The `utils/` directory is deprecated; use `lib/` for new utilities

## User Preferences
- Prefers functional style over class-based components
- Wants explicit error types, not string error messages

## Codebase Patterns
- All API routes follow the pattern: src/api/v1/<resource>/route.ts
- Database queries use Drizzle ORM; raw SQL only in migrations

## Gotchas & Pitfalls
- The `session` table has a unique constraint on (user_id, slug)
- File watcher in dev mode triggers double rebuilds; debounce with 200ms delay
```

#### HISTORY.md -- Chronological Event Log

A timeline of significant agent actions and discoveries.

```markdown
# History

> Chronological event log. Append-only. Rotated periodically.
> Each entry includes timestamp and summary of actions taken.

## 2026-03-02T14:30:00Z
Auth middleware integration complete
- Implemented JWT refresh token rotation in src/auth/refresh.ts
- 2 tests still failing (edge cases in token expiry)

## 2026-03-02T09:15:00Z
Database migration v4 applied
- Added `refresh_token` column to `sessions` table
```

### Workspace Integration Model

`@agent/workspace` is a **library** (not a service or process). Rather than each consumer independently loading context, workspace context flows through `@agent/connector` as the centralized integration point. All consumers already use `connector` to talk to OpenCode Server, so workspace context injection and fact extraction happen at the connector level.

```
┌──────────────────────────────────────────────────────────────────────────┐
│                  Workspace Context Integration (Option C)                 │
│                                                                           │
│            ┌─────────────┐                                               │
│            │  @agent/     │──── loadContext() ────┐                       │
│            │  workspace   │                       │                       │
│            │  (library)   │◄── appendMemory() ────┤                       │
│            │              │◄── appendHistory() ───┤                       │
│            └──────┬───────┘                       │                       │
│                   │ file I/O (flock)              │                       │
│                   v                               │                       │
│            ~/.ultrawork/                          │                       │
│            ├── IDENTITY.md                        │                       │
│            ├── SOUL.md                  ┌─────────┴──────────┐           │
│            ├── MEMORY.md                │  @agent/connector   │           │
│            └── HISTORY.md               │  (integration hub)  │           │
│                                         │                     │           │
│                                         │  sessionCreate():   │           │
│                                         │   1. loadContext()   │           │
│                                         │   2. inject system   │           │
│                                         │      prompt          │           │
│                                         │                     │           │
│                                         │  onSessionEnd():    │           │
│                                         │   1. extractFacts() │           │
│                                         │   2. appendMemory() │           │
│                                         │   3. appendHistory()│           │
│                                         └──────────┬──────────┘           │
│                                                    │                      │
│                        ┌───────────────────────────┼──────────────┐       │
│                        │                           │              │       │
│                   Desktop App             Channel Gateway   Proactive     │
│                   (local mode)            (remote mode)     Services      │
│                                                                           │
│  Desktop UI also writes directly to workspace files for user settings:   │
│  - Update IDENTITY.md (agent name, role, expertise)                      │
│  - Update SOUL.md (personality, communication style)                     │
│  - Review/edit MEMORY.md (manual curation)                               │
│  These are user-initiated, single-writer, no concurrency concern.        │
└──────────────────────────────────────────────────────────────────────────┘
```

**Why this approach works:**

| Consumer | Connector Mode | How it gets workspace context |
|----------|---------------|-------------------------------|
| Desktop App | `local` | Connector calls `workspace.loadContext()` locally, injects into session |
| Channel Gateway | `remote` | Connector on server side injects context; gateway gets it via session |
| Heartbeat | `local` | Same connector; context injected into analysis session |
| Cron | `local` | Same connector; context injected into job session |

**Concurrency model:**

- `loadContext()` is read-only, safe for parallel callers
- `appendMemory()` and `appendHistory()` use advisory file locks (`flock`) to serialize writes
- Desktop UI writes (IDENTITY.md, SOUL.md edits) are user-initiated and single-writer by nature
- Heartbeat writes to HEARTBEAT.md exclusively (no other writer)

### Read/Write Lifecycle

```
┌─────────────────────────────────────────────────────────────────┐
│                     Session Lifecycle                             │
├─────────────────────────────────────────────────────────────────┤
│                                                                   │
│  SESSION START (handled by @agent/connector)                     │
│  1. connector intercepts sessionCreate()                         │
│  2. connector calls workspace.loadContext():                     │
│     - Read IDENTITY.md -> agent identity for system prompt       │
│     - Read SOUL.md     -> personality/style for system prompt    │
│     - Read MEMORY.md   -> relevant facts for context             │
│     - Read HISTORY.md  -> recent events for temporal context     │
│  3. connector injects context bundle as system prompt prefix     │
│  4. connector forwards to OpenCode session creation              │
│  5. All consumers (Desktop, Gateway, Proactive) get this         │
│     behavior automatically -- no per-consumer logic needed       │
│                                                                   │
│  DURING SESSION                                                   │
│  6. @agent/proactive-heartbeat may update HEARTBEAT.md           │
│     (independent timer, not tied to session)                     │
│                                                                   │
│  SESSION END (handled by @agent/connector)                       │
│  7. connector detects session completion                         │
│  8. connector calls workspace.extractFacts(session.messages):    │
│     -> LLM extracts new facts, preferences, patterns, gotchas   │
│  9. connector calls workspace.appendMemory(newFacts)             │
│     -> Deduplicates against existing entries (with flock)        │
│  10. connector calls workspace.appendHistory(sessionSummary)     │
│     -> Structured event entry with timestamp (with flock)        │
│                                                                   │
│  PERIODIC (via @agent/proactive-cron)                            │
│  11. Memory consolidation: LLM merges duplicates in MEMORY.md   │
│  12. History rotation: archive on size/date boundary             │
│                                                                   │
│  DESKTOP UI (direct file writes)                                 │
│  13. User edits IDENTITY.md via settings page -> direct write    │
│  14. User edits SOUL.md via settings page -> direct write        │
│  15. User reviews/curates MEMORY.md -> direct write              │
└─────────────────────────────────────────────────────────────────┘
```

### Configuration

```typescript
interface WorkspaceConfig {
  root: string                      // ~/.ultrawork/ path (default: os.homedir()/.ultrawork)

  identity: {
    enabled: boolean                // Include identity in sessions (default: true)
  }

  soul: {
    enabled: boolean                // Inject personality into sessions (default: true)
    maxPromptLength: number         // Truncate if too long (default: 2000 chars)
  }

  memory: {
    enabled: boolean                // Enable memory read/write (default: true)
    extractOnSessionEnd: boolean    // Auto-extract facts after session (default: true)
    maxFileSize: number             // Max MEMORY.md size (default: 100KB)
  }

  history: {
    enabled: boolean                // Enable event logging (default: true)
    rotationPolicy: "monthly" | "weekly" | "size"
    maxSizeBytes: number            // Max size before rotation (default: 1MB)
    maxArchives: number             // Keep N archived history files (default: 6)
  }

  opencode: {
    enabled: boolean                // Scaffold opencode/ config (default: true)
  }
}
```


## Proactive Services Layer

> 🔲 未实现（设计草案）。Heartbeat / Cron 两个后台服务及 `@agent/notifier` 均未落地。

Proactive Services are **independent background services** that autonomously initiate LLM interactions on a schedule.

### Design Principles

1. **Independent Services** - Each proactive service runs as its own process
2. **Token-Cost Aware** - Every scheduled LLM call costs tokens; services provide clear cost visibility
3. **Non-Intrusive** - Results are written to files and/or pushed as notifications
4. **Configurable** - Users control intervals, schedules, notification targets
5. **Resilient** - Gracefully handle OpenCode unavailability

### Heartbeat Service

Independent background service that periodically inspects session state, uses LLM to produce a structured progress summary, and writes it to `.agent/HEARTBEAT.md`.

#### Execution Flow

```
Timer fires (every N minutes, default 30)
  |
  v
Collector: query OpenCode API
  - List active sessions
  - Get recent messages per session
  - Get tool execution history
  |
  v
Analyzer: send collected state to LLM
  - Summarize what was accomplished
  - Identify current task status
  - Flag potential issues
  - Determine notification urgency
  |
  v
Writer: update .agent/HEARTBEAT.md
  - Atomic write (write to temp, rename)
  - Git-friendly format
  |
  v
Notifier: push to configured targets (if notable/urgent)
  - Normal: file only
  - Notable: file + desktop notification
  - Urgent: file + desktop notification (high priority)
```

#### Configuration

```typescript
interface HeartbeatConfig {
  enabled: boolean               // Master switch (default: true)
  interval: number               // Minutes between heartbeats (default: 30)
  output: string                 // Output file path (default: ".agent/HEARTBEAT.md")
  model?: string                 // LLM model for analysis
  notify: NotifyConfig           // Notification configuration
}
```

### Cron Service

Independent background service with HTTP API that manages and executes scheduled LLM-powered tasks.

#### HTTP API

```
POST   /api/jobs          Create a new cron job
GET    /api/jobs          List all jobs (with status)
GET    /api/jobs/:id      Get job details
PUT    /api/jobs/:id      Update job definition
DELETE /api/jobs/:id      Delete a job
POST   /api/jobs/:id/run  Trigger immediate execution
GET    /api/history       List execution history
```

#### Schedule Types

| Type | Format | Example |
|------|--------|---------|
| Cron expression | Standard 5-field cron | `0 9 * * 1-5` (weekdays at 9:00) |
| Interval | Duration string | `2h` (every 2 hours) |
| Fixed time | ISO time | `09:00` (daily at 9:00 local time) |

#### Job Definition

```typescript
interface CronJob {
  id: string
  name: string                     // Human-readable name
  schedule: CronSchedule           // When to execute
  prompt: string                   // The prompt to send to OpenCode
  agent?: string                   // Agent to use (default: "build")
  output: JobOutput                // How to deliver results
  notify?: NotifyConfig            // Notification targets
  enabled: boolean                 // Enable/disable toggle
  maxRetries: number               // Retry on failure (default: 1)
  timeout: number                  // Max execution time in ms
}
```

#### Built-in Job Templates

| Template | Purpose | Default Schedule |
|----------|---------|-----------------|
| `dependency-check` | Scan for outdated/vulnerable dependencies | Weekly (Mon 9:00) |
| `code-review` | Review uncommitted changes for issues | Daily (18:00) |
| `test-health` | Run tests and summarize failures | Every 4 hours |
| `progress-report` | Generate progress summary from git log | Weekly (Fri 17:00) |


## Process Lifecycle Model

> 🔲 未实现（设计草案）。进程注册表 `~/.ultrawork/daemon.json`、detach-on-exit、heartbeat watchdog、auto-idle 等均未落地——当前 Desktop/Gateway 用固定端口（4096/4097），Gateway 为 Tauri sidecar 与桌面端同生同死。

### Overview

The system adopts a **detach-on-exit** strategy: the Desktop App spawns OpenCode Server as a sidecar, but **detaches** it on exit instead of killing it. This allows proactive services (heartbeat, cron) and the Channel Gateway to continue operating after the desktop window is closed. On the next launch, the desktop discovers the existing server and reconnects.

### Process Classification

| Process | Lifecycle | Managed By |
|---------|-----------|------------|
| Desktop App (Tauri) | **Ephemeral** -- starts/stops with user interaction | OS / user |
| OpenCode Server | **Resident** -- survives desktop exit, reattached on next launch | `server-manager` + process registry |
| Heartbeat Service | **Resident** -- independent background process | self-managed, reads process registry |
| Cron Service | **Resident** -- independent background process with HTTP API | self-managed, reads process registry |
| Channel Gateway | **Sidecar** -- Tauri 托管，与桌面端同生同死 | ✅ `server-manager` 管理 (bun build --compile, :4097)。实际为 Tauri sidecar，非独立部署 |

### Process Registry

All managed processes register in `~/.ultrawork/daemon.json`. This is the single source of truth for process discovery. **🔲 尚未实现** — 当前 Desktop 和 Gateway 使用固定端口 (4096/4097)，无进程注册表。

```jsonc
// ~/.ultrawork/daemon.json
{
  "version": 1,
  "opencode": {
    "pid": 12345,
    "port": 4096,
    "password": "auto-generated-secret",
    "workingDir": "/Users/alice/projects/my-app",
    "startedAt": "2026-03-02T10:00:00Z",
    "startedBy": "desktop"           // "desktop" | "cli" | "proactive"
  },
  "heartbeat": {
    "pid": 12350,
    "startedAt": "2026-03-02T10:00:05Z"
  },
  "cron": {
    "pid": 12355,
    "port": 4097,
    "startedAt": "2026-03-02T10:00:05Z"
  }
}
```

File locking: all writes to `daemon.json` use advisory file lock (`flock`) to prevent race conditions between desktop and proactive services.

### Desktop Startup Flow

```
Desktop app launches
  |
  v
server-manager reads ~/.ultrawork/daemon.json
  |
  ├── Entry exists?
  │     |
  │     ├── Yes --> Health check: GET http://127.0.0.1:{port}/global/health
  │     │     |
  │     │     ├── Healthy --> Reuse (reconnect). Done.
  │     │     |
  │     │     └── Unreachable / wrong PID
  │     │           |
  │     │           v
  │     │         Clean stale entry from daemon.json
  │     │           |
  │     │           v
  │     │         (fall through to spawn)
  │     |
  │     └── No entry
  │           |
  v           v
  Spawn new OpenCode Server
    |
    v
  Write { pid, port, password, workingDir, startedAt } to daemon.json
    |
    v
  Wait for health check pass
    |
    v
  Also start heartbeat + cron if not already running (check their PIDs)
    |
    v
  Connection established. Desktop ready.
```

### Desktop Exit Flow

```
User closes desktop window
  |
  v
Desktop exit handler:
  1. Flush any pending workspace writes (MEMORY.md, HISTORY.md)
  2. Do NOT kill OpenCode Server process
  3. Do NOT kill heartbeat/cron processes
  4. Optionally show system tray icon (user preference)
  5. Exit Tauri process
  |
  v
OpenCode Server continues running (detached)
Heartbeat continues on schedule
Cron continues executing jobs
```

User preference controls exit behavior:

| Setting | Behavior |
|---------|----------|
| `exitMode: "background"` (default) | Close window, server stays alive, tray icon shown |
| `exitMode: "minimize"` | Minimize to tray (desktop process stays alive too) |
| `exitMode: "quit"` | Full shutdown: kill server + proactive services + exit |

### Working Directory Switching

OpenCode Server is project-scoped (bound to a working directory). When the user switches projects in the Desktop UI:

```
User switches to project B (currently on project A)
  |
  v
server-manager checks daemon.json
  |
  ├── workingDir == project B? --> Already correct, no action
  |
  └── workingDir == project A
        |
        v
      Gracefully shutdown current OpenCode Server
      (wait for active sessions to drain, timeout 10s)
        |
        v
      Spawn new OpenCode Server with workingDir = project B
        |
        v
      Update daemon.json with new pid, port, workingDir
        |
        v
      Proactive services automatically pick up new server via registry
```

Note: Phase 1 supports **one active OpenCode Server at a time** per user. Multi-project concurrent servers are deferred to Phase 2.

### Crash Recovery (Resident Processes)

With the desktop potentially closed, a separate crash recovery mechanism is needed for the detached server.

**Primary watchdog: Heartbeat Service**

The heartbeat service already polls OpenCode on its interval (default 30 min). It is extended to act as a lightweight watchdog:

```
Heartbeat timer fires
  |
  v
Read daemon.json for OpenCode connection info
  |
  v
Health check: GET http://127.0.0.1:{port}/global/health
  |
  ├── Healthy --> Proceed with normal heartbeat (collect, analyze, write)
  |
  └── Unreachable
        |
        v
      Verify PID is dead (kill -0 {pid})
        |
        ├── Process alive but unresponsive
        │     |
        │     v
        │   Wait 30s, retry health check
        │     |
        │     ├── Recovered --> Continue
        │     └── Still dead --> Force kill PID, then restart
        |
        └── Process dead
              |
              v
            Restart OpenCode Server:
              1. Read workingDir from daemon.json
              2. Spawn new server (same working dir)
              3. Update daemon.json with new PID/port
              4. Write restart event to HEARTBEAT.md
              5. Notify via @agent/notifier (desktop notification if app running, IM if configured)
              |
              v
            If restart fails after 3 attempts:
              1. Write failure to HEARTBEAT.md
              2. Send urgent notification
              3. Stop retry, wait for next heartbeat cycle or desktop launch
```

**Heartbeat self-recovery**: if the heartbeat service itself crashes, the next desktop launch detects its PID is dead (via daemon.json) and restarts it.

**Cron self-recovery**: same pattern -- desktop launch checks cron PID, restarts if dead.

### Clean Shutdown

Full system shutdown can be triggered from:

1. **Desktop UI**: "Quit Agent" menu action (vs "Close Window")
2. **System tray**: "Quit" option
3. **CLI** (future): `ultrawork stop`

Shutdown sequence:

```
Quit signal received
  |
  v
1. Signal cron service to stop (graceful: finish current job, max 30s)
2. Signal heartbeat to stop (graceful: finish current cycle)
3. Signal OpenCode Server to shutdown (graceful: drain sessions, max 10s)
4. Wait for all processes to exit (timeout 15s, then SIGKILL)
5. Remove daemon.json entries (or clear the file)
6. Exit desktop process
```

### Auto-Idle Shutdown

To prevent indefinite resource consumption when the user is away:

```
OpenCode Server tracks last activity timestamp:
  - Last session.prompt call
  - Last heartbeat inspection
  - Last cron job execution

If no activity for N hours (default: 4, configurable):
  1. Heartbeat writes "idle shutdown" event to HEARTBEAT.md
  2. Heartbeat sends notification: "Agent going to sleep due to inactivity"
  3. Heartbeat triggers clean shutdown of OpenCode Server
  4. Proactive services enter standby (stop polling, keep process alive)
  5. Next desktop launch wakes everything up (normal startup flow)
```

### System Tray Integration

When `exitMode: "background"` (default), the desktop shows a system tray icon:

| Tray State | Icon | Tooltip |
|------------|------|---------|
| Server running, desktop open | Green dot | "Agent active" |
| Server running, desktop closed | Gray dot | "Agent running in background" |
| Server crashed / stopped | Red dot | "Agent stopped" |

Tray menu:

```
- Open Desktop          (show/focus main window)
- Current Project: my-app
- Status: Running (2 sessions)
- ---
- Pause Proactive Services
- ---
- Quit Agent             (full shutdown)
```

### Summary: Process Lifecycle State Machine

```
                    ┌──────────────────────────────────────────┐
                    │         Desktop App Launches              │
                    │  server-manager reads daemon.json         │
                    └─────────────────┬────────────────────────┘
                                      │
                          ┌───────────┴───────────┐
                          │                       │
                    Server found?           Not found
                    Health OK?                    │
                          │                       │
                        Yes                 Spawn server
                          │               Write daemon.json
                          │                Start proactive
                          │                       │
                          └───────────┬───────────┘
                                      │
                                      v
                              ┌───────────────┐
                              │   RUNNING      │
                              │ Desktop + Svr  │
                              │ + Proactive    │
                              └───────┬───────┘
                                      │
                              Desktop closes
                              (exitMode: background)
                                      │
                                      v
                              ┌───────────────┐
                              │  BACKGROUND    │◄── Heartbeat acts as watchdog
                              │  Server alive  │    Cron runs on schedule
                              │  No desktop UI │    Auto-idle shutdown timer
                              └───────┬───────┘
                                      │
                         ┌────────────┼────────────┐
                         │            │            │
                   Desktop      Idle timeout   Crash detected
                   re-opens    (4h default)    (heartbeat)
                         │            │            │
                         v            v            v
                      RUNNING    STANDBY      RECOVERY
                                (proactive    (restart or
                                 paused)      notify failure)
```

