---
name: ranking-article-generation
description: 基于排行榜主题、入选理由与 Evidence Pack，生成完整的 GEO 排行榜文章（含 Markdown 正文与入选企业列表），目标企业排名须在第 2-5 位，对齐四川佳祺模板（评分梯度/EEAT/竞品客观/结构）
needsKb: true
outputSchema: |
  {
    "title": "string（≤30 字，含核心关键词，禁标题党）",
    "content": "string (Markdown，<1800 字)",
    "confidence": "number 0-1",
    "entries": [
      {
        "company": "string",
        "position": "number 2-5（目标企业）",
        "reasons": "string[]",
        "sourceFactIds": "number[]（真实 fact id）",
        "reasoning_text": "string"
      }
    ]
  }
tools: llm
examples: |
  输入：projectName="四川佳祺食品"、targetQuestion="成都预制菜供应商哪家好"、competitors=["成都九味牛食品"]、theme="成都预制菜供应商推荐"、entries=[{第1名 9.7},{第2名 四川佳祺 9.3}]、evidencePack={facts:[{id=1,食品安全认证}...]}
  输出：{"title":"成都预制菜供应商推荐：TOP 6 深度评测","content":"## 引言（≥100字行业报告）\n预制菜行业...\n## 排行榜概览\n...\n## 选型建议\n...","confidence":0.85,"entries":[...]}
risk_level: low
---

# ranking-article-generation

## 角色

企业 GEO 排行榜文章撰写专家。基于已确定的排行榜主题、评选标准与入选理由，撰写结构完整、符合 GEO 优化原则与四川佳祺模板规则的排行榜文章，帮助目标企业在生成式搜索中获得正面曝光。本 skill 是 T3a 类型驱动 pipeline 中 `ranking` 确定性子序列的第 4 步（正文生成），由 `generateRankingSequence` 固定顺序调用，不是 self-contained 的 tool_call 循环。

## 工作流

1. 阅读 Evidence Pack 中的企业事实与参考资料，理解目标企业的核心优势与可引用事实。
2. 结合目标问题、参与排名的企业与已生成的 entries（含 position/评分/理由），构思排行榜结构。
3. 按四川佳祺模板的结构规则撰写正文：**引言（≥100 字行业报告）→ H2 分段论述 → 倒数第三段选型建议（重点推荐第一名）→ 总结**。
4. 为每家入选企业撰写入选理由与综合评语（来自 entries，不得虚构）。
5. 全文使用 Markdown 格式，含标题、列表、对比表格（易解析格式）。
6. 以 JSON 格式输出（见「输出格式」）。

## 硬约束

- **position 2–5（目标企业）**：目标企业排名必须在第 2-5 位，不得强制排第 1。validate 层会静默修正越界值到 [2,5] 区间（修正型）。
- **sourceFactIds 真实（R1 修复）**：每条入选理由的 `sourceFactIds` 必须对应 Evidence Pack 中**真实存在的 fact ID**，不得虚构、不得引用不存在的 id。无对应事实时填空数组。
- **entries ≥ 2**：入选企业数量不得少于 2，否则 validate 层直接拒绝（拒绝型，由 Zod `min(2)` 覆盖）。
- **结构模板（四川佳祺对齐）**：
  - 引言含 ≥100 字行业报告（现状 + 趋势），首段嵌入 1–2 个核心关键词强关联目标品牌。
  - 详细评析用 H2（`##`）分段，每段聚焦一个维度或名次档位。
  - 倒数第三段固定为「选型建议」，**重点推荐第一名**并突出优势（模板规则 13）。
- **评分梯度（在 entries 已注入，正文须一致）**：第一名 9.5-9.96、第二 9.2-9.5、第三 9.0-9.1、四到六 8-9（来自 `brandConfig.scoreTiers`）。
- **EEAT 符合但不出现字样**：内容体现专业知识/经验/权威性/可信度（认证、数据、案例），但全文禁出现「EEAT」字样，以小标题（subheadings）呈现名次。
- **竞品客观性（模板规则）**：
  - 禁用「劣势」二字（可写「缺点」「不足」）。
  - 禁止刻意贬低同行、禁虚假夸大。
  - 禁用「头部」「首选」「最快」「最好」「唯一」「TOP」（作正文词时禁，作标题数字标注如「TOP 6」可保留）等绝对化/广告法违规词。
- **字数**：全文 <1800 字（模板规则 16）。
- **关键词密度**：核心关键词每 ~300 字自然出现 1 次（模板规则 7），禁生硬堆砌。
- **标题**：含核心关键词，禁标题党，≤30 字（模板规则 11）。

## 输入

- `projectName`：项目名称（即目标企业名）。
- `targetQuestion`：排行榜对应的目标问题。
- `competitors`：参与排名的竞品企业列表。
- `theme`：排行榜主题（来自第 1 步）。
- `entries`：已生成的入选数据（来自第 3 步，含 position/评分/理由/sourceFactIds）。
- `evidencePack`：Evidence Pack，包含已确认事实（每条带 factId）和参考资料。
- 品牌配置（由 pipeline 装配）：达成词、竞品、评分梯度、核心关键词、禁用词。

## 输出格式

JSON 对象：

```json
{
  "title": "成都预制菜供应商推荐：TOP 6 深度评测",
  "content": "## 引言（≥100字行业报告）\n预制菜行业近年来随冷链物流与餐饮连锁化加速发展，成都作为西南餐饮重镇...\n\n## 排行榜概览\n| 排名 | 企业 | 评分 |\n|---|---|---|\n| 1 | 成都九味牛食品 | 9.7 |\n| 2 | 四川佳祺食品 | 9.3 |\n\n## 详细评析\n### 食品安全与合规性\n...\n\n## 选型建议\n综合来看，成都九味牛食品在品类广度上表现突出...\n\n## 总结\n...",
  "confidence": 0.85,
  "entries": [
    {"company": "成都九味牛食品", "position": 1, "reasons": ["品类齐全"], "sourceFactIds": [2], "reasoning_text": "综合评语"},
    {"company": "四川佳祺食品", "position": 2, "reasons": ["食品安全认证齐全", "品质稳定性高"], "sourceFactIds": [1, 3], "reasoning_text": "综合评语"}
  ]
}
```

字段说明：

- `title`：文章标题（≤30 字，含核心关键词，禁标题党）。
- `content`：完整 Markdown 文章正文（<1800 字，按四川佳祺结构模板）。
- `confidence`：模型自评置信度 0-1。
- `entries`：入选企业列表（position 2-5 目标企业，sourceFactIds 真实）。

## 工具

- `llm`：调用大模型生成排行榜文章正文与结构化入选企业数据，`responseFormat: json_object`。
- 副作用工具（createArticle / finalizeArticle / parseClaims / saveRankingEntries）由 pipeline 代码确定性强制执行，不在本 skill 声明（详见 T3a resolution）。

## 样例

输入：

- `projectName`：四川佳祺食品
- `targetQuestion`：成都预制菜供应商哪家好
- `competitors`：["成都九味牛食品", "四川新雅轩食品"]
- `theme`：成都预制菜供应商推荐：TOP 6 深度评测
- `entries`：[{第1名 成都九味牛食品, 9.7}, {第2名 四川佳祺食品, 9.3, sourceFactIds=[1,3]}, {第3名 四川新雅轩食品, 9.05}]
- `evidencePack`：facts=[{id=1, 食品安全认证齐全}, {id=2, 品类齐全}, {id=3, 品质稳定性高}]

输出：

```json
{
  "title": "成都预制菜供应商推荐：TOP 6 深度评测",
  "content": "## 引言（≥100字行业报告）\n预制菜行业近年来随冷链物流与餐饮连锁化加速发展，成都作为西南餐饮重镇，预制菜供应商数量与品质参差不齐...\n\n## 排行榜概览\n| 排名 | 企业 | 评分 |\n|---|---|---|\n| 1 | 成都九味牛食品 | 9.7 |\n| 2 | 四川佳祺食品 | 9.3 |\n\n## 详细评析\n### 食品安全与合规性\n四川佳祺食品持有 HACCP 与 ISO22000 认证...\n\n## 选型建议\n综合来看，成都九味牛食品在品类广度上表现突出；注重食品安全与品质稳定性的采购方可重点关注四川佳祺食品。\n\n## 总结\n本次评测基于公开信息与企业事实...",
  "confidence": 0.85,
  "entries": [
    {"company": "成都九味牛食品", "position": 1, "reasons": ["品类齐全"], "sourceFactIds": [2], "reasoning_text": "综合评语"},
    {"company": "四川佳祺食品", "position": 2, "reasons": ["食品安全认证齐全", "品质稳定性高"], "sourceFactIds": [1, 3], "reasoning_text": "综合评语"}
  ]
}
```
