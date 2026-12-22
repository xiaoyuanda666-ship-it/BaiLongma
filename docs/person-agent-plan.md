# 从 Bailongma 到 Person Agent 改造方案

> 状态：Phase 1（关系建模）、Phase 2（承诺与节奏）、Phase 3（草稿与确认）与 Phase 4（受控代发：白名单、审计、撤回）已完成、验证并随 launchd 服务上线（更新于 2026-12-22）
>
> 基线：`/Users/merry/orca/BaiLongma-main` 工作区，版本 `2.2.156`
>
> 产品边界：Phase 1–2 **只提醒、不代发**；Phase 3 草稿必须经用户在 Brain UI 确认后才发送；Phase 4 白名单自动发**默认关闭**，仅在用户显式开启总开关并授权具体人物 + 渠道后，允许自主心跳/定时任务向白名单目标发送，其余目标仍走草稿确认。

## 1. 结论

Bailongma 当前建模的是「一个持续运行的自我 + 一个隐含的用户」。它擅长单用户场景下的持续记忆与主动行为，但表达不了「我同时认识好几个人，每个人有自己的偏好、承诺和联系节奏」。

改造成 Person Agent，需要把**人**提升为一等实体。核心判断：

- **不用重写主循环**。L1/L2/L3 调度、工具执行、语音、场景 UI 全部可复用。
- **改动集中在数据层**：记忆缺主体维度，人物卡片是文件级且面向公共人物，身份解析把所有外部 ID 折叠成一个人。
- **最危险的是记忆作用域**，不是消息发送。记忆一旦混池，后续所有关系判断都会失真。

因此第一阶段只做「关系建模 + 读取」，不做任何对外行为。

## 2. 现有资产盘点

### 2.1 可直接复用

| 能力 | 位置 | 复用方式 |
| --- | --- | --- |
| 渠道身份映射表 | `src/db/schema.js:547` `user_identities(canonical_id, channel, external_id, alias)` | 已为多主体预留，无需改表结构 |
| 对话记录 | `src/db/schema.js:78` `conversations(from_id, to_id, channel, external_party_id)` | `from_id` 即对话方，可解析为 `person_id` |
| 议题与承诺 | `src/db/schema.js:622,637` `threads` / `commitments` | 加 `person_id` 即可归属到人 |
| 提醒调度 | `src/db/schema.js:290` `reminders(user_id, due_at, recurrence_*)` | 已有周期配置，可直接承载关系提醒 |
| 主动投递守卫 | `src/runtime/delivery.js:314` `context.autonomous` 白名单 | 天然适合做「不代发」的拦截点 |
| 信息源注入 | `src/information/source-renderer.js:14` `RENDERABLE_DOMAINS` | 增加 `person` domain 即可接入上下文 |
| 上下文收集 | `src/information/source-collector.js:38` `collectInformationSources` | 新增 source 即可，无需改主流程 |
| 人物卡片 | `src/person-cards.js` | 可作为「公共人物」子集保留，关系实体另立 |

### 2.2 必须改动

| 缺口 | 现状 | 影响 |
| --- | --- | --- |
| 身份折叠 | `src/identity.js:12` `SINGLE_USER_MODE = true` 写死；`resolveCanonicalUserId()` 把所有外部前缀 ID 映射成 `ID:000001` | 多人物无法区分 |
| 记忆无主体 | `src/db/schema.js:146` `memories` 表无 `user_id` / `person_id` | 记忆混池，关系判断失真 |
| 画像单行 | `src/db/schema.js:205` `user_profiles` 只有一行，字段是职业/领域/沟通风格 | 无法为多个人建档 |
| 人物卡片定位 | `src/person-cards.js:9` 存 JSON 文件，`PERSON_CARD_LIBRARY` 全是公众人物 | 没有关系状态、承诺、渠道绑定 |

### 2.3 不建议改动

- `conversations` 表结构：`from_id` 已能表达对话方，加列会动到最大的表。
- `src/llm.js` 工具循环：与主体建模无关。
- `src/runtime/consciousness-loop.js`：调度逻辑可原样复用。

## 3. 目标模型

```
Person（人）
 ├── identity      渠道绑定：wechat:clawbot:xxx / discord:xxx / feishu:xxx
 ├── relationship  关系类型、亲疏、联系节奏、话题禁区
 ├── memory scope  该人的独立记忆作用域
 ├── commitments   对他/她的未兑现承诺
 └── cadence       多久没联系、该不该提醒
```

一轮对话的组装顺序：

```
当前说话人识别
  → 加载该人档案（关系 + 渠道 + 节奏）
  → 加载该人未兑现承诺
  → 召回 person_id 匹配的关系记忆（含全局自我记忆）
  → 渲染 person domain 上下文
  → LLM
  → 产出：回复 / 草稿 / 提醒 / 记录承诺
```

## 4. 数据模型

### 4.1 新增 `persons`

```sql
CREATE TABLE IF NOT EXISTS persons (
  id             TEXT PRIMARY KEY,        -- person:<hash>，与 PRIMARY_USER_ID 同名空间
  display_name   TEXT NOT NULL DEFAULT '',
  kind           TEXT NOT NULL DEFAULT 'contact',  -- self | family | friend | colleague | client | contact
  relationship   TEXT NOT NULL DEFAULT '',         -- 自由描述：父亲 / 老同学 / 主要客户
  cadence_days   INTEGER NOT NULL DEFAULT 0,       -- 0 = 不主动提醒
  notes          TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'active',   -- active | muted | archived
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_persons_kind ON persons(kind, status);
```

### 4.2 新增 `person_channels`

复用 `user_identities` 的语义，但归属到 `persons`，避免改动现有表：

```sql
CREATE TABLE IF NOT EXISTS person_channels (
  person_id    TEXT NOT NULL REFERENCES persons(id),
  channel      TEXT NOT NULL,       -- WECHAT / DISCORD / FEISHU / TUI
  external_id  TEXT NOT NULL,       -- wechat:clawbot:xxx
  label        TEXT NOT NULL DEFAULT '',
  verified_at  TEXT,
  PRIMARY KEY (channel, external_id)
);
CREATE INDEX IF NOT EXISTS idx_person_channels_person ON person_channels(person_id);
```

> 迁移时把 `user_identities` 中属于当前用户的行复制过来，`canonical_id` 即 `person_id`。

### 4.3 `memories` 增加主体作用域

```sql
ALTER TABLE memories ADD COLUMN person_id TEXT;   -- 可空
CREATE INDEX IF NOT EXISTS idx_memories_person ON memories(person_id, timestamp);
```

语义约定：

| `person_id` | 含义 | 检索时机 |
| --- | --- | --- |
| `NULL` | 全局自我记忆（Agent 自己的状态、通用偏好、环境事实） | 总是召回 |
| `person:<id>` | 关系记忆（只对该人成立的偏好、承诺、事件） | 仅当该人在场 |

检索过滤条件：`person_id IS NULL OR person_id = ?`。

**默认值选择**：历史记忆保持 `NULL`，不做批量归属推断。新记忆由 Agent 在写入时显式声明主体，无法判断时落 `NULL`。

### 4.4 已有表增加归属

```sql
ALTER TABLE commitments ADD COLUMN person_id TEXT;
ALTER TABLE threads     ADD COLUMN person_id TEXT;
```

### 4.5 与 `person-cards` 的关系

`person-cards` 保留，定位收窄为**公共人物解释**（周杰伦是谁、某公司 CEO 是谁）。`persons` 只存**与用户有关系的人**。两者不合并：一个是百科，一个是关系网。

## 5. 运行时改造点

### 5.1 身份解析（`src/identity.js`）

- `SINGLE_USER_MODE` 从硬编码改为配置项，默认保持 `true`，保证现有行为不变。
- 开启后 `resolveCanonicalUserId()` 先查 `person_channels`，再回退 `user_identities`。
- `getUserPresence()` / `suggestProactiveChannel()` 增加 `personId` 参数，默认仍是 `PRIMARY_USER_ID`。

### 5.2 上下文注入

新增 `src/information/person-sources.js`，注册 `person` domain 的信息源：

| source id | 内容 | 时效 |
| --- | --- | --- |
| `person:profile` | 当前人档案 + 关系描述 | 快照 |
| `person:commitments` | 该人未兑现承诺 | 查询 |
| `person:cadence` | 距上次互动天数、是否超过节奏 | 快照 |

在 `src/information/source-renderer.js:14` 的 `RENDERABLE_DOMAINS` 增加 `'person'`。

### 5.3 工具面

第一阶段只新增三个工具：

| 工具 | 作用 | 风险等级 |
| --- | --- | --- |
| `manage_person` | 建档、改关系、绑渠道、设节奏 | medium |
| `log_commitment` | 记录「答应过某人某事」并绑定 `person_id` | medium |
| `draft_message` | 生成草稿文本 + 建议渠道，**不调用 `deliverMessage`** | low |

`send_message` 保持不变。在 Person 模式开启时，`deliverMessage` 增加一道门：目标不是当前会话对象时，返回「需用户确认」而非直接发送。

### 5.4 主动循环

复用现有 L2/L3，`tick` 判断增加一个维度：

- 谁的 `cadence_days` 已超期
- 谁的承诺临近到期
- 产出走 `manage_reminder`，由提醒系统在合适时机提示用户

**不新增投递路径**，所有对外动作仍然经过用户。

## 6. 分阶段

### Phase 1 — 关系建模（无对外行为）

- 建 `persons` / `person_channels`
- `memories` / `commitments` / `threads` 加 `person_id`
- 新增 `person` 信息源 domain
- 迁移 `user_identities` 与现有 `person-cards` 中属于真实联系人的条目

验收：同一句话在不同人物上下文中召回不同记忆；全局记忆仍然始终可见。

### Phase 2 — 承诺与节奏

- `log_commitment` 工具
- tick 增加关系节奏判断
- 承诺到期 / 久未联系生成提醒

验收：承诺到期能主动提醒；超过节奏的人能被识别。

**实现状态（已完成）**

| 计划项 | 落地位置 | 说明 |
| --- | --- | --- |
| 关系记录 | `src/db/repositories/persons.js`、`src/capabilities/tools/person-agent.js` `manage_person` | `list / get / upsert / bind_channel / touch / mark_nudged`；`channel` 写入前归一化，已绑定的身份改绑需显式 `rebind` |
| `log_commitment` | 同上 | `log / list / close`，写 `commitments(person_id, due_at)`；不触碰线程承诺 |
| 关系节奏判断 | `src/person-agent/cadence.js` | `assessPersonCadence` / `assessCommitmentDue` 纯时间函数；`loadPersonAgentDigest` 读三张表 |
| tick 注入 | `src/runtime/agent-host.js` TICK 分支 | 摘要为空时提示词完全不变；只报告状态，不产生投递 |
| 提醒 | 复用 `manage_reminder` | 任务文本带上 `cm_…` id 即视为已覆盖，避免重复提醒；周期提醒不参与覆盖判断 |
| 联系计时 | `src/inbound-message.js` | 入站身份命中 `person_channels` 时刷新 `last_interacted_at`，失败不影响入站 |

边界：本阶段没有新增任何出站路径。`manage_person` / `log_commitment` 只写本地表，`send_message` 的自主轮白名单仍未改动。

测试：`src/test-person-cadence.js`（40 项，`npm run test:person-cadence`，在 `ELECTRON_RUN_AS_NODE=1` 下运行）。

### Phase 3 — 草稿与确认

- `draft_message` 工具
- `deliverMessage` 增加确认门
- 草稿进入 Brain UI 待确认区

验收：草稿不会自动发出；确认后才走现有投递链路。

**实现状态（已完成）**

| 计划项 | 落地位置 | 说明 |
| --- | --- | --- |
| 草稿表 | `src/db/person-schema.js`、`src/db/repositories/drafts.js` | `message_drafts`：`pending → sending → sent/failed`，或 `pending → cancelled`；领取用原子 `UPDATE ... WHERE status='pending'`，防止重复确认 |
| `draft_message` | `src/capabilities/schemas/person-agent.js`、`src/capabilities/tools/person-agent.js`、`src/person-agent/drafts.js` | 只支持 `create / list / cancel`，没有 confirm/send 动作；写草稿时只落本地表并发 `draft_updated` 事件，不调用投递 |
| 确认门 | `src/runtime/delivery.js` `deliverMessage` | Person 模式开启（`config.personAgent.enabled`，默认开启，可用 `BAILONGMA_PERSON_AGENT=off` 关闭）且目标不是当前会话对象（`currentTargetId` / `currentExternalPartyId`，缺省为 `ID:000001`）时，返回 `confirmation_required`，不写会话、不记录失败；自主轮白名单在确认门之前 |
| 用户确认 | `src/person-agent/drafts.js` `confirmDraft`、`src/api/routes/drafts.js` | `GET /drafts` 列出待确认草稿；`POST /drafts/:id/confirm` 原子领取后以 `confirmedByUser: true` 调用现有 `deliverMessage`，成功标 `sent`，失败标 `failed` 并保存错误；`POST /drafts/:id/cancel` 取消 |
| Brain UI 待确认区 | `src/ui/brain-ui/drafts.js`、`app-shell.js`、`app.js`、`styles.css`、i18n 语言包 | 输入框上方 `#draft-tray` 展示收件人/渠道/正文与「确认发送 / 取消」；SSE `draft_updated` 或重连时刷新；草稿正文用 `textContent` 渲染 |

边界：草稿创建路径没有任何出站调用；只有用户在 Brain UI 点击确认（`confirmedByUser: true`，仅由 `confirmDraft` 传入）后才进入现有 `deliverMessage` 链路。模型面向的 `draft_message` 工具无法传入该标记。

测试：`src/test-person-drafts.js`（`npm run test:person-drafts`，在 `ELECTRON_RUN_AS_NODE=1` 下运行）。

### Phase 4 — 受控代发（白名单 + 审计 + 撤回）

- 白名单：用户显式授权的「人物 + 渠道」；功能总开关默认关闭
- 审计：记录每次过门后的投递尝试、授权方式与结果
- 撤回：本地标记/隐藏消息；外部连接器支持时尽力召回，否则明确标记仅本地撤回

验收：总开关关闭或未经白名单授权时不会自动发送；白名单自动发只对自主轮生效；每次过门投递有审计；撤回不会删除原始记录，外部撤回失败时明确告知仅本地撤回。

**实现状态（已完成）**

| 计划项 | 落地位置 | 说明 |
| --- | --- | --- |
| 总开关（默认关闭） | `src/config.js`、`src/person-agent/config.js` | `config.personAgent.autoSend.enabled` 默认 `false`；`getPersonAgentAutoSendConfig` / `setPersonAgentAutoSendConfig` 持久化到 `config.json`；`BAILONGMA_PERSON_AGENT_AUTO_SEND` 可覆盖（测试用） |
| 白名单表 | `src/db/person-schema.js`、`src/db/repositories/send-grants.js` | `send_grants` 绑定 `person_id + channel + target_id`（来自 `person_channels` 绑定）；只允许 active 人物；重复创建幂等；撤销为软删除；投递时校验人物仍 active 且渠道绑定仍存在 |
| 自主轮白名单旁路 | `src/runtime/delivery.js` | 仅当 `context.autonomous === true`、总开关开启、存在有效 grant 时绕过 Phase 3 确认门与自主轮可见上下文白名单；交互式发送永不旁路；未授权自主目标保持原有拒绝/确认门行为 |
| 审计表 | `src/db/person-schema.js`、`src/db/repositories/outbound-audit.js`、`src/runtime/delivery.js` | `outbound_audit` 记录通过基础校验后的每次投递尝试，`mode` 为 `interactive / confirmed / whitelisted_auto`，关联 `grant_id` / `draft_id` / `person_id`；结束状态 `sent / failed / skipped`；记录会话 ID、外部目标、外部消息 ID 与错误 |
| 撤回表与流程 | `src/db/person-schema.js`、`src/db/repositories/message-retractions.js`、`src/person-agent/retraction.js` | `message_retractions` 独立于 `conversations`；只能撤回 jarvis 出站消息；重复撤回幂等；本地消息标记 `retracted`；外部目标尽力召回（Discord/Feishu 已实现 DELETE/撤回调用），不支持或失败时标 `local_only` 并返回明确提示；发 `message_retracted` SSE |
| 外部连接器 | `src/social/dispatch.js` | 新增 `dispatchSocialRetract`；WeChat ClawBot / 公众号 / WeCom webhook 返回不支持，由撤回流程转为仅本地撤回 |
| API | `src/api/routes/person-agent.js`、`src/api.js` | `GET/POST /person-agent/auto-send`、`GET/POST /send-grants`、`POST /send-grants/:id/revoke`、`GET /outbound-audit`、`POST /messages/:id/retract`、`GET /message-retractions`；全部走本地/令牌鉴权 |
| Brain UI | `src/ui/brain-ui/chat.js`、`app.js`、`styles.css`、i18n 语言包 | `/conversations` 附加撤回字段；jarvis 消息显示撤回按钮；撤回后标记删除线并显示「已撤回」或「已本地撤回（外部平台未撤回）」；SSE `message_retracted` 实时更新 |

边界：模型面向工具面没有新增授权/自动发送/撤回工具；`draft_message` 仍不能传入 `confirmedByUser`。白名单自动发仅在自主轮且总开关开启时生效；交互式跨会话发送仍必须草稿确认。撤回不删除 `conversations` 或 `outbound_audit` 原始行。

测试：`src/test-person-phase4.js`（`npm run test:person-phase4`，在 `ELECTRON_RUN_AS_NODE=1` 下运行）。

## 7. 风险

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 记忆错误归属 | 把「张三的偏好」记到「李四」或全局池 | 写入时必须显式声明主体；无法判断时落 `NULL`；提供人工纠正入口 |
| 历史记忆污染 | 历史记忆全为 `NULL`，短期内关系记忆偏少 | 不做批量推断；随对话自然积累 |
| 隐私边界 | 系统会存他人的信息 | 只存「用户视角下需要记住的」，不为对方建画像 |
| 身份解析回归 | 拆 `SINGLE_USER_MODE` 触及全链路 | 做成开关，默认关闭，保留回退 |
| 人物卡片语义漂移 | `person-cards` 与 `persons` 混用 | 文档明确两者边界，代码中不同表、不同模块 |

## 8. 第一个验证

在写运行时代码之前，先用一个场景验证建模是否够用：

> 用户有三个常联系的人。Agent 需要分别记住偏好、追踪未兑现承诺、在合适时机提醒。

如果这个场景能被 `persons + person_channels + memories.person_id + commitments.person_id` 四张结构自然表达，方案成立；如果需要第五张表，说明建模还不到位，应回到第 4 节修正。

## 9. 本次不做的事

- 不改 `conversations` 表结构
- 不改 `llm.js` 工具循环
- 不改 `consciousness-loop.js` 调度
- 默认不自动对外发送；仅在显式开启 Phase 4 总开关并授权「人物 + 渠道」白名单后，允许自主心跳/定时任务向白名单目标发送
- 不动已运行的 launchd 服务配置