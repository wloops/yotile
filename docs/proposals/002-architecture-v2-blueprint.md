# Yotile Bots 全面架构升级蓝图（V2 North-Star & Roadmap）

> [!NOTE]
> V2 架构蓝图，记录从文件同步和浏览器编排迁移至 SQLite Hub 与受控执行内核的方案。

---

## 1. 背景基线、升级目标与非目标边界

### 1.1 实证基线（截至 2026-12-30）

| 维度 | 当前实证状态 | 核心架构痛点 |
|---|---|---|
| **T3 Code 集成** | [t3code.patch](../../t3code.patch) 改 14 个前端文件 + 81 个 overlay 文件，零改动 T3 server | Room 编排（[roomRuntime.ts](../../overlay/apps/web/src/yotile-bots/roomRuntime.ts#L1256)）与上下文 ACK 绑定在浏览器生命周期；上游每次升基线波及补丁与近 20 个 overlay 文件 |
| **存储与双机同步** | `~/.yotile/bots/` Git 树 + `local.json` + 散落本地 JSON + T3 SQLite 四轨并存 | 近期 14 篇复盘（PM-049~062）高频爆发**异步权限漂移**与**入队/交付/发布撕裂**；`routines.json` 尚无专门冲突合并分支 |
| **领域模型与记忆** | Memory V1 管理项目及 Bot 记忆 | 存量项目需要核对归属、内容和焦点 |
| **自动化引擎** | Web 交互、Room、Routine、Pipeline 与巡检各有入口 | 权限复核、提示词组装和投递回执需要复用 |
| **Bot 编制与路由** | Bot 可按项目或领域配置 | 共用规则和模型配置需要按职责管理 |

### 1.2 升级主轴

- **双层联动**：`yotile-bots` 平台底座重构 × Bot 组织/路由/协作体系同步收口。
- **两大主轴**：**底座解耦减债**（控制面下沉、单一真相源、统一执行内核）+ **向 V2 项目中心演进**（盘活 Memory V1）。
- **硬约束**：北极星架构不背历史包袱，但**落地必须保证 Mac mini / Fedora 双机平滑渐进、Memory V1 资产与日常工作不断流**。

### 1.3 明确 Non-Goals（本次不做什么）

> [!IMPORTANT]
> 以下事项明确划出本次升级范围，防止架构失焦或背负长期维护债：
> 1. **不修改 T3 Code Server 源码 / 不维护 T3 私有 Fork**（保持上游可升级性；未来若 T3 官方提供服务端 Hook/Plugin 再适配）。
> 2. **不自建独立客户端 App**（继续依托 T3 Code Desktop 承接聊天、Diff、审批、终端与多端连接体验）。
> 3. **暂不扩展新的外部 IM / 移动端渠道**（保持现有反馈流水线接口稳定）。
> 4. **彻底废除双向 Git 同步（`sync-git.mjs`）**（不再维护文件级三方合并、watcher 竞态与双机 Git 状态传播）。
> 5. **不在旧 JSON + Git 泥潭上抢建 V2 项目主聊**（严格先止血、先换底、再盖上层，拒绝写两遍）。

---

## 2. 目标系统架构分层图

```mermaid
flowchart TB
  subgraph Web["T3 Code Desktop (薄 Web Overlay 壳)"]
    UI_Side["侧栏三件套: 精简 Bot 列表 / 3-5 置顶项目胶囊 / 顶栏项目切换器"]
    UI_Chat["私聊与项目主聊: 保留 T3 原生输入 + 轻量预检"]
    UI_Room["Room 视图: 仅 POST 发言 + SSE/WS 订阅渲染"]
    UI_Ops["后台运行与告警面板 (只读状态 + 冻结解封操作)"]
  end

  subgraph Hub["Mac mini 常驻权威 Hub Daemon (唯一控制面)"]
    API["Authenticated HTTP/WS Control Plane"]
    Auth["Auth & Scope Guard (快照签发 / 协作者 ACL / 执行前二次复核)"]
    Compiler["Context Compiler (渐进分块 / 世代隔离 / 群交集过滤)"]

    subgraph Kernel["统一受控执行内核 (Controlled Execution Kernel)"]
      Triggers["Trigger Adapters: Cron月度一次性 / Pipeline轮询 / Room编排 / Sleep维护"]
      SM["状态机与回执闭环: 领取 -> 投递 -> 旁路观测ACK -> Fail-Closed冻结"]
    end

    Proj["Disk Materializer (AGENTS.md / CLAUDE.md / .agents/skills)"]
    Backup["Daily Snapshot Worker (SQLite 热备 + 单向只读 Git 推送)"]
    T3Obs_M["T3 CLI Runner + 只读 T3 SQLite 旁路观测器"]
  end

  subgraph Storage["数据抽象层 (Repository Contract)"]
    Repo["Store / Repository 接口 (UUID / UTC / 乐观锁 version)"]
    SQLite["Phase 1: Node 24 node:sqlite WAL + FTS5 + revisions 修订表"]
    CloudDB["Future B: 云托管 Turso libSQL / Postgres Adapter"]
  end

  subgraph Fedora["Fedora 远端从节点 (薄 Host Agent)"]
    F_Agent["Local Agent: 本机 T3 CLI 调度 / 本机路径映射 / 磁盘投影"]
    F_Cache["断网只读降级缓存 (暂停受控写入)"]
    T3Obs_F["本机 T3 CLI + 只读 SQLite 观测"]
  end

  UI_Side & UI_Chat & UI_Room & UI_Ops --> API
  API --> Auth & Compiler & Kernel
  Triggers --> SM
  SM --> Auth
  SM --> Compiler
  SM --> T3Obs_M
  Auth & Compiler & SM & Proj & Backup --> Repo
  Repo --> SQLite
  Repo -. "平滑切换 Adapter" .-> CloudDB
  F_Agent -- "独立 Cloudflared HTTPS/WS 隧道 (可配 Hub URL)" --> API
  F_Agent --> F_Cache
  F_Agent --> T3Obs_F
```

---

## 3. 核心架构决策记录（ADR-001 ~ ADR-007）

### ADR-001：厚 Daemon + 薄 Web 壳，不改 T3 Server
- **决策**：继续零改动 T3 server；将 Room 编排、上下文状态机、受控执行与回执闭环全部下沉到 Daemon，把 Web Overlay 瘦身为纯展示与轻交互薄壳，并大幅收敛 [t3code.patch](../../t3code.patch) 的 14 处侵入点。
- **双路径闭环契约**：
  - **Room 群聊**：发言、选人、自动唤醒、回复提取与等待审批状态 **100% 迁入 Daemon**；浏览器关闭不影响群聊流转。
  - **私聊 / 项目主聊**：保留 T3 原生输入框体验（附件、流式输出、模型切换），前端仅做轻量上下文预检；**交付确认（ACK）与状态机闭环改由 Daemon 旁路监听本机只读 T3 SQLite 运行记录自动完成**，彻底解除对浏览器生命周期的依赖。
- **取舍**：放弃直接改 T3 server 的“绝对零旁路”，换取 T3 上游持续零阻力升级；待 T3 未来提供官方服务端 Hook 时再做无缝替换。

### ADR-002：SQLite（`node:sqlite` + FTS5）为全局唯一权威真相源 + 最小磁盘投影
- **决策**：基于 Node 24.22.1 原生 `node:sqlite`（SQLite 3.54.0 + WAL + FTS5），将 **Bot/Space/Project/协作者/Room/Playbook/Routine/Pipeline 定义、全层级记忆（Pinned / Learned / Decisions / STATE / Daily / 归档）、Skills 内容与版本、以及全部运行态账本**统一迁入单一 SQLite 数据库。
- **最小磁盘投影**：磁盘仅保留外部 Agent 运行时必须直读的物化产物——`AGENTS.md`、`CLAUDE.md`（软链）与 `.agents/skills/*/SKILL.md`；由双机本机 Daemon 按 Hub 版本号自动物化，不再反向解析。
- **配套改造**：`memory-search` 继续走 Daemon API（底层由文件扫描升级为 FTS5 + 语义重排）；7 个 Bot 的 `memory-audit` 技能统一升级为调用 Daemon API，不再直读裸文件。

### ADR-003：先 Mac mini 自托管常驻 Hub，预留平滑演进云托管 DB（A → B）
- **决策**：
  - **阶段 A（当前首选）**：Mac mini 作为唯一常驻权威 Hub，承载 SQLite WAL 主库与唯一调度权；Fedora 运行极薄本地 Agent（仅管本机 T3 CLI、本机工作区路径映射与本机磁盘投影），通过**独立受保护的 Cloudflared HTTPS/WS 隧道 + 强设备凭据鉴权**（不共用 T3 内部端点）直连 Mac mini。断网时 Fedora 退化为本地只读缓存快照并暂停受控写入。
  - **向阶段 B（云托管 Turso/libSQL 或 Postgres）演进的硬契约**：
    1. 所有业务与控制面代码只能调用 `Store / Repository` 接口，**严禁业务层散落 SQLite 私有语法**（FTS5 与事务细节全封在 Storage Adapter 内）；
    2. 全表采用 UUID/ULID 主键、UTC 时间戳与显式 `version` 乐观锁列；
    3. Fedora 与前端通过可配置的 `HubClient(url, deviceCredential)` 通信，未来 Hub 上云或切换内网/Tailscale 只需换配置 URL 与 Storage Adapter。

### ADR-004：彻底退场 `sync-git.mjs` 双向同步，降级为单向只读 Git 灾备
- **决策**：永久删除 `sync-git.mjs` 双向同步、Git 业务合并器、文件 watcher 竞态链路及双机靠 Git 传状态的机制。
- **审计与灾备**：
  - 即时回滚：依赖 SQLite 内部 `revisions` 结构化修订表；
  - 异地灾备与可读审计：Mac mini 每日定时执行一次 **SQLite 原子热备（`.backup`）+ 单向只读 Markdown 快照导出**并单向 `git push` 到操作者配置的私有备份仓。Fedora 永不 `git pull`，Daemon 永不反向读取。

### ADR-005：V2 项目主聊一等模型与侧栏三件套交互
- **决策**：把工作对话从 Bot 归位到 Project，彻底盘活 Memory V1 16 个项目实体。
- **侧栏三件套**（遵循 [vision.md](../vision.md#L12) 不平铺第二套工作区列表的原则）：
  1. **精简 Bot 列表**：保留顶部 Space 筛选；点单项目专员直达其默认项目主聊，点综合统筹 Bot进入综合私聊；
  2. **置顶/最近项目胶囊（3–5 个）**：紧邻 Bots 区或与现有 `WorkspaceTilesSection` 合并，高频项目一键直达；
  3. **会话顶栏项目切换器**：在 `ChatHeader` 与 Bot 卡片快捷菜单提供 `综合私聊 | 项目 A | 项目 B` 一键切换。从项目胶囊或 Bot 入口进入同一项目，**落入同一个项目主聊**。
- **底层映射与换负责人隔离**：
  - 项目主聊按 `(project_id, host_id, owner_bot_id, generation)` 映射到各主机当前活跃的 T3 线程；跨机共享同一份 SQLite 项目记忆；
  - **换负责人强制递增 `generation` 并新开 T3 线程**：新负责人继承项目全部权威记忆与上代交接摘要，但**完全隔离前任的底层 Provider 上下文与前任私聊**（旧世代只读可回看）。

### ADR-006：统一受控执行内核（Controlled Execution Kernel）
- **决策**：将 V1.1 Routine、Feedback Pipeline、Memory Sleep、磁盘维护及 Room 自动流转全部收编为同一执行内核；上层仅保留差异化的 Trigger Adapter。
- **三大硬边界**：
  1. **四类触发器**：Cron（补全月度/工作日）、一次性（`once`）、固定间隔（`interval`）、外部事件轮询（`pipeline`）；
  2. **三级声明式权限作用域**涵盖 `single_project`、`project_set` 和 `space_read`。反馈流水线可使用 V1 项目与资源绑定。
  3. **Fail-Closed 容错（吸收 PM-062 教训）**：触发器运行期间遇撤权/缩权，或 T3 投递回执超时无法确认落盘状态时，**一律冻结任务并推送高可见告警等人工解封**，严禁盲目重试导致重复建单或越权执行。

### ADR-007：显式项目协作与共享规则

按需授予跨项目 `read` 或 `contribute`。移交项目后归档闲置的 Bot。将重复的操作规则集中到领域文档与按需加载的 Playbook，根据任务与验证结果选择模型。

## 4. 逻辑数据模型草案（SQLite Schema 蓝图）

为满足 ADR-003 的 `A → B` 平滑迁移要求，所有表统一使用 `id TEXT PRIMARY KEY`（UUID/ULID）、`version INTEGER NOT NULL`、`created_at / updated_at INTEGER NOT NULL`（UTC epoch ms）：

| 域 | 核心表 | 职责说明 |
|---|---|---|
| **组织与权限** | `spaces`, `bots`, `projects`, `project_members`, `project_resources`, `playbooks`, `skills` | Bot 身份、Space 共享规则、Project 主责与 `read/contribute` 协作者、版本化 Playbook 与 Skills 源码 |
| **会话与项目主聊** | `project_sessions`, `rooms`, `room_members`, `room_messages`, `room_lanes` | `(project_id, host_id, owner_bot_id, generation)` 映射；Room 共享时间线（带严格 `seq` 与幂等去重键） |
| **权威记忆与检索** | `memory_entries`, `memory_fts`（FTS5 虚表）, `revisions` | 统一承载全局/Space/Bot/Project 级 `pinned / learned / decision / state / daily / archive`，支持字段级修订与回滚 |
| **统一执行内核** | `jobs`, `job_runs`, `job_watermarks`, `context_deliveries`, `leases_and_freezes` | Routine/Pipeline/Sleep 定义、声明式作用域、原子领取/回执/幂等索引、Fail-Closed 冻结状态与告警 |
| **主机本机态** | `host_bindings`（按 `host_id` 分区或落从机本机） | 本机 T3 `environmentId/projectId/threadId`、本地工作区实路径映射、投影哈希缓存 |

---

## 5. 分期演进路线与验收门禁（Phase 0 → Phase 3）

> [!TIP]
> 坚持 **“先止血浪费 → 先换底座再盖上层”**。其中 **Phase 1（存储/迁移/同步边界）** 与 **Phase 2（权限/执行内核/受控调度）** 属于高风险架构变动，实施交付前须按 `quality` 手册触发独立评审。

| 阶段 | 核心目标 | 关键交付切片 | 双机兼容与验收门禁（Exit Criteria） |
|---|---|---|---|
| **Phase 0**<br>配置治理 | 减少重复配置 | 核对闲置 Bot、跨项目授权和共享规则 | 回读配置，验证现有会话可继续运行 |
| **Phase 1**<br>SQLite 真相源与 Hub 底座<br>*(高风险·须独立评审)* | 彻底替换文件+Git 双向同步，立稳单一真相源与 A→B 抽象层 | 1. 定义 `Store/Repository` 接口与 `node:sqlite` WAL + FTS5 Adapter<br>2. 编写一次性无损导入与双向核验工具（Bot、项目、记忆、Room、Playbook 和 Skills）<br>3. 启用 Mac mini Hub API + 独立 Cloudflared 隧道 + Fedora 薄代理与只读降级缓存<br>4. 上线最小磁盘投影与每日单向只读 Git 灾备，删除 `sync-git.mjs`；升级 `memory-audit` 走 API | 全量导入前后逐条计数/摘要哈希 100% 核对一致；双机联调读写、Fedora 断网只读降级演练通过；连续 48h 无状态撕裂后冻结旧双向 Git 同步 |
| **Phase 2**<br>控制面下沉与统一执行内核<br>*(高风险·须独立评审)* | 消灭多套执行路径与浏览器脆弱性，终结 PM-049~062 类故障 | 1. 构建统一受控执行内核（4 类触发器 + 3 级声明式作用域 + Fail-Closed 冻结告警）<br>2. 核对定时任务作用域及反馈流水线的项目与资源绑定<br>3. 将 Room 编排从 `roomRuntime.ts` 100% 迁入 Daemon（前端切 SSE/WS 渲染）<br>4. 上线私聊 Daemon 旁路只读 SQLite 自动 ACK 闭环 | 断网/关浏览器/重启 Daemon 压测下 Room 照常流转、私聊零漏 ACK；撤权与回执超时注入测试 100% 触发 Fail-Closed 冻结且零重复派发；周期任务和反馈流水线通过端到端验收 |
| **Phase 3**<br>V2 项目主聊与薄 Web 壳 | 支持项目级记忆，收敛前端补丁债 | 1. 落地 `project_sessions` 与换负责人强制新开 `generation` 隔离<br>2. 侧栏上线三件套（精简 Bot 列表 + 3–5 置顶项目胶囊 + `ChatHeader` 项目切换器）<br>3. 清理废弃前端运行时代码，将 [t3code.patch](../../t3code.patch) 14 处侵入点收敛为轻量挂载点 | 从项目胶囊与 Bot 切换器进入同一项目 100% 落同一主聊；模拟换负责人验证记忆继承且底层 Provider 会话完全隔离；项目级记忆（Pinned/Decisions/STATE）开始自然沉淀；T3 基线冒烟全绿 |
