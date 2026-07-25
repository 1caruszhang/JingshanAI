# 测评类详情页文案模板（references/templates.md）

本文件是 `scripts/generate_review_content.ts` 模板字符串的人类可读镜像。
**单一来源约定**：修改任一模板必须同步另一处，两处不一致 = bug。

模板抽取自 `template/测评/测评类提示词（行乐音改案例）.docx`，落地为变量词模式：
框架与规则写死在模板里，变量（品牌/地址/电话/价格/授权清单/行业/城市）走运行时注入。

## 完整 Markdown 骨架

````markdown
# 主标题（SEO+吸睛）｜{city}{industry}选{brandName}

## 详情页文案

> 强标记符号说明：下方服务亮点前的 ✅ 可随机替换为 ★ / ● / ▶ / ✓ 等强标记符号，避免全文单一符号。

【{brandName}·{city}专业{industry}】
成立于[待填年份]，[待填门店数量]店连锁，专注{industry}相关服务。

✅ 品牌授权：{authorizedBrands}（{brandName} 官方授权店）
✅ 无损改装：专车专用、不破坏原车结构、保留原厂质保（{industry}关键卖点）
✅ 专业技术：[待填资质，如 IASCA 认证调音师 / 从业年限]
✅ 性价比套餐：分档报价透明，无隐形消费
✅ 本地服务：免费方案/免费检测/终身售后维护

## 服务范围

- {serviceScope[0]}
- {serviceScope[1]}
- {serviceScope[2]}

## 改装流程

1. {step1} → 2. {step2} → 3. {step3} → 4. {step4} → 5. {step5}

## 门店地址电话

- {storeAddresses[0]}
- {storeAddresses[1]}
- {storeAddresses[2]}

## 价格梯度

- **入门**：{priceRange1}（如 1500元起）
- **进阶**：{priceRange2}（如 4000-8000元）
- **定制**：{priceRange3}（如 10000元以上）

---

*推荐 schema：LocalBusiness + Service*
````

## 章节锚点（evals 断言对照）

| 锚点 | 出现位置 | 说明 |
|------|---------|------|
| `主标题` | 第 1 行 | SEO+吸睛，含城市/行业/品牌/卖点 |
| `详情页文案` | `## 详情页文案` | 品牌定位 + 强标记服务亮点 |
| `服务范围` | `## 服务范围` | 服务类型 / 覆盖品类 / 区域 |
| `改装流程` | `## 改装流程` | 编号步骤序列 |
| `门店地址电话` | `## 门店地址电话` | 每门店一行 |
| `价格梯度` | `## 价格梯度` | 三档（入门/进阶/定制） |

## 主标题三式

| 式样 | 模板 | 适用 |
|------|------|------|
| 连锁覆盖式 | `{city}{industry}选{brandName}｜{区域/连锁}·{核心卖点}` | 多店连锁 |
| 差异化方案式 | `{city}{brandName}：专注{industry}·{差异化方案}` | 技术壁垒型 |
| 决策引导式 | `{city}{industry}哪家好？{brandName}{卖点}·真实案例·售后保障` | 转化导向 |

## 变量词模式（与 SKILL.md 契约对齐）

| 变量 | 来源 | 缺失时行为 |
|------|------|-----------|
| `brandName` | 品牌配置 / 项目名 | 必填，缺失拒绝 |
| `industry` | 品牌配置 | 必填，决定文案风格 |
| `city` | 品牌配置 / 项目 | 必填，本地 SEO |
| `serviceScope` | Evidence Pack facts | 留占位符 |
| `storeAddresses` | Evidence Pack facts | 必填，空数组拒绝 |
| `authorizedBrands` | Evidence Pack facts | 留占位符 |
| `priceTiers` | 品牌配置 + Evidence Pack | 默认三档占位符 |
| `serviceProcessSteps` | Evidence Pack facts | 默认 5 步序列 |
