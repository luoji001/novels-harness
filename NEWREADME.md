# InkOS 小说写作 Harness 架构骨架说明（`information-novle-harness`）

本文档用于快速讲清本仓库的**工程骨架、核心数据流、多题材/双创作模式解耦机制**以及日常写作、评测与发布的标准用法。

---

## 一、定位与三体协同闭环

本仓库是基于 InkOS 二次定制的**中文长篇小说写作 Harness**，与另外两个独立仓库组成一体化生产闭环（三仓库代码与 Git 变更相互独立，通过本地文件协议和 HTTP API 衔接）：

| 仓库 | 角色定位 | 核心职责与衔接方式 |
| --- | --- | --- |
| `information-novle-harness`（本仓库） | **写作 Harness** | 建书、每日灵感注入、章节规划/正文写作/状态结算、内部审稿返工与瘦身、触发外部评测门禁并推送发布 |
| `../information-evaluation` | **独立评测 Harness** | 纯 CLI 第三方验收（L1 确定性机审 + L2 四 Pass 裁判 + 区间弧光体检 + AB/BA 防退化双盲对比），直读本书 `source/` 并将验收结果与改稿单镜像同步回 `novels/.inkos/evaluations/<bookId>/` |
| `../information-novles` | **发布平台（书城）** | 接收写作侧 `scripts/publisher.mjs` 推送的过审章节，对外提供目录与阅读页 |

```mermaid
flowchart LR
  A["作者指令 / 每日灵感池<br/>daily_ideas.md"] --> B["写作 Harness (InkOS)<br/>Planner → Writer → Settler → Review"]
  B --> C["单书真相目录<br/>novels/works/&lt;bookId&gt;/source/"]
  C --> D["独立评测 Harness<br/>L1机审 + L2四Pass + Arc体检"]
  D -->|"未PASS: 生成 .revise-brief.md"| B
  D -->|"写前纠偏: arc-steering-latest.md"| B
  D -->|"PASS 且 AB/BA 无退化"| E["Publisher 同步发布"]
  E --> F["线上书城"]
```

---

## 二、仓库目录骨架

```text
information-novle-harness/
├── AGENTS.md                         # 项目级合规铁律（番茄内容安全红线与机审避雷）
├── package.json                      # Monorepo 脚本入口（build / test / shuangwen:auto / idea / eval:* / publish:*）
├── packages/
│   ├── core/                         # 【核心引擎】多 Agent、状态机、上下文治理、Skill 加载与模型适配
│   │   └── src/
│   │       ├── models/               # BookConfig(含 evalProfile / writingMode)、BookRules(含 forbiddenTerms)、RuntimeState
│   │       ├── agents/               # Architect / Composer / Planner / Writer / Settler / Continuity / Reviser
│   │       ├── state/                # 增量状态投影(state-projections)、台账校验与快照管理
│   │       ├── utils/                # 上下文组装、规划种子读取(planning-materials)、字数与记忆检索
│   │       ├── harness/              # WorkProfile 注册、受控编辑工具(longform-edits)与执行证据
│   │       ├── skills/               # 内置与外部工作区 Skill 加载器
│   │       └── llm/                  # agy CLI / Google Gemini / OpenAI 兼容 / 本地 vLLM 适配器
│   ├── cli/                          # 【命令行入口】inkos book / write / revise / review / status 等命令
│   └── studio/                       # 【本地 Web UI】可视化的书籍与章节审校工作室
├── scripts/                          # 【外围自动化编排层】
│   ├── auto-shuangwen.mjs            # 全自动连载闭环：弧光纠偏 → 写作 → 内审返工 → 超长瘦身 → 外评门禁 → 发布
│   ├── idea.mjs                      # Discovery 每日灵感创作文档 CLI（pnpm idea add / note / list / use）
│   ├── eval-bridge.mjs               # 写作侧与 information-evaluation 的标准桥接协议
│   ├── eval-revise.mjs               # 按外评 .revise-brief.md 定向返修 + AB/BA 防退化验收脚本
│   ├── eval-arc.mjs                  # 区间弧光健康体检快捷脚本
│   ├── aihot-scifi-sync.mjs          # AIHOT 实时资讯增量同步脚本（内容哈希判重，有新内容即打毫秒标签写入 daily_ideas.md）
│   └── publisher.mjs / publish-sync.mjs # 书城发布与质量门禁校验
├── docs/                             # 专题说明（agy.md / publisher.md / vllm.md / harness-result-first-redesign.md）
└── novels/                           # 【实际创作工作区】
    ├── inkos.json                    # 工作区模型路由配置（按 Agent 角色分派不同模型）
    ├── brief-*.md                    # 各书开书简报（纳入 Git 追踪）
    ├── .agents/skills/               # 工作区全局工艺 Skill（对所有书生效）
    │   ├── inkos-long-writing/       # 通用长篇创作、双模式规范、状态结算与篇幅预算
    │   ├── inkos-story-review/       # 跨题材审稿规范与审稿矩阵
    │   └── inkos-story-deslop/       # 跨题材语义去 AI 味规范
    ├── works/<bookId>/               # 【单书工作目录】（.gitignore 忽略，本机持久化）
    └── .inkos/evaluations/<bookId>/  # 【评测回写镜像】（由评测侧同步，供写前纠偏与改稿消费）
```

---

## 三、三层解耦架构（一套底座如何同时写多本不同题材小说）

本仓库采用 **“1 套通用底座服务 N 本书”** 的三层解耦设计，避免不同题材与写法互相污染：

```text
第 1 层：通用内核（全局 1 份，无题材偏见）
  └── InkOS 编排状态机、增量账本投影、POV/时间线约束、去 AI 味底线、番茄内容安全红线

第 2 层：可插拔的「题材配置」与「创作模式」
  ├── evalProfile      → 显式绑定评测档位（tomato-scifi / tomato-lishi / workplace-survival / default）
  ├── writingMode      → 显式选择创作模式（默认 discovery 园丁/每日灵感串联 ｜ 可选 outline 大纲驱动）
  └── dailyIdeaSource  → 显式绑定灵感来源（manual 作者手写 ｜ aihot 章前自动拉取 AIHOT 增量更新 `daily_ideas.md`）

第 3 层：单书权威真相层（novels/works/<bookId>/source/）
  └── 每本书独立维护自己的 book.json、book_rules.{md,json}、style_guide.md、角色卡、状态账本与灵感池
```

### 单书 `works/<bookId>/source/` 核心文件解剖

| 文件 / 目录 | 作用与读写时机 |
| --- | --- |
| `book.json` | 书籍元配置：`genre`、`platform`、`chapterWordCount`、`minChapterLength`、`maxChapterLength`、`evalProfile`、`writingMode` |
| `story/book_rules.md` & `book_rules.json` | **单书最高铁律**：主角人格锁、行为边界、世界观硬约束、全角色追踪开关 `enableFullCastTracking`、精确禁用词 `forbiddenTerms`（自动注入 Writer 并同步给评测 L1 机审） |
| `story/style_guide.md` | **单书文风指南**：字数预算、段落节奏、人物声线区分、通俗化/写实白描标准与机审避雷 |
| `story/outline/story_frame.md` | 世界舞台、组织架构、核心规则与人物初始骨架 |
| `story/outline/volume_map.md` | `outline` 模式下为分卷阶段大纲；`discovery` 模式下为开放沙盘与主题张力指南（不预设结局） |
| `story/roles/主要角色/` & `次要角色/` | 人物卡（动机、已知信息、压力与能力边界）；已离职/淘汰角色标注 `状态：已离职/已淘汰` 后，评测侧自动豁免离线饥饿告警 |
| `story/daily_ideas.md` | **每书默认自动生成的每日灵感创作文档**：顶部内置毫秒级 `最后更新` 标签（`YYYY-MM-DD HH:mm:ss.SSS`，每次写入或保存自动刷新），分「快速灵感池（表格）」与「每日灵感创作区（按 `### YYYY-MM-DD` 演进，AIHOT 每次拉取到不同内容都会增量追加 `[AIHOT 更新 · YYYY-MM-DD HH:mm:ss.SSS]` 小节）」两区，支持命令行与 InkOS Studio 编辑，作为受保护上下文优先注入 Planner & Writer |
| `story/current_focus.md` | 近期 1–3 章短期执行焦点（高优先级引导文档） |
| `story/current_state.md` & `state/current_state.json` | **动态既成事实台账**：由 Settler 逐章结算，记录人物状态、财务/资源守恒账本与信息边界 |
| `story/pending_hooks.md` & `state/hooks.json` | **动态伏笔账本**：追踪每个 `hook_id` 的状态（`open / progressing / resolved / deferred`）与最近推进章号 |
| `story/chapter_summaries.md` & `state/chapter_summaries.json` | 逐章结构化摘要（人物、事件、状态变更、伏笔推进、情绪基调） |
| `story/snapshots/<N>/` | 第 `N` 章结束后的完整状态快照（支持任意历史章回溯评测而不泄漏未来状态） |
| `story/runtime/chapter-000N.*` | 每章写前编译产物：`intent.md`、`plan.json`、`context.json`、`trace.json` |
| `chapters/000N_<标题>.md` & `.versions/` | 已落盘章节正文及每次修订的历史快照（供 AB/BA 双盲对比使用） |

---

## 四、双创作模式：默认 `discovery` vs 可选 `outline`

本仓库全部新书与存量书籍默认采用 **`discovery`（园丁 / 每日灵感串联模式）**，每本书自动配备带内置更新日期标签的 `source/story/daily_ideas.md`；如某部作品需要按既定分卷节点强推进，可通过 `book.json` 中的 `writingMode`（或 `inkos book create/update --writing-mode outline`）按需切换：

| 维度 | `discovery`（园丁 / 每日灵感串联模式，**默认**） | `outline`（大纲驱动模式，可选） |
| --- | --- | --- |
| **适用场景** | 依靠日常观察与持续突发想法每天迭代串联、让故事与人物自然生长的长篇连载（全题材默认） | 强主线推演、强分卷高潮节点规划的商业连载 |
| **核心驱动源** | 作者当日指令 + 持续更新的 `story/daily_ideas.md`（优先最新日期与 `待串联` 条目） + `current_focus.md` + 既成事实与活跃伏笔 | `volume_map.md` + `current_focus.md` + 既成事实 |
| **`volume_map.md` 角色** | 开放式沙盘与张力方向参考，**不写死人物结局与百章固定剧本** | 阶段剧情节点锚点 |
| **Planner / Writer 行为** | 优先将最新日期的灵感碎片自然编织进已有角色与活线头，严禁强行把人物推向预设结局 | 按阶段大纲推进核心事件与兑现周期 |
| **评测侧协同** | 禁止因“未按预设大纲走”扣分；按尾部最新日期智能读取 `daily_ideas.md`；`eval arc` 自动转为**有机串联雷达**，给出把未用灵感钩回旧伏笔的建议 | 核查前文连续性与后续大节点前置铺垫 |

---

## 五、单章全自动生产闭环（核心 Agent 协作流）

执行 `pnpm shuangwen:auto` 时，单章会按以下 6 步流水线推进：

```mermaid
flowchart TD
  S0["0. 写前准备<br/>读取 daily_ideas / current_focus / 每3章刷新 eval arc 写前纠偏单"] --> S1["1. 上下文编排 & 规划<br/>Composer 组装受控上下文 → Planner 编译 chapter memo"]
  S1 --> S2["2. 正文创作<br/>Writer 严格遵循 memo + book_rules + style_guide 写正文"]
  S2 --> S3["3. 状态结算与对账<br/>Settler 投影既成事实 → StateValidator 校验账本/伏笔 → 落盘 snapshots/N"]
  S3 --> S4["4. 内部审稿与自动精修<br/>Continuity 审连续性 → 有实质问题自动 rewrite → 超字数上限自动 polish 瘦身"]
  S4 --> S5["5. 独立第三方评测门禁<br/>调用 information-evaluation (L1 + L2 四Pass)"]
  S5 -->|"REVISE / REJECT"| S5R["读取 .revise-brief.md 定向返修<br/>→ 复评 → AB/BA 防退化双盲对比"]
  S5R --> S5
  S5 -->|"PASS 且无退化"| S6["6. 书城发布（可选 --publish）<br/>publisher.mjs 核验指纹与门禁后推送"]
```

### 上下文权威优先级（防跑偏机制）
1. **最高优先（受保护，绝不压缩）**：当次作者指令 / `--idea` → `story/daily_ideas.md`（`discovery` 模式） / `story/current_focus.md` / `story/author_intent.md` → `chapter memo`。
2. **刚性约束**：已落盘正文产生的既成事实（`current_state` / `pending_hooks` / 上一章正文） + `book_rules.{md,json}`（含 `forbiddenTerms`） + `style_guide.md`。
3. **兜底参考**：`story/outline/story_frame.md` 与 `volume_map.md`（仅在不与高优先级冲突时生效）。

---

## 六、高频命令速查

### 1. 书籍管理与模式配置
```bash
# 查看当前工作区所有书籍
cd novels && node ../packages/cli/dist/index.js book list

# 基于简报建书（默认 discovery 模式并自动生成带日期标签的 story/daily_ideas.md；可加 --writing-mode outline 切换大纲模式）
cd novels && node ../packages/cli/dist/index.js book create \
  --title "书名" --genre "现实职场生存" --platform tomato \
  --eval-profile workplace-survival \
  --target-chapters 100 --chapter-words 2800 --lang zh --brief ./brief-xxx.md

# 切换书籍创作模式或显式绑定评测档位
cd novels && node ../packages/cli/dist/index.js book update <bookId> \
  --writing-mode discovery --eval-profile workplace-survival
```

### 2. 每日灵感创作文档（`source/story/daily_ideas.md`，每次写入自动刷新日期标签）
```bash
# 方式 A：上方「快速灵感池」速记一句话（自动带日期、编号与待串联状态，并刷新顶部更新日期标签）
pnpm idea add --book 江北法则 "今天周会看到的某个真实细节……" --tag 会议话术 --hooks hook_325_pip_countdown

# 方式 B：下方「每日灵感创作区」追加当日长段构思 / 场景草稿 / 对昨天想法的迭代（自动归入 ### YYYY-MM-DD）
pnpm idea note --book 江北法则 "今天推翻昨天的会议场景，改成午休茶水间听见一段半截对话……"

# 方式 C：直接在编辑器或 InkOS Studio「真相文件 / 核心文件 → 每日灵感」打开编辑，保存时 Studio 自动刷新顶部更新日期标签

# 查看待串联灵感（加 --all 查看全部历史）
pnpm idea list --book 江北法则

# 标记某条灵感已在第 N 章自然串联
pnpm idea use --book 江北法则 --id idea-20261229-01 --chapter 1
```

### 3. 当前在更双书与写新章闭环

当前活跃连载两本书（其余历史书已置为 `paused`）：
- **《高墙与蜂群》**（`writingMode: discovery`、`dailyIdeaSource: aihot`）：执行 `pnpm shuangwen:auto --book 高墙与蜂群` 时，**每写新章前自动拉取最新 AIHOT 资讯**——若拉取到与上次不同的新内容，立即脱敏增量更新至 `source/story/daily_ideas.md` 并打上**毫秒级时间标签**（`YYYY-MM-DD HH:mm:ss.SSS`），随后直接基于最新 `daily_ideas.md` 写作。
- **《江北法则》**（`writingMode: discovery`、`dailyIdeaSource: manual`、`evalProfile: workplace-survival`）：由作者日常在 `source/story/daily_ideas.md` 记录真实职场灵感并串联推进。

```bash
# 写法 A（《江北法则》/ 手动灵感书）：带当日灵感直接走「写审 + 外评 PASS 门禁 + AB/BA 防退化」
caffeinate -dimsu pnpm shuangwen:auto --book 江北法则 --count 1 \
  --idea "今天想写的切入点或场景" \
  --max-revise 2 --eval --eval-compare --eval-model gemini-4-neon-medium

# 写法 B（《高墙与蜂群》/ dailyIdeaSource=aihot）：每章自动拉取 AIHOT 增量更新 daily_ideas.md（毫秒标签）→ 写审评发
caffeinate -dimsu pnpm shuangwen:auto --book 高墙与蜂群 --count 1 \
  --max-revise 2 --eval --eval-compare --eval-model gemini-4-neon-medium --publish

# 也可随时单独手动触发一次 AIHOT 增量拉取（内容不同即打毫秒标签追加更新到 daily_ideas.md，内容相同则跳过）
caffeinate -dimsu pnpm aihot:scifi --book 高墙与蜂群

# 对已有章节按独立评测改稿单定向返修 + 双盲验收
pnpm eval:revise --book <bookId> --chapter <n> --eval-model gemini-4-neon-medium

# 手动刷新区间弧光体检与写前纠偏单
pnpm eval:arc --book <bookId> --window 6 --model gemini-4-neon-high
```

### 4. 开发与自检
```bash
pnpm build                # 构建 core / cli / studio
pnpm typecheck            # 全仓 TypeScript 类型检查
pnpm test:eval-bridge     # 测试评测桥接与每日灵感池逻辑
pnpm test:publisher       # 测试发布门禁逻辑
pnpm -C packages/core test # 运行核心引擎全量测试套件
```
