# Ultrawork STDD/SDD 项目入口

## 项目目标

Ultrawork 提供桌面 AI Agent 工作环境。用户可在本地工作区与 OpenCode 或外部 Agent 会话，通过 Team 或流水线协同执行任务，并接入消息渠道与知识源。

| 要了解的内容 | 仓库入口 |
| --- | --- |
| 产品定位、功能范围和实现状态 | [产品需求](../requirements.md) |
| 交互设计与原型 | [功能清单](../../design/product/feature-checklist.md) · [桌面原型](../../design/product/prototype/README.md) |
| 系统分层和接口 | [架构](../architecture-phase1.md) · [OpenCode API](../api-reference.md) |
| 已交付行为和对应验收场景 | [现行规格索引](../../specs/README.md) |
| 测试、跨平台约定和合入门禁 | [工程约定](../engineering.md) |
| 讨论与长期决策 | [讨论索引](../discussions/README.md) · [ADR 索引](../decisions/README.md) |

## 桌面定时任务

定时任务创建的两批改进已完成实现和验收，交互规则见[现行规格](../../specs/scheduled-task-creation/spec.md)。[变更记录](../../changes/002-scheduled-tasks/change.md)保留分批决策和交付证据。Windows 和 Linux 的设备级休眠恢复沿用[首版延期验收决定](../../changes/002-scheduled-tasks/verification.md#v0316-发行决定)。

## 首个业务变更

[首个变更草稿](../../changes/001-first-slice/change.md)的业务目标待定。明确目标后，用 [STDD 研发工作流](workflows.md) 补齐范围、场景和实施方案，再进入交付。

[STDD/SDD 接入归档](../../changes/archive/000-stdd-adoption/change.md)记录已交付的协作流程、初始化基线和验收证据。

## 角色入口

| 角色 | 首个变更草稿 |
| --- | --- |
| 产品 | [目标、范围和决策](../../changes/001-first-slice/change.md) · [需求与场景](../../changes/001-first-slice/spec.md) |
| 设计 | [体验设计](../../changes/001-first-slice/ux-design.md) |
| 研发 | [实施方案与任务](../../changes/001-first-slice/tasks.md) |
| 测试 | [验收计划](../../changes/001-first-slice/test-plan.md) · [验收记录](../../changes/001-first-slice/verification.md) |

长期分工见[角色导航](roles.md)，项目约定见[工程约定](../engineering.md)。
