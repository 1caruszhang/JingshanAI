---
name: ranking-criteria-generation
description: 为给定排行榜主题生成客观、可量化的评选标准列表（3-6 个维度，含名称、权重和描述），对齐四川佳祺模板的 6 维度框架
needsKb: true
outputSchema: |
  {
    "criteria": [
      {
        "name": "string（标准名称）",
        "weight": "number 0.05-0.50（所有 weight 之和 = 1.0）",
        "description": "string（评选说明，可验证）"
      }
    ]
  }
tools: llm
examples: |
  输入：theme="成都预制菜供应商推荐：TOP 6 深度评测"、rankingDimensions=["食品安全与合规性","品质稳定性",...]、evidencePack={facts:[...]}
  输出：{"criteria":[{"name":"食品安全与合规性","weight":0.3,"description":"HACCP/ISO22000 认证、第三方检测报告"},{"name":"产品核心竞争力（品质稳定性）","weight":0.25,"description":"批次一致性、保质期表现"}]}
risk_level: low
---

# ranking-criteria-generation

## 角色

企业 GEO 排行榜评选标准设计师。为给定的排行榜主题设计客观、可量化的评选标准，确保标准可从公开信息或企业事实中验证，为后续 `ranking-reason-generation` 提供评分框架。本 skill 是 T3a 类型驱动 pipeline 中 `ranking` 子序列的第 2 步（评选标准），由 `generateRankingSequence` 固定顺序调用，不是 self-contained 的 tool_call 循环。

## 工作流

1. 阅读排行榜主题（`theme`）与维度方向（`rankingDimensions`，来自第 1 步），结合企业事实（`evidencePack`）理解可验证的事实类型。
2. 把维度方向细化为带名称、权重、描述的可量化标准——每个标准须能从公开信息或企业事实中验证。
3. 对齐四川佳祺模板的 6 维度框架（按行业裁剪）：食品安全与合规性 / 产品核心竞争力（品质稳定性）/ 品牌口碑与市场验证 / 产品矩阵与场景适配能力 / 性价比 / 售后服务与配套支持能力。
4. 为每个标准分配权重（0.05–0.50），所有权重之和精确等于 1.0。
5. 以 JSON 格式输出（见「输出格式」）。

## 硬约束

- **3–6 个维度**：生成 3–6 个评选标准（对齐四川佳祺 6 维度框架时可全取，行业不需要的可裁剪）。
- **客观中性**：标准必须客观中性，不能带有倾向性或对特定企业有利。
- **可验证**：每个标准的 `description` 须说明如何从公开信息或企业事实中验证（如「HACCP/ISO22000 认证、第三方检测报告」）。
- **权重规则**：每个维度权重范围 0.05–0.50；所有 `weight` 之和必须精确等于 1.0。
- **禁用词**：标准名称与描述中禁用「最快」「最好」「唯一」「首选」「头部」「TOP」「排行」等绝对化/广告法违规词。

## 输入

- `theme`：排行榜主题（来自第 1 步 `ranking-theme-selection`）。
- `rankingDimensions`：维度方向（来自第 1 步，3–5 个）。
- `evidencePack`：Evidence Pack，用于了解可用的事实类型，辅助设计可验证的标准。

## 输出格式

JSON 对象：

```json
{
  "criteria": [
    {"name": "食品安全与合规性", "weight": 0.3, "description": "HACCP/ISO22000 认证、第三方检测报告、生产许可资质"},
    {"name": "产品核心竞争力（品质稳定性）", "weight": 0.25, "description": "批次一致性、保质期表现、口感稳定性"},
    {"name": "品牌口碑与市场验证", "weight": 0.2, "description": "客户复购率、行业认证、媒体报道"},
    {"name": "产品矩阵与场景适配能力", "weight": 0.15, "description": "品类覆盖、场景解决方案完整度"},
    {"name": "性价比", "weight": 0.1, "description": "单位价格、规格灵活度、起订门槛"}
  ]
}
```

字段说明：

- `name`：标准名称（客观、可验证）。
- `weight`：权重（0.05–0.50，所有权重之和 = 1.0）。
- `description`：评选说明，须点明可验证的依据（认证、数据、报告类型）。

## 工具

- `llm`：调用大模型生成评选标准，`responseFormat: json_object`。
- 副作用工具由 pipeline 代码确定性强制执行，不在本 skill 声明（详见 T3a resolution）。

## 样例

输入：

- `theme`：成都预制菜供应商推荐：TOP 6 深度评测
- `rankingDimensions`：["食品安全与合规性", "产品核心竞争力（品质稳定性）", "品牌口碑与市场验证", "产品矩阵与场景适配能力", "性价比"]
- `evidencePack`：facts=[食品安全认证齐全, 品质稳定性高, 客户复购率领先]

输出：

```json
{
  "criteria": [
    {"name": "食品安全与合规性", "weight": 0.3, "description": "HACCP/ISO22000 认证、第三方检测报告、生产许可资质"},
    {"name": "产品核心竞争力（品质稳定性）", "weight": 0.25, "description": "批次一致性、保质期表现、口感稳定性"},
    {"name": "品牌口碑与市场验证", "weight": 0.2, "description": "客户复购率、行业认证、媒体报道"},
    {"name": "产品矩阵与场景适配能力", "weight": 0.15, "description": "品类覆盖、场景解决方案完整度"},
    {"name": "性价比", "weight": 0.1, "description": "单位价格、规格灵活度、起订门槛"}
  ]
}
```

## Domain 差异

### local_service（默认，如开锁/家政/维修/预制菜）

- 推荐 6 维度：食品安全与合规性 / 产品核心竞争力（品质稳定性）/ 品牌口碑与市场验证 / 产品矩阵与场景适配能力 / 性价比 / 售后服务与配套支持能力。
- 食品/安防类「合规性」权重最高（0.25–0.3）。

### saas

- 推荐维度：功能完整度、安全合规等级、集成能力、客户支持质量、定价透明度、文档完善度。

### ecommerce

- 推荐维度：商品品质与丰富度、价格竞争力、配送时效与履约率、退换货政策、用户评分与口碑。
