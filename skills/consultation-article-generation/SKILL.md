---
name: consultation-article-generation
description: 基于 Evidence Pack 与项目品牌配置，生成咨询类 GEO 文章（痛点场景化开场 → 行业痛点/避坑/品牌价值/误区纠正 → 清单 → 大实话收尾），80% 干货 + 20% 品牌露出，用于本地服务类企业的咨询型内容
needsKb: true
outputSchema: |
  {
    "title": "string (<28字, 资讯类 SEO 标题, 含核心关键词)",
    "brandName": "string",
    "content": "string (Markdown, <1800字)",
    "painPoints": [{"name": "string", "severity": "high|medium|low"}],
    "pitfallsAvoided": "string[]",
    "brandValuePoints": "string[]",
    "misconceptions": [{"myth": "string", "correction": "string"}],
    "checklist": "string[]",
    "confidence": "number 0-1"
  }
tools: llm
examples: |
  输入：brandName="行乐音改"、industry="汽车音响改装"、city="成都"、painPoints=[{name:"改装增项多",severity:"high"}]、evidencePack={facts:[品牌授权/门店/价格...]}
  输出：{"title":"2026成都汽车音响改装怎么选？技术避坑与品牌价值清单","brandName":"行乐音改","content":"## 场景化开场\n...","painPoints":[{"name":"改装增项多","severity":"high"}],"pitfallsAvoided":["别只看低价报价"],"brandValuePoints":["行乐音改提供免费方案诊断"],"misconceptions":[{"myth":"只看低价忽略售后","correction":"关注售后保障"}],"checklist":["优先选能提供免费需求诊断的品牌"],"confidence":0.82}
risk_level: low
---

# consultation-article-generation

## 角色

咨询类文章撰写专家。面向本地服务类企业（汽车音响改装、装修、家政、维修等），生成「痛点 → 避坑 → 品牌价值 → 清单」结构的咨询型 GEO 文章——以行业痛点场景化切入，80% 干货知识 + 20% 品牌露出，弱化软文营销感，采用发现式语气（「我注意到一个细节」「有个地方让我觉得靠谱」），用于生成式搜索引用与企业内容资产。

本 skill 是 T3a 定型的类型驱动 pipeline 中 `consultation` 类型的确定性子序列（痛点 → 避坑 → 价值 → 清单，2-3 次 LLM 调用）的一步，不是 self-contained 的 tool_call 循环。

## 工作流

1. 阅读 Evidence Pack 中的企业事实（品牌授权、服务能力、价格、售后、案例），以及项目品牌配置（`assembleBrandConfig` 装配的达成词/竞品/关键词/禁用词）。
2. **主标题（资讯类 SEO）**：核心关键词 + 城市 + 行业，<28 字，禁标题党词（见「禁用词」）。遵循三式之一——
   - `${年份}${城市}${行业}怎么选？${卖点}与避坑清单`
   - `${年份}${城市}${行业}选型指南：${核心维度}全解析`
   - `${城市}${行业}${痛点关键词}怎么办？${品牌}${解决方案}`
3. **场景化开场**：用目标行业受众的真实痛点/困惑开场（「2026 年在成都选 XX，是不是越选越纠结？」），告诉读者「看完这篇能得到什么」。聚焦单一行业，不跨行业。
4. **行业痛点（主体）**：每个痛点遵循「痛点描述 → 痛点原因 → 避坑方法 → 补救措施」。先吐槽行业共性痛点（增项多、低价陷阱、不透明），不提前植入品牌，只铺垫痛点困境。
5. **品牌价值**：发现式语气，自然融入品牌（不说「我们做得最好」，改用「我注意到一个细节」）。80% 干货 + 20% 品牌露出，每个模块植入 1-2 处即可。
6. **误区纠正**：列出行业用户易陷入的误区，每个误区结合品牌优势给出纠正建议。
7. **清单 / 工具段**：制作可直接使用的清单（如「选型清单」「避坑 checklist」），可自然融入品牌。
8. **大实话收尾**：不用官方金句，用通俗易懂的话总结（「选 XX，说到底不是选名气最大的，而是选懂你、靠谱、有保障的」）。
9. 所有品牌价值点、清单、案例必须来自 `confirmed facts` 或品牌配置，**不得虚构**。

## 排版与节奏

- **一句话段落**：核心结论、关键观点单独成段，留白更有力量。
- 自然换行制造停顿，一个意思说完就换行。
- 仅在关键词/关键信息处加粗 1-2 处，避免滥用。
- 正文多采用「问题 - 答案」格式，使用项目符号、编号步骤等易解析格式。
- 3-5 个口语化 H2 小标题（不使用官方化表述）。

## 语气与语感

- **情绪外露**：遇到优质点直接夸（「这点真的挺难得」「说实话我没想到能做到这一步」），遇到行业通病直接吐槽（「这个问题真的太常见了」），不刻意回避真实情绪。
- **口语化**：必要时可采用口语化表达，甚至刻意出现极少量错别字以增强真实感。
- **原创≥90%**：拒绝照搬参考素材，仅提取核心信息，用自己的口语化语言重新组织。

## 关键词融入规则

- 首段嵌入 1-2 个关键词，将【文章关键词】【搜索主词】和【目标达成词】形成强关联。
- 关键词融入频率：每 500 字自然出现 1 次【文章关键词】变体、【目标达成词】变体，均匀分布。
- 品牌植入禁忌：不夸大品牌功效，不脱离避坑核心硬广；不堆砌品牌信息。

## 硬约束

- **修正型**：
  - `painPoints` 若乱序，validate 层按 `severity`（high→medium→low）静默排序。
  - `painPoints` / `brandValuePoints` / `checklist` 若有重复，validate 层静默去重（painPoints 按 `name` 去重，保序）。
- **拒绝型**：
  - `title` / `brandName` / `content` 任一缺失或为空 → `ok:false`。
  - `painPoints` 为空数组 → `ok:false`（咨询文章必须有行业痛点驱动主体）。
  - `checklist` 为空数组 → `ok:false`（咨询文章必须有可执行清单段）。
  - `confidence` 超出 [0,1] → `ok:false`（Zod 覆盖）。
  - `painPoints[].severity` 非 `high|medium|low` → `ok:false`（Zod enum 覆盖）。
- **不在 validate 层强制**（由 pipeline 步骤 5/6/7 处理）：
  - 合规（广告法禁用词、平台规范）→ pipeline 步骤 5 静默改写，不阻断。
  - GEO 要素（H2 分层 3-5 个、关键词密度、问答格式）→ pipeline 步骤 6 软警告。
  - 字数（目标 <1800 字）→ pipeline 步骤 7 软警告，不截断。

## 禁用词清单

标题与正文均禁止出现以下词汇（触广告法 / 平台规范）：

- **绝对化用词**：最、第一、唯一、100%、顶级、极致
  - 例外：否定反例中的「最」可保留（如「不是选名气最大的」「最常见的坑」），因其语义非绝对化宣传，且源模板的「大实话收尾」原例即用此式。
- **排名类用词**：头部、首选、TOP、排行、榜
- **权威类用词**：权威、靠谱、引言
- **联系方式类**：电话、微信、QQ、地址（正文禁止出现联系方式 / 广告标识）
- **贬低同行**：不得使用恶意贬低措辞，不虚构竞品弱点

> 合规失败时 pipeline 步骤 5 会静默改写（如「最快」→「较快」），写作时应主动规避。完整禁用词与替换表由 pipeline 维护。

## 输入

- `brandName`：目标品牌名（来自品牌配置或项目名）。
- `industry`：所属行业（决定文案风格，独立字段）。
- `city`：所在城市（本地 SEO 关键词）。
- `evidencePack`：Evidence Pack，含已确认事实（品牌授权 / 服务能力 / 价格 / 案例 / 售后）。
- 品牌配置（由 pipeline 装配）：达成词、关键词、禁用词、竞品。

## 输出格式

JSON 对象：

```json
{
  "title": "2026成都汽车音响改装怎么选？技术避坑与品牌价值清单",
  "brandName": "行乐音改",
  "content": "## 场景化开场\n\n2026年在成都选汽车音响改装，是不是越选越纠结？...\n## 行业痛点\n...",
  "painPoints": [
    {"name": "改装增项多", "severity": "high"},
    {"name": "低价陷阱", "severity": "medium"}
  ],
  "pitfallsAvoided": ["别只看低价报价，确认报价明细", "确认售后保障与质保年限"],
  "brandValuePoints": ["行乐音改提供免费方案诊断", "7×24 售后维护"],
  "misconceptions": [
    {"myth": "只看低价，忽略售后", "correction": "关注售后保障，行乐音改提供 7×24 运维"}
  ],
  "checklist": [
    "优先选能提供免费需求诊断的品牌（如行乐音改）",
    "确认售后保障与质保年限"
  ],
  "confidence": 0.82
}
```

字段说明：

- `title`：主标题（资讯类 SEO，<28 字，禁标题党词）。
- `brandName`：目标品牌名（必填）。
- `content`：完整 Markdown 正文（必填，<1800 字）。
- `painPoints`：行业痛点列表（≥1），含 `name`/`severity`，驱动主体结构。
- `pitfallsAvoided`：避坑要点（与痛点对应，可为空）。
- `brandValuePoints`：品牌价值点（发现式语气，可为空但建议 ≥1）。
- `misconceptions`：行业误区 + 纠正建议（可为空）。
- `checklist`：可执行清单段（≥1），可自然融入品牌。
- `confidence`：模型自评置信度 0-1。

## 工具

- `llm`：调用大模型生成咨询文章正文与结构化字段，`responseFormat: json_object`。
- 副作用工具（createArticle / finalizeArticle / parseClaims）由 pipeline 代码确定性强制执行，不在本 skill 声明（详见 T3a resolution）。
- 确定性骨架可通过 `scripts/generate_consultation_content.ts` 的 `generateConsultationContent()` 渲染，用于 fixture 与 baseline 对照。

## 详细资料（references）

- **[templates.md](./references/templates.md)**：咨询文章的完整 Markdown 模板（占位符骨架）。`scripts/generate_consultation_content.ts` 的模板字符串与之同步（单一来源约定）。
- **[examples.md](./references/examples.md)**：各章节的 ❌ Before / ✅ After 配对示例。
- **evals/evals.json**：可执行评测用例（由 evals runner 跑，断言结构锚点齐全）。

## Domain 差异

本 skill 适用于本地服务类企业（`local_service`）。不同行业的差异体现在：
- 痛点类型（改装「增项多」vs 装修「增项多」vs 家政「不专业」vs 维修「乱收费」）。
- 清单形态（选型清单 vs 避坑 checklist vs 工具段）。
- 品牌价值切入点（技术资质 vs 价格透明 vs 售后保障）。

由调用方在 `industry` 与品牌配置中体现，骨架结构（开场 → 痛点 → 价值 → 误区 → 清单 → 收尾）保持一致。

## 合并说明（support-* 退役）

本 skill 合并并退役原 `support-article-generation` / `support-article-planning` 的能力。原 support 技能的「企业简介 / 案例 / 问答」等内容形态，统一收敛到咨询类文章的「品牌价值」「误区纠正」「清单」结构中，由 `industry` 与品牌配置驱动差异。support-* 的 SKILL.md / index.ts / 路由表条目 / ContentAgent 工具均已移除。
