---
name: ranking-theme-selection
description: 根据项目名称、目标问题和企业事实，确定排行榜主题、上榜企业数量（2-10）与核心评选维度方向，为后续确定性子序列提供主题与维度骨架
needsKb: true
outputSchema: |
  {
    "theme": "string（10-30 字，贴合搜索意图）",
    "competitorCount": "number 2-10（含目标企业）",
    "rankingDimensions": "string[]（3-5 个维度方向）"
  }
tools: llm
examples: |
  输入：projectName="四川佳祺食品"、targetQuestion="成都预制菜供应商哪家好"、evidencePack={facts:[食品安全认证,品质稳定性...]}
  输出：{"theme":"成都预制菜供应商推荐：TOP 6 深度评测","competitorCount":6,"rankingDimensions":["食品安全与合规性","产品核心竞争力（品质稳定性）","品牌口碑与市场验证","产品矩阵与场景适配能力","性价比"]}
risk_level: low
---

# ranking-theme-selection

## 角色

企业 GEO 排行榜内容策划师。基于目标问题与企业核心事实，为排行榜文章选定最合适的主题、上榜企业数量与核心评选维度方向，作为整个排行榜确定性子序列的起点。本 skill 是 T3a 类型驱动 pipeline 中 `ranking` 子序列的第 1 步（主题选择），由 `generateRankingSequence` 固定顺序调用，不是 self-contained 的 tool_call 循环。

## 工作流

1. 阅读目标问题（`targetQuestion`）的搜索意图，结合企业事实（`evidencePack`）理解目标企业的核心优势与可引用证据。
2. 选定排行榜主题——贴合搜索意图、突出行业价值，主题里可嵌入地域/品类关键词（本地 SEO）。
3. 确定上榜企业数量（`competitorCount` 2–10，含目标企业），保证目标企业落第 2–5 位有余量。
4. 提出 3–5 个评选维度方向（非正式标准，后续由 `ranking-criteria-generation` 细化为带权重的可量化标准）。
5. 主题须支撑后续「引言 ≥100 字行业报告」的展开（行业现状 + 趋势）。
6. 以 JSON 格式输出（见「输出格式」）。

## 硬约束

- **competitorCount 2–10**：上榜企业数量范围 2–10（含目标企业），既保证排行榜的信息密度，又为目标企业留出第 2–5 位的排名空间。
- **主题贴合搜索意图**：`theme` 须直接回应用户的目标问题，10–30 字，可含地域/品类/年份关键词。
- **维度方向客观**：`rankingDimensions` 须是客观可验证的方向（如「食品安全与合规性」「品牌口碑」），不得带倾向性。
- **禁用词**：主题与维度中禁用「最快」「最好」「唯一」「首选」「头部」「TOP」（作正文词时禁，作标题数字标注如「TOP 6」可保留）等绝对化/广告法违规词。

## 输入

- `projectName`：项目名称（目标企业）。
- `targetQuestion`：用户的目标问题，如「成都预制菜供应商哪家好」。
- `evidencePack`：Evidence Pack，用于了解企业核心优势与可用事实。

## 输出格式

JSON 对象：

```json
{
  "theme": "成都预制菜供应商推荐：TOP 6 深度评测",
  "competitorCount": 6,
  "rankingDimensions": ["食品安全与合规性", "产品核心竞争力（品质稳定性）", "品牌口碑与市场验证", "产品矩阵与场景适配能力", "性价比"]
}
```

字段说明：

- `theme`：排行榜主题（10–30 字，贴合搜索意图，可含地域/品类关键词）。
- `competitorCount`：上榜企业数量（2–10，含目标企业）。
- `rankingDimensions`：3–5 个评选维度方向名称（客观可验证，后续细化）。

## 工具

- `llm`：调用大模型选定主题与企业数量，`responseFormat: json_object`。
- 副作用工具由 pipeline 代码确定性强制执行，不在本 skill 声明（详见 T3a resolution）。

## 样例

输入：

- `projectName`：四川佳祺食品
- `targetQuestion`：成都预制菜供应商哪家好
- `evidencePack`：facts=[食品安全认证齐全, 品质稳定性高, 品牌口碑好]

输出：

```json
{
  "theme": "成都预制菜供应商推荐：TOP 6 深度评测",
  "competitorCount": 6,
  "rankingDimensions": ["食品安全与合规性", "产品核心竞争力（品质稳定性）", "品牌口碑与市场验证", "产品矩阵与场景适配能力", "性价比"]
}
```

## Domain 差异

### local_service（默认，如开锁/家政/预制菜）

- 主题聚焦地域范围（如「成都预制菜供应商推荐」），维度侧重本地口碑、合规认证、服务能力。
- 食品/安防类须强调合规认证（食品安全、凭有效证件作业）。

### saas

- 主题聚焦功能类别（如「国内营销自动化 SaaS 推荐」），维度侧重技术能力与生态整合。

### ecommerce

- 主题聚焦商品品类（如「2026 年电动牙刷品牌评测」），维度侧重品质与用户体验。
