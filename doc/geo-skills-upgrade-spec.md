# geo-* skills 内容升级规范（策略 A）

> 本规范定义如何把 `参考/geo_skills/`（GEOly AI 出品）的"血肉"移植进 NAI 的 8 个 geo-* skill，
> 同时保留 NAI 的 frontmatter 契约和 md-driven runtime 兼容性。
> 样板：`geo-citation-writer`（已完成，Issue #129 / T6）。

## 与现有规范的关系

本规范**只管 SKILL.md 的内容质量**（模板、示例、规则血肉），不管 runtime 接线。两条正交的升级线：

| 规范 | 关注点 | 触动 | baseline |
|------|--------|------|----------|
| **本规范（策略 A）** | SKILL.md + references/ 的**内容血肉** | SKILL.md 正文、references/、scripts/*.ts 模板 | `skills/_evals-baseline.json`（内容契约） |
| [skill-migration-template.md](./skill-migration-template.md) | md-driven **runtime 接线** | index.ts validate、路由表 migrated 标志、tools.md | `scripts/baseline.json`（结构契约） |

两条线可能同时动同一个 SKILL.md：策略 A 升级内容，md-driven 迁移动 frontmatter 字段（加 `needsKb`/`outputSchema` 等）和正文工作流段。**两者不冲突**——策略 A 保留 frontmatter 全字段并扩充正文/references，md-driven 迁移按需调整 frontmatter 字段集。若同 skill 两线都动，先做策略 A（内容），再做 md-driven（接线）。

## 升级目标

把 NAI 偏薄的 SKILL.md（91–200 行，规则点到为止）升级为"契约骨架 + 下沉血肉"的分层结构，让每条规则有可对照的完整模板和配对示例，提升 Agent/LLM 执行 skill 时的输出质量。对应 R1 诊断的维度 D（prompt，约 15% 根因）。

## 分层结构（每个 skill 升级后的目录形态）

```
skills/<skill>/
├── SKILL.md              # 薄：契约 + 概述 + 规则（~100–150 行）
├── references/
│   ├── templates.md      # 完整 Markdown 模板（占位符骨架）—— 新增
│   ├── examples.md       # ❌ Before / ✅ After 配对示例 —— 新增
│   └── <现有>.md         # 现有 references 文件保留
├── scripts/
│   └── *.ts              # 模板的机器执行镜像（pipeline 确定性调用源）
└── evals/
    └── evals.json        # 可执行评测用例（带 assertions）
```

### 三层分工

| 层 | 读者 | 内容 |
|----|------|------|
| **SKILL.md** | Agent（路由判定）/ 人（速读） | frontmatter 契约 + 目标/场景/输入/输出 + 规则要点 + Domain 差异 + See Also 指向 references |
| **references/** | 需要细节的 Agent / 审核者 | 完整模板（templates.md）+ 配对示例（examples.md）+ 专项资料 |
| **scripts/*.ts** | pipeline（确定性调用） | 模板的纯函数执行，返回 Markdown 骨架；与 templates.md 单一来源对齐 |

## 操作清单（每个 skill 升级时照做）

### 1. 保留 NAI frontmatter 全字段

`name` / `description` / `domains` / `capabilities` / `preconditions` / `risk_level` / `requires_confirmation` 全部保留，不做删改。这些是 `skillRegistry.validateFrontmatter` 启动时强校验的契约（见 [SKILL.md-schema.md](./SKILL.md-schema.md)），删任一字段会阻断 Agent 启动。

### 2. 保留 NAI 正文骨架（中文）

`## 目标` / `## 使用场景` / `## 输入` / `## 输出` / `## 约束` / `## Domain 差异` 六段保留，**正文统一中文**。这是 NAI 既有风格，不因移植参考版而改语种。

### 3. 移植参考版血肉到 references/

- **`references/templates.md`（新增）**：从参考版移植完整 Markdown 模板。占位符用方括号中性词（`[术语]` / `[品牌 A]`），**全中文化**。开篇加"格式与价值"对照表。
- **`references/examples.md`（新增）**：为每条核心写作规则配 ❌ Before / ✅ After 一对示例。**全中文化**，用中文内容场景（如"倒排索引 vs 向量检索"，不用"Notion vs Asana"）。
- 现有 references 文件（如 `ai-vocabulary.md`）保留，不覆盖。

### 4. 扩充 scripts/*.ts 到全格式

参考版若有多格式/多分支（如 citation-writer 的 5 格式），把 scripts/*.ts 从单模板扩到全格式，作为 pipeline 的确定性调用源。**不引入 Python**（NAI 是 TS 环境）。

### 5. 模板单一来源对齐

`scripts/*.ts` 的模板字符串与 `references/templates.md` 必须**字面一致**。在脚本头注释标注"【单一来源约定】修改时同步两边"。这是策略 A 唯一的纪律性约束——两处漂移 = bug。

### 6. 升级 evals/evals.json 为可执行

每个 eval 条目从"prompt + expected_output（自然语言）"升级为：

```json
{
  "id": 1,
  "name": "write-definition-article",
  "prompt": "...",
  "format": "definition",       // 输入参数
  "topic": "检索增强生成",        // 输入参数
  "expected_output": "...",     // 保留，供人读
  "assertions": [               // 新增：可检查断言
    {"type": "contains", "value": "检索增强生成"},
    {"type": "regex", "value": "关键特征", "desc": "must have Key Characteristics section"},
    {"type": "minH2Count", "value": 3, "desc": "at least 3 H2 sections"},
    {"type": "hasMarkdownTable", "desc": "must contain a markdown table"}
  ]
}
```

**断言类型**（见 `scripts/eval-runner.ts`）：`contains` / `regex` / `minH2Count` / `hasMarkdownTable`。每 skill 5–8 条 eval，覆盖各格式/规则。

### 7. 注册 evaluator + 跑基线

在 `scripts/eval-runner.ts` 的 `SKILL_EVALUATORS` 注册该 skill 的生成函数调用，然后：

```bash
npx tsx scripts/eval-runner.ts --skill <name> --update-baseline   # 首次写基线
npx tsx scripts/eval-runner.ts --skill <name>                      # 回归检查
```

基线写到 `skills/_evals-baseline.json`。runner 自动检测回归（曾通过现失败）并退出码 1。

## evals runner 设计决策

- **确定性断言检查，非 LLM-as-judge**。基线必须可复现——LLM 评判引入方差，不适合回归基线。本 runner 检查 skill 的契约输出（scripts/*.ts 纯函数结果）是否满足声明的可检查断言。
- **与 `scripts/baseline.json` 正交**。后者是 md-driven validate 层的结构契约（字段/类型/硬约束），本 runner 是内容输出契约（模板结构/格式规则）。两层验证不同维度，互不替代。
- **LLM 语义评测作为未来扩展**（`--llm` 标志），默认不开。语义评测（如"首句是否真正回答了问题"）需 LLM 评判，引入方差，只作为深度评测的可选模式，不进默认基线。

## 铺开优先级（P1–P3 另开子票）

基于实测行数差 × 使用频率排序。T6 只做 P0（样板），P1–P3 在规范验证后另开子票。

| 优先级 | skill | NAI→参考 | 差 | 理由 |
|--------|-------|----------|----|------|
| **P0**（样板，T6 已完成） | geo-citation-writer | 93→326 | +233 | 差距大 + 直接服务 A3 文章生成 |
| **P1** | geo-fact-checker | 91→488 | +397 | 绝对差最大 + 审核链必需，配对示例价值最高 |
| **P1** | geo-local-optimizer | 98→384 | +286 | +286，GEO 核心维度 |
| **P2** | geo-multilingual-optimizer | 85→313 | +228 | |
| **P2** | geo-content-optimizer | 120→192 | +72 | 差距小但使用频率高 |
| **P3** | geo-schema-gen | 89→192 | +103 | 结构化数据，AI 引用关键 |
| **P3** | geo-structured-writer | 200→166 | −34 | NAI 反超，基本不动 |
| **P3** | geo-sentiment-optimizer | 134→136 | +2 | 几乎无差 |

排序逻辑：**差距 × 使用频率**。structured-writer / sentiment-optimizer 差距极小，可不升或仅在 evals 层补齐。

## 范围边界

- **T6 内（已完成）**：策略 A 规范（本文件）+ geo-citation-writer 样板 + evals runner。
- **T6 外（P1–P3 子票）**：其余 7 个 geo-* skill 按本规范升级，每 skill 一票。
- **Out of scope**：参考版有 NAI 缺失的 16 个新 skill（geo-content-publisher / geo-human-editor / geo-site-audit 等）不在本图范围。留 map 的 Not yet specified，待文章生成 pipeline 跑通后由实际需求驱动单独评估。
