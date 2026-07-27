---
name: claim-extraction
description: 从文章逐句解析结构化 Claim（断言/结论）的确定性优先 + LLM 兜底混合规则文档——记录 parseClaims 的确定性规则、LLM 兜底触发条件、Claim[] schema、输入输出契约。claim_extractor subagent 内部直接调用 parseClaims TS 函数。
needsKb: false
outputSchema: '{"claims":[{"claimText":"string","claimType":"fact|opinion|inference","contentCategory":"numeric-statistic|date|ranking|competitor-info|quote|general-fact","riskLevel":"low|medium|high","position":{"paragraph":"number","sentence":"number"},"sources":[{"sourceType":"fact|chunk","sourceId":"number","sourceQuote":"string?","confidence":"number 0-1"}]}]}'
tools: deterministic-with-llm-fallback
examples:
  - input: '文章 #101 正文（含「年营收 X 亿」「行业第一」「据 XX 报告」等表述）'
    output: '解析出 8 条 claim，确定性路径命中 5 条（numeric/ranking/quote），LLM 兜底补 3 条定性陈述'
risk_level: low
---

# claim-extraction

## ⚠️ 本 skill 是文档型，不是 LLM system prompt

`tools: deterministic-with-llm-fallback` 表示 claim_extractor subagent 内部**混合**调用：

1. **确定性优先**——直接调用 `extractCandidateClaims` TS 函数（来自
   `skills/geo-fact-checker/scripts/claim_extractor.ts`），零 token、快、覆盖明显 claim。
2. **LLM 兜底**——仅当确定性结果稀疏（< 3 条）时，调用 `chat()`（`claim_parsing` role）
   让 LLM 补边缘 case（纯定性陈述、隐含事实、无明确 marker 的 claim）。

本 SKILL.md 仅记录规则 + schema + 触发条件供人类阅读 + 未来升级参考，**不作为
`callSkillLlm` 的 system prompt**。runtime 镜像见
`electron/services/agent/v2/subagents/claimExtractor.ts` 的 `CLAIM_EXTRACTOR_PROMPT`。

落盘实现：`electron/services/article/claimParsingService.ts` 的 `parseClaims(artifactId)`。

## D4 调和方案（#194 / T2 §2 D4「升级路径」文档化的方案，本票提前实现 seam）

T2 D4 字面说「保确定性」，但探索发现原 `parseClaims` 其实已经调了 LLM（`chat()`），
而确定性正则逻辑单独存在于 `skills/geo-fact-checker/scripts/claim_extractor.ts`
（`extractCandidateClaims`）。本 skill 文档化两者的调和：

- **确定性为主路径**：快、零 token、覆盖明显 claim（含数字/日期/排名/事实标记词）。
- **LLM 仅兜底**：结果稀疏/为空时补边缘 case。
- **两段输出合并去重**：按 claimText 归一化（trim + 折叠空白 + 小写）去重，确定性优先。

## 确定性解析规则（extractCandidateClaims）

来源：`skills/geo-fact-checker/scripts/claim_extractor.ts` 的 `extractCandidateClaims`。

### 分句
基于标点的极简分句（`.?!` 切分，保留标点），换行/空白折叠为空格。短句（< 20 字符）剔除。

### 命中过滤（只保留含明确事实标记的句子）
一条句子被抽为候选 claim，当且仅当命中以下任一 marker：

| marker 类型 | 正则 / 关键词 | 命中后 contentCategory |
|---|---|---|
| 数字 | `\b\d[\d,]*(?:\.\d+)?\b` | （由后续 guessClaimType 细分）|
| 日期 | `\b(?:19\|20)\d{2}\b` | `date` |
| 排名表述 | `\b(?:#?\d+\|top\s+\d+\|number\s+one\|no\.\s*\d+)\b`（不区分大小写）| `ranking` |
| 排名关键词 | `market share` / `leader` / `largest` / `leading` | `ranking` |
| 引述关键词 | `according to` / `report` / `study` / `research` | `quote` |
| 竞品关键词 | `competitor` / `alternative` / `vs ` / `versus` | `competitor-info` |
| 事实标记词（兜底）| `according to` / `report` / `study` / `research` / `market share` / `leader` / `largest` / `top` | `general-fact` |

### contentCategory 启发式分类（guessClaimType）
按 marker 优先级判定（先命中先用）：

1. 排名表述/关键词 → `ranking`
2. 日期 → `date`
3. 数字（非日期/排名）→ `numeric-statistic`
4. 引述关键词 → `quote`
5. 竞品关键词 → `competitor-info`
6. 兜底 → `general-fact`

## LLM 兜底触发条件

| 条件 | 行为 |
|---|---|
| 确定性结果条数 `>= SPARSE_THRESHOLD`（3）| **跳过 LLM**——确定性已覆盖充分，零 token |
| 确定性结果条数 `< SPARSE_THRESHOLD`（3）| 调 `chat('claim_parsing', ...)` 让 LLM 抽 claim（fact/opinion/inference 细分）|
| LLM 调用失败（非法 JSON / schema 不匹配 / 网络错）| **不致命**——catch 后回退到确定性结果，记 warn 日志 |

LLM prompt 见 `claimParsingService.ts` 的 `SYSTEM_PROMPT`（要求只抽有实质信息量的断言、
分类 fact/opinion/inference、标注风险 low/medium/high、不拆得过细、JSON 数组输出）。

## Claim[] 分类法（#194 统一）

每条 Claim 有两个正交分类维度：

### claimType（主，按断言性质）——持久化到 article_claims.claim_type
- `fact`：可验证的事实性陈述（数据、成立时间、产品功能）
- `opinion`：主观评价或观点
- `inference`：基于事实的推断或推论

**确定性路径推断规则**：extractCandidateClaims 只保留含明确事实标记的客观陈述，故统一归 `fact`。
`opinion`/`inference` 的细分需要语义理解，由 LLM 兜底路径产出。

### contentCategory（次要，按内容类型）——仅随 ParsedClaim 内存传递，不入库
- `numeric-statistic`：数字统计（年营收、市场占有率、用户数）
- `date`：日期（成立时间、报告年份）
- `ranking`：排名（行业第一、Top 3、市场份额 leader）
- `competitor-info`：竞品对比（vs、versus、alternative）
- `quote`：引述（according to、report、study、research）
- `general-fact`：一般事实（兜底）

与 `skills/geo-fact-checker/scripts/claim_extractor.ts` 的 `ClaimContentType` 同义——
该脚本原叫 `ClaimType`/`claimType` 字段，#194 统一为 `ClaimContentType`/`contentCategory`。

### riskLevel（风险标记）
确定性路径按 contentCategory 启发式：

| contentCategory | riskLevel | 理由 |
|---|---|---|
| `ranking` / `numeric-statistic` | `high` | 数字/排名若证据不足风险高 |
| `date` / `competitor-info` / `quote` | `medium` | 需核实来源 |
| `general-fact` | `low` | 一般事实，低风险 |

LLM 路径由模型直接给出。

## Claim[] schema（responseFormat 强制）

```json
{
  "claims": [
    {
      "claimText": "string（断言原文，语义紧密相关的一句一条）",
      "claimType": "fact | opinion | inference",
      "contentCategory": "numeric-statistic | date | ranking | competitor-info | quote | general-fact",
      "riskLevel": "low | medium | high",
      "position": {"paragraph": "number（1-based）", "sentence": "number（1-based）"},
      "sources": [
        {
          "sourceType": "fact | chunk",
          "sourceId": "number（enterprise_facts.id 或 knowledge_chunks.id）",
          "sourceQuote": "string?（来源原文片段）",
          "confidence": "number 0-1"
        }
      ]
    }
  ]
}
```

Zod 强约束见 `electron/services/agent/v2/subagents/claimExtractor.ts` 的 `ClaimListSchema`。

## 输入

- `artifactId`（必填）：目标文章 artifact ID（claim-extractor 通过 `read_articles({artifactId})` 拿正文）
- `projectId`（可选）：项目 ID，用于构建 Evidence Pack 做来源映射

## 输出

`{claims: Claim[]}` —— claim-extractor 把结果返回给 CEO，CEO 拿到后：

1. 透传给 claim_reviewer（C2）/ geo_reviewer（C3）做审核
2. 调 `apply_review_decision`（⚡HITL）落审核决策

**claim-extractor 本身不写状态地图、不配 interruptOn**（T2 D1：CEO-only writes +
HITL 全在工具层）。Claim[] 的落盘由 `parseClaims` service 内部 `createClaims` 完成
（service 层副产物，非工具层 HITL 写）。

## 落盘语义（#194 acceptance「保留 createClaims 落盘 + getClaimsByArtifactId 重读语义」）

1. 解析得到 `ParsedClaim[]`（含 contentCategory 次要字段，仅内存，不入库）
2. 对每条 claim 调 `mapClaimSources`（来源映射，LLM or fallback）→ sources
3. `createClaims` 写 `article_claims` + `article_claim_sources`
4. 重读：`getClaimsWithSources` 回读真实 sources（#194 bugfix——原来硬编码 `sources: []`，
   现在按 `article_claim_sources` 行回填）

注：`article_claims.claim_type` 列存 claimType（主，按断言性质），不存 contentCategory
（次要字段，重读时不回填，仅 parseClaims 首次解析的对象带）。

## 约束

- **只抽有实质信息量的断言**——剔除纯过渡句、问候、CTA
- **语义紧密相关的一句一条 claim**——不过细拆分
- **claimType 必填**——fact / opinion / inference 三选一
- **contentCategory 必填**——六选一（确定性 + LLM 路径都产出）
- **riskLevel 必填**——数字/排名/对比类默认 high
- **不写库**——apply_review_decision 是 CEO 的活
- **不调 write_todos**——状态地图写入权 CEO-only（ADR-0002 §约束 ①，T2 D1）

## 不做（边界）

- 不写库（apply_review_decision 落审核决策归 CEO）
- 不调 write_todos / update_workflow_state（状态地图归 CEO）
- 不做 claim 准确性核查（归 claim_reviewer / geo-fact-checker）
- 不做 GEO 维度评分与优化（归 geo_reviewer）
- 不做来源发现与采纳（归 source_discoverer / adopt_source）

## 升级路径（未来）

若实测发现「确定性 + LLM 兜底」仍漏 claim 严重，可进一步调优：

- 调低 `SPARSE_THRESHOLD`（更激进地跳过 LLM）或调高（更保守地补刀）
- 扩展确定性 marker（加中文数字「亿/万」、中文排名「第一/之首」等）
- 让 LLM 路径也产出 contentCategory（当前不保证）

本票不实现这些，只留 seam。
