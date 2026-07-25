/**
 * generate_content.ts
 *
 * 生成 AI 高引用格式的内容骨架（Markdown）。
 * 迁移自 geo_skills/geo-citation-writer/scripts/generate_content.py：
 * 去掉 argparse CLI 包装，改为纯导出函数，供 Electron 主进程 import 调用。
 * 纯函数、确定性逻辑，无任何外部依赖。
 *
 * 【单一来源约定】本文件的模板字符串是 references/templates.md 的机器执行镜像。
 * 修改任一格式模板时，必须同步另一处。两处不一致 = bug。
 */

export type CitationContentFormat =
  | 'definition'
  | 'faq'
  | 'comparison'
  | 'howto'
  | 'statistics';

export interface GenerateContentInput {
  /** 内容格式；五种格式均有内置模板 */
  format: CitationContentFormat;
  /** 内容主题，如 "项目管理软件"、"Notion vs Asana" */
  topic: string;
}

export interface GeneratedCitationContent {
  format: CitationContentFormat;
  topic: string;
  /** Markdown 格式的内容骨架，含待填充占位符 */
  content: string;
}

const DEFINITION_TEMPLATE = `# {topic}（完整指南）

{topic}是[一句含关键属性的定义]。

## 关键特征

- [特征 1]
- [特征 2]
- [特征 3]

## {topic}的工作机制

[2–3 段机制说明]

## {topic} vs [相近术语]

| 维度 | {topic} | [相近术语] |
|------|---------|-----------|
| [因素] | [取值] | [取值] |
| [因素] | [取值] | [取值] |

## {topic}的实际应用案例

- [具体案例 1]
- [具体案例 2]

## 关于 {topic} 的常见问题

**问：[问题]？**

答：[完整、自成一体的答案]

**问：[问题]？**

答：[完整、自成一体的答案]

---

*推荐 schema：Article + FAQPage*`;

const FAQ_TEMPLATE = `# {topic} —— 常见问题解答

## 通用问题

**问：[最常见的问题]？**

答：[完整、自成一体的答案。2–5 句。不要假设上下文。]

**问：[第二个问题]？**

答：[带具体细节的答案]

## [子主题]相关问题

**问：[问题]？**

答：[答案]

## 故障排查 / 边界情况

**问：[问题]？**

答：[答案]

---

*推荐 schema：FAQPage*`;

const COMPARISON_TEMPLATE = `# {topic}：[年份]对比

## 快速答案

[品牌 A] 更适合[使用场景 A]。[品牌 B] 更适合[使用场景 B]。

## 并排对比

| 特性 | [品牌 A] | [品牌 B] |
|------|----------|----------|
| [特性 1] | [取值] | [取值] |
| [特性 2] | [取值] | [取值] |
| 定价 | [价格] | [价格] |
| 最适合 | [使用场景] | [使用场景] |

## 详细分析

### [品牌 A] 的优势

- [优势 1]
- [优势 2]

### [品牌 B] 的优势

- [优势 1]
- [优势 2]

### 该选哪个？

选 [品牌 A]，如果：
- [使用场景标准]
- [使用场景标准]

选 [品牌 B]，如果：
- [使用场景标准]
- [使用场景标准]

## 结论

[基于使用场景的 2–3 句明确推荐]

---

*推荐 schema：Article + FAQPage*`;

const HOWTO_TEMPLATE = `# 如何{topic}：分步指南

**前置条件：**[前置条件列表]
**预计耗时：**[估算]
**难度：**[简单/中等/困难]

## 第 1 步：[动词 + 结果]

[清晰指令。每步一个动作。]

✅ **预期结果：**[完成此步后用户会看到/得到什么]

## 第 2 步：[动词 + 结果]

[指令]

✅ **预期结果：**[预期结果]

[继续每一步……]

## 常见错误及规避

**[错误]：**[如何规避]

## 常见问题

**问：[关于流程的问题]？**

答：[答案]

---

*推荐 schema：HowTo + FAQPage*`;

const STATISTICS_TEMPLATE = `# 关于 {topic} 的 [N] 项关键统计（[当前年份]）

**核心发现：**[一句最有冲击力的统计]

## [子类目]统计

- **[数值]%** 的 [指标] —— [来源，年份]
- **[数量] [单位]** [发现] —— [来源，年份]
- **[数值]%** [发现] —— [来源，年份]

## [子类目]统计

[继续……]

## 方法论

[数据如何收集/来源]

## 关键结论

- [洞察 1]
- [洞察 2]
- [洞察 3]

---

*推荐 schema：Article*`;

const TEMPLATES: Record<CitationContentFormat, string> = {
  definition: DEFINITION_TEMPLATE,
  faq: FAQ_TEMPLATE,
  comparison: COMPARISON_TEMPLATE,
  howto: HOWTO_TEMPLATE,
  statistics: STATISTICS_TEMPLATE,
};

function renderTemplate(template: string, topic: string): string {
  return template.replaceAll('{topic}', topic);
}

/**
 * 按指定格式与主题生成内容骨架。
 * 五种格式均有内置模板；不再回退到 definition。
 *
 * 模板与 references/templates.md 一致，修改时同步。
 */
export function generateContent(
  input: GenerateContentInput,
): GeneratedCitationContent {
  const template = TEMPLATES[input.format];
  return {
    format: input.format,
    topic: input.topic,
    content: renderTemplate(template, input.topic),
  };
}
