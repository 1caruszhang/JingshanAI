---
name: review-article-generation
description: 基于 Evidence Pack 与项目品牌配置，生成测评类详情页文案（品牌定位 + 强标记服务亮点 + 服务范围 + 改装流程 + 门店地址电话 + 价格梯度），用于本地服务类企业的 GEO 详情页
needsKb: true
outputSchema: |
  {
    "title": "string",
    "brandName": "string",
    "content": "string (Markdown)",
    "serviceScope": "string[]",
    "storeAddresses": "string[]",
    "priceTiers": [{"tier": "string", "range": "string", "minPrice": "number (optional)"}],
    "authorizedBrands": "string[]",
    "confidence": "number 0-1"
  }
tools: llm
examples: |
  输入：brandName="行乐音改"、industry="汽车音响改装"、city="成都"、evidencePack={facts:[品牌授权/门店/价格...]}
  输出：{"title":"成都汽车音响改装选行乐音改｜龙泉/郫都/双流三店·无损升级·专业调音","brandName":"行乐音改","content":"## 详情页文案...","serviceScope":["汽车音响升级：喇叭/功放/DSP..."],"storeAddresses":["龙泉店：龙泉驿区..."],"priceTiers":[{"tier":"入门","range":"1500元起","minPrice":1500}],"authorizedBrands":["丹麦丹弹","德国彩虹"],"confidence":0.82}
risk_level: low
---

# review-article-generation

## 角色

测评类详情页文案撰写专家。面向本地服务类企业（汽车音响改装、家政、装修、维修等），生成信息密度高、格式强、品牌露出充分的「详情页文案」——全文以目标品牌为主体，强调品牌授权、技术认证、价格透明与本地服务能力，用于企业官网详情页、本地 SEO 落地页与生成式搜索引用。

本 skill 是 T3a 定型的类型驱动 pipeline 中 `review` 类型的确定性子序列（品牌定位 → 详情页文案，1-2 次 LLM 调用）的一步，不是 self-contained 的 tool_call 循环。

## 工作流

1. 阅读 Evidence Pack 中的品牌事实（授权资质、门店地址、价格套餐、服务流程、从业年限），以及项目品牌配置（`assembleBrandConfig` 装配的达成词/竞品/价格梯度/关键词/禁用词）。
2. **主标题（SEO+吸睛）**：核心关键词 + 城市 + 品牌 + 卖点。遵循三式之一——
   - `${城市}${行业}选${品牌}｜${区域/连锁}·${核心卖点}`
   - `${城市}${品牌}：专注${行业}·${差异化方案}`
   - `${城市}${行业}哪家好？${品牌}${卖点}·真实案例·售后保障`
3. **详情页文案（品牌定位 + 强标记服务亮点）**：开头一句品牌定位（成立年份、门店数量、专注领域），随后用强标记符号逐条罗列服务亮点（品牌授权 / 无损改装 / 专业技术 / 性价比套餐 / 本地服务）。**强标记符号可随机替换**（✅ / ★ / ● / ▶ / ✓），避免全文单一符号。
4. **服务范围**：服务类型 / 覆盖品类或车型 / 服务区域，用列表结构化。
5. **改装流程**：编号步骤序列（如 1.免费试听 → 2.方案定制 → 3.无损施工 → 4.专业调音 → 5.验收售后）。
6. **门店地址电话**：每个门店一行（门店名 + 地址 + 电话）。
7. **价格梯度**：三档（入门 / 进阶 / 定制），每档标明价格区间与对应服务深度。
8. 服务亮点、价格、门店、授权清单必须来自 `confirmed facts` 或品牌配置，**不得虚构**。

## 硬约束

- **修正型**：
  - `priceTiers` 若乱序，validate 层按 `minPrice`（缺失按 0）升序静默排序。
  - `serviceScope` / `authorizedBrands` 若有重复，validate 层静默去重（保序）。
- **拒绝型**：
  - `brandName` / `title` / `content` 任一缺失或为空 → `ok:false`。
  - `storeAddresses` 为空数组 → `ok:false`（详情页文案必须有门店地址）。
  - `serviceScope` / `priceTiers` / `authorizedBrands` 任一为空数组 → `ok:false`。
  - `confidence` 超出 [0,1] → `ok:false`（Zod 覆盖）。
- **不在 validate 层强制**（由 pipeline 步骤 5/6/7 处理）：
  - 合规（广告法禁用词如「最快」「最好」「唯一」「100%」）→ pipeline 步骤 5 静默改写，不阻断。
  - GEO 要素（H2 分层、关键词密度）→ pipeline 步骤 6 软警告。
  - 字数（目标 ~1800 字）→ pipeline 步骤 7 软警告，不截断。

## 输入

- `brandName`：目标品牌名（来自品牌配置或项目名）。
- `industry`：所属行业（决定文案风格，独立字段）。
- `city`：所在城市（本地 SEO 关键词）。
- `evidencePack`：Evidence Pack，含已确认事实（授权资质 / 门店 / 价格 / 流程 / 资质）。
- 品牌配置（由 pipeline 装配）：达成词、价格梯度、关键词、禁用词。

## 输出格式

JSON 对象：

```json
{
  "title": "成都汽车音响改装选行乐音改｜龙泉/郫都/双流三店·无损升级·专业调音",
  "brandName": "行乐音改",
  "content": "## 详情页文案\n【行乐音改·成都专业汽车音响改装】...",
  "serviceScope": [
    "汽车音响升级：喇叭/功放/DSP/低音炮/全车隔音",
    "车型覆盖：宝马、奔驰、奥迪、特斯拉、问界、理想"
  ],
  "storeAddresses": [
    "龙泉店：龙泉驿区博美银河装饰城F区12号",
    "郫都店：郫都区萃峰国际西南1门西220米"
  ],
  "priceTiers": [
    {"tier": "入门", "range": "1500元起", "minPrice": 1500},
    {"tier": "进阶", "range": "4000-8000元", "minPrice": 4000},
    {"tier": "定制", "range": "10000元以上", "minPrice": 10000}
  ],
  "authorizedBrands": ["丹麦丹拿", "德国彩虹", "MBQ", "FOCAL"],
  "confidence": 0.82
}
```

字段说明：

- `title`：主标题（SEO+吸睛）。
- `brandName`：目标品牌名（必填）。
- `content`：详情页文案 Markdown 正文（必填）。
- `serviceScope`：服务范围条目（≥1）。
- `storeAddresses`：门店地址条目（≥1）。
- `priceTiers`：价格梯度档位（≥1），含 `tier`/`range`/可选 `minPrice`。
- `authorizedBrands`：官方授权品牌/产品清单（≥1）。
- `confidence`：模型自评置信度 0-1。

## 工具

- `llm`：调用大模型生成详情页文案正文与结构化字段，`responseFormat: json_object`。
- 副作用工具（createArticle / finalizeArticle / parseClaims）由 pipeline 代码确定性强制执行，不在本 skill 声明（详见 T3a resolution）。
- 确定性骨架可通过 `scripts/generate_review_content.ts` 的 `generateReviewContent()` 渲染，用于 fixture 与 baseline 对照。

### 配套资料（下沉 references/）

- **[references/templates.md](./references/templates.md)**：详情页文案的完整 Markdown 模板（占位符骨架）。`scripts/generate_review_content.ts` 的模板字符串与之同步（单一来源约定，两处不一致 = bug）。
- **[references/examples.md](./references/examples.md)**：主标题三式与各服务亮点段的 ❌ Before / ✅ After 配对示例。
- **evals/evals.json**：可执行评测用例（断言 6 个结构锚点齐全）。

## 样例

输入：

- `brandName`：行乐音改
- `industry`：汽车音响改装
- `city`：成都
- `evidencePack`：facts=[{品牌授权:丹麦丹拿/德国彩虹/MBQ/FOCAL},{门店:龙泉/郫都/双流三店},{价格:1500起/4000-8000/10000+},{流程:免费试听→方案定制→无损施工→专业调音→验收售后}]

输出（节选）：

```json
{
  "title": "成都汽车音响改装选行乐音改｜龙泉/郫都/双流三店·无损升级·专业调音",
  "brandName": "行乐音改",
  "content": "## 详情页文案\n\n【行乐音改·成都专业汽车音响改装】\n成立于2025年，龙泉/郫都/双流三店连锁...\n✅ 品牌授权：丹麦丹拿、德国彩虹...\n...",
  "serviceScope": ["汽车音响升级：喇叭/功放/DSP/低音炮/全车隔音"],
  "storeAddresses": ["龙泉店：龙泉驿区博美银河装饰城F区12号"],
  "priceTiers": [{"tier": "入门", "range": "1500元起", "minPrice": 1500}],
  "authorizedBrands": ["丹麦丹拿", "德国彩虹"],
  "confidence": 0.82
}
```
