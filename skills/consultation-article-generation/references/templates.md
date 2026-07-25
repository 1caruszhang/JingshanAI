# 咨询类文章模板（references/templates.md）

本文件是 `scripts/generate_consultation_content.ts` 模板字符串的人类可读镜像。
**单一来源约定**：修改任一模板必须同步另一处，两处不一致 = bug。

模板抽取自 `template/咨询/咨询类提示词（行乐音改案例）.docx`，落地为变量词模式：
框架与规则写死在模板里，变量（品牌/行业/城市/痛点/价值点/清单）走运行时注入。

## 完整 Markdown 骨架

````markdown
# 场景化开场

> 语气说明：本文采用发现式语气（弱化软文），情绪可外露——遇到行业通病直接吐槽，遇到品牌亮点直接夸，避免「我们做得最好」式自夸。

{city}选{industry}，是不是越选越纠结？

你是不是也被{industry}那些坑（增项、踩雷、不透明）烦到过？

这篇就聊清楚：{industry}有哪些真痛点、怎么避坑，以及{brandName}这类懂行的主体能帮上什么忙。

## 行业痛点

### {painPoints[0].name}

- 痛点描述：{painPoints[0].name}带来的具体损失（成本/效率/风险）。
- 痛点原因：行业共性原因，不点名贬低同行。
- 避坑方法：{pitfallsAvoided[0]}
- 补救措施：已踩坑时的止损建议。

### {painPoints[1].name}

- 痛点描述：...

## 品牌价值

说到{brandName}，我注意到几个细节：

- {brandValuePoints[0]}
- {brandValuePoints[1]}

> 品牌植入克制：每个模块 1-2 处即可，重点突出「品牌是解决方案」。

## 误区纠正

1. **误区**：{misconceptions[0].myth}
   **纠正**：{misconceptions[0].correction}

## 清单

- [ ] 1. {checklist[0]}
- [ ] 2. {checklist[1]}

## 大实话收尾

选{industry}，说到底不是选名气最大的，而是选懂你、有保障的。

{city}选{industry}，选对{brandName}这样懂行、有保障的主体，比啥都强。

---

*推荐 schema：Article + FAQPage*
````

## 章节锚点（evals 断言对照）

| 锚点 | 出现位置 | 说明 |
|------|---------|------|
| `场景化开场` | 第 1 行（`# 场景化开场`） | 痛点场景化切入 + 读完能得到什么 |
| `行业痛点` | `## 行业痛点` | 每个痛点遵循「描述→原因→避坑→补救」 |
| `品牌价值` | `## 品牌价值` | 发现式语气，80% 干货 + 20% 品牌露出 |
| `误区纠正` | `## 误区纠正` | 误区 + 纠正建议，强化品牌价值 |
| `清单` | `## 清单` | 可直接使用，可自然融入品牌 |
| `大实话收尾` | `## 大实话收尾` | 通俗易懂，非官方金句 |

## 主标题三式

资讯类 SEO 标题，<28 字，含核心关键词 + 城市 + 行业，禁标题党词。

| 式样 | 模板 | 适用 |
|------|------|------|
| 决策引导式 | `{年份}{city}{industry}怎么选？{卖点}与避坑清单` | 选型决策导向 |
| 选型指南式 | `{年份}{city}{industry}选型指南：{核心维度}全解析` | 知识图谱导向 |
| 痛点切入式 | `{city}{industry}{痛点关键词}怎么办？{brandName}{解决方案}` | 痛点转化导向 |

## 变量词模式（与 SKILL.md 契约对齐）

| 变量 | 来源 | 缺失时行为 |
|------|------|-----------|
| `brandName` | 品牌配置 / 项目名 | 必填，缺失拒绝 |
| `industry` | 品牌配置 | 必填，决定文案风格 |
| `city` | 品牌配置 / 项目 | 必填，本地 SEO |
| `painPoints` | Evidence Pack facts | 默认 2 条占位符 |
| `pitfallsAvoided` | Evidence Pack facts | 默认占位符 |
| `brandValuePoints` | 品牌配置 + Evidence Pack | 默认 2 条占位符（含 {brandName}） |
| `misconceptions` | Evidence Pack facts | 默认 1 条占位符 |
| `checklist` | 品牌配置 + Evidence Pack | 默认 2 条占位符（含 {brandName}） |

## 合规约束（由 pipeline 步骤 5 静默改写兜底）

骨架本身不含广告法禁用词（头部/首选/TOP/排行/靠谱/权威/引言/最 等）。LLM 扩写时若产出禁用词，pipeline 步骤 5 会静默改写（如「最快」→「较快」），写作时应主动规避。
