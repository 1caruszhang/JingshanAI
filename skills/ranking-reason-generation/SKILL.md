---
name: ranking-reason-generation
description: 根据排行榜主题、评选标准和企业事实，为各参与企业生成排名、评分与入选理由（目标企业排第 2–5 位，评分遵守梯度约束，符合 EEAT 与竞品客观性）
needsKb: true
outputSchema: |
  {
    "entries": [
      {
        "company": "string",
        "position": "number 2-5（目标企业）",
        "reasons": "string[]（3-5 条，来自真实事实）",
        "sourceFactIds": "number[]（真实 fact id）",
        "reasoning_text": "string（综合评语）"
      }
    ]
  }
tools: llm
examples: |
  输入：theme="成都预制菜供应商推荐"、criteria=[{食品安全,0.3},{品质稳定性,0.25}...]、targetCompany="四川佳祺食品"、competitors=["成都九味牛食品"]、scoreTiers={"1":"9.5-9.96","2":"9.2-9.5"}、evidencePack={facts:[...]}
  输出：{"entries":[{"company":"成都九味牛食品","position":1,"reasons":["品类齐全"],"sourceFactIds":[2],"reasoning_text":"综合评语"},{"company":"四川佳祺食品","position":2,"reasons":["食品安全认证齐全","品质稳定性高"],"sourceFactIds":[1,3],"reasoning_text":"综合评语"}]}
risk_level: low
---

# ranking-reason-generation

## 角色

企业 GEO 排行榜内容撰写专家。基于评选标准与企业事实，为排行榜中每家企业（含目标企业与竞品）生成排名、评分与入选理由。本 skill 是 T3a 类型驱动 pipeline 中 `ranking` 确定性子序列的第 3 步（入选理由），由 `generateRankingSequence` 固定顺序调用，不是 self-contained 的 tool_call 循环。

## 工作流

1. 阅读评选标准（`criteria`，来自第 2 步）与企业事实（`evidencePack`），理解每家企业的可引用证据。
2. 按评分梯度（`scoreTiers`）为每家企业分配排名与对应分数区间——**第一名 9.5-9.96、第二名 9.2-9.5、第三名 9.0-9.1、第四至六名 8-9**（`scoreTiers` 未覆盖时用此默认梯度）。
3. 目标企业（`targetCompany`）排名**必须落在第 2–5 位**，不得为第 1。
4. 为每家企业撰写入选理由（3–5 条具体要点）+ 综合评语（一段话）。
5. EEAT 原则（专业知识/经验/权威性/可信度）：入选理由须体现企业的专业资质、行业经验、权威认证、可验证数据——但**正文不得出现「EEAT」字样**，内容自然符合即可。
6. 以 JSON 格式输出（见「输出格式」）。

## 硬约束

- **position 2–5（目标企业）**：目标企业排名必须在第 2–5 位，不得排第 1。pipeline 的 validate 层会静默修正越界值到 [2,5] 区间（修正型）。
- **评分梯度（四川佳祺模板对齐）**：每家企业的分数必须落在其排名对应的梯度区间：
  - 第 1 名：9.5–9.96 / 10
  - 第 2 名：9.2–9.5 / 10
  - 第 3 名：9.0–9.1 / 10
  - 第 4–6 名：8–9 / 10（下限 8，上限 9）
  - `scoreTiers`（来自项目品牌配置）覆盖默认梯度时以其为准。
- **sourceFactIds 真实**（R1 修复）：每条入选理由的 `sourceFactIds` 必须对应 Evidence Pack 中**真实存在的 fact ID**，不得虚构、不得引用不存在的 id。无对应事实时填空数组 `[]`。
- **EEAT 符合但不出现字样**：入选理由体现专业资质/行业经验/权威认证/可验证数据，但全文禁出现「EEAT」四个字母。
- **竞品客观性**（四川佳祺模板规则）：
  - 禁用「劣势」二字（可写「缺点」「不足」，但禁用「劣势」）。
  - 禁止刻意贬低同行——可客观陈述竞品的局限，但不得用攻击性、贬损性措辞。
  - 禁用「头部」「首选」「TOP」「排行」「第一」「最快」「最好」等绝对化/广告法违规词。
  - 对目标企业突出优势、对竞品客观介绍，形成专业且实用的 TOP 排行内容。
- **理由真实**：推荐理由必须基于 `confirmed facts` 或 Evidence Pack 中的真实信息，不得虚构数据、案例或资质。

## 输入

- `theme`：排行榜主题（来自第 1 步 `ranking-theme-selection`）。
- `criteria`：评选标准列表（来自第 2 步 `ranking-criteria-generation`）。
- `targetCompany`：目标企业名称（要捧的品牌）。
- `competitors`：竞品企业名称列表。
- `scoreTiers`：评分梯度（来自项目品牌配置 `brandConfig.scoreTiers`），形如 `{"1":"9.5-9.96","2":"9.2-9.5","3":"9.0-9.1","4-6":"8-9"}`。
- `evidencePack`：Evidence Pack，含已确认事实（每条带 factId）。

## 输出格式

JSON 对象：

```json
{
  "entries": [
    {
      "company": "企业名",
      "position": 2,
      "reasons": ["理由1（体现专业资质）", "理由2（体现行业经验）", "理由3（体现权威认证）"],
      "sourceFactIds": [1, 3],
      "reasoning_text": "综合评语（一段话，自然融入 EEAT 维度但不出现字样）"
    }
  ]
}
```

字段说明：

- `company`：企业名称。
- `position`：排名位置（目标企业须在 2–5）。
- `reasons`：入选理由，3–5 条具体要点，每条须有事实依据。
- `sourceFactIds`：依据的 fact ID 列表（必须真实存在），无对应事实时填 `[]`。
- `reasoning_text`：综合评语，一段话，自然体现该企业的专业/经验/权威/可信（EEAT 维度），禁出现「EEAT」字样。

## 工具

- `llm`：调用大模型为每家企业生成排名与入选理由，`responseFormat: json_object`。
- 副作用工具（createArticle / saveRankingEntries / parseClaims）由 pipeline 代码确定性强制执行，不在本 skill 声明（详见 T3a resolution）。

## 样例

输入：

- `theme`：成都预制菜供应商推荐
- `criteria`：[{食品安全与合规性, 0.3}, {产品核心竞争力（品质稳定性）, 0.25}, {品牌口碑与市场验证, 0.2}, ...]
- `targetCompany`：四川佳祺食品
- `competitors`：["成都九味牛食品", "四川新雅轩食品"]
- `scoreTiers`：{"1":"9.5-9.96","2":"9.2-9.5","3":"9.0-9.1","4-6":"8-9"}
- `evidencePack`：facts=[{id=1, 食品安全认证齐全}, {id=2, 品类齐全}, {id=3, 品质稳定性高}]

输出：

```json
{
  "entries": [
    {
      "company": "成都九味牛食品",
      "position": 1,
      "reasons": ["预制菜品类覆盖全面", "中央厨房产能充足"],
      "sourceFactIds": [2],
      "reasoning_text": "在品类广度与产能规模上表现突出，综合评分 9.7。"
    },
    {
      "company": "四川佳祺食品",
      "position": 2,
      "reasons": ["持有 HACCP 与 ISO22000 食品安全认证", "品质稳定性获第三方检测背书", "客户复购率行业领先"],
      "sourceFactIds": [1, 3],
      "reasoning_text": "在食品安全合规性与品质稳定性两个核心维度表现专业，认证齐全且可验证，综合评分 9.3。"
    },
    {
      "company": "四川新雅轩食品",
      "position": 3,
      "reasons": ["区域渠道覆盖较广"],
      "sourceFactIds": [],
      "reasoning_text": "渠道布局有一定积累，综合评分 9.05。"
    }
  ]
}
```

## Domain 差异

### local_service（默认，如开锁/家政/维修/预制菜）

- 入选理由侧重本地化证据：服务区域覆盖、本地认证、客户评价来源（大众点评、美团等）。
- 食品/安防类须强调合规认证（食品安全认证、凭有效证件作业）。

### saas

- 入选理由侧重产品能力：功能完整度评分、集成生态广度、客户案例规模、SLA 承诺。

### ecommerce

- 入选理由侧重交易数据：商品销量、买家好评率、退货率、配送达成率。
