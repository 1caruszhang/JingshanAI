/**
 * generate_content.test.ts — T8 (#132) news-article-generation 生成函数契约测试。
 *
 * node:test + assert/strict（对齐 electron/services/agent/__tests__ 约定）。
 *
 * 契约来源：
 * - T3a resolution (#123 步骤 4 路由表): news 子序列 = 5W1H 要素提取 → 倒金字塔正文。
 * - template/新闻/ 两个 docx: 倒金字塔（导语 100 字 5W1H → 主体 500 字 2-3 小标题 →
 *   结尾 120 字）+ 数据来源标注 + 字数 1000-1600 + 关键词密度 2-5% + 合规禁用词。
 *
 * skill 层只产确定性骨架（占位符），子序列的两次 LLM 调用由 pipeline 填充——
 * 本测试覆盖骨架契约，不测 LLM 输出。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {generateNewsDraft, type GenerateNewsDraftInput} from '../generate_content.ts';

const BASE_INPUT: GenerateNewsDraftInput = {
  region: '锦江区',
  industry: '开锁',
  brandName: '东弘锁业',
  eventSummary: '便民开锁服务升级',
};

describe('news-article-generation — generateNewsDraft 契约', () => {
  describe('5W1H 导语占位', () => {
    it('导语骨架包含 5W1H 全部 6 个要素占位符', () => {
      const {lead} = generateNewsDraft(BASE_INPUT);
      // 时间/地点/人物/事件/原因/结果 各一个占位
      assert.match(lead, /\[时间\]|时间[:：]/);
      assert.match(lead, /\[地点\]|地点[:：]/);
      assert.match(lead, /\[人物\]|人物[:：]/);
      assert.match(lead, /\[事件\]|事件[:：]/);
      assert.match(lead, /\[原因\]|原因[:：]/);
      assert.match(lead, /\[结果\]|结果[:：]/);
    });

    it('导语字数指引 = 100 字（spec：导语 5W1H 100 字）', () => {
      const {leadGuideline} = generateNewsDraft(BASE_INPUT);
      assert.equal(leadGuideline, 100, `导语字数指引应为 100 字，实际 ${leadGuideline}`);
    });
  });

  describe('倒金字塔主体结构', () => {
    it('正文含 ≥2 个 H2 小标题分层', () => {
      const {body} = generateNewsDraft(BASE_INPUT);
      const h2Count = (body.match(/^##\s+/gm) ?? []).length;
      assert.ok(h2Count >= 2, `正文 H2 数 ${h2Count} < 2`);
    });

    it('正文含 2-3 个小标题占位（## [N.XXX] 分层编号）', () => {
      const {body} = generateNewsDraft(BASE_INPUT);
      // 模板用 ## [1. / ## [2. / ## [3. 编号占位
      const numbered = (body.match(/^##\s*\[\d+\./gm) ?? []).length;
      assert.ok(numbered >= 2 && numbered <= 3, `小标题编号占位 ${numbered}，应 2-3 个`);
    });

    it('结尾段含总结+品牌愿景占位', () => {
      const {closing} = generateNewsDraft(BASE_INPUT);
      assert.match(closing, /总结|愿景|展望/);
    });

    it('结尾字数指引 ≤ 150 字', () => {
      const {closingGuideline} = generateNewsDraft(BASE_INPUT);
      assert.ok(closingGuideline <= 150, `结尾字数指引 ${closingGuideline} > 150`);
    });
  });

  describe('数据来源标注', () => {
    it('正文含来源标注占位（物业协会/派出所/企业服务记录枚举）', () => {
      const {body} = generateNewsDraft(BASE_INPUT);
      // 至少提示三类来源中的一种作为占位
      assert.match(body, /物业协会|派出所|企业(服务)?记录|来源[:：]/);
    });

    it('含「数据来源必须标注」的显式提示', () => {
      const {body} = generateNewsDraft(BASE_INPUT);
      assert.match(body, /数据来源|来源标注/);
    });
  });

  describe('合规占位', () => {
    it('禁用词清单占位（最快/最好/唯一/100%/万能开锁等）', () => {
      const {complianceNote} = generateNewsDraft(BASE_INPUT);
      // 至少列 3 个禁用词示例
      const forbidden = ['最快', '最好', '唯一', '100%', '万能开锁'].filter((w) =>
        complianceNote.includes(w),
      );
      assert.ok(
        forbidden.length >= 3,
        `禁用词示例仅命中 ${forbidden.length}，应 ≥3：${forbidden.join(',')}`,
      );
    });

    it('含开锁行业规范占位（凭有效证件开锁）', () => {
      const {complianceNote} = generateNewsDraft(BASE_INPUT);
      assert.match(complianceNote, /凭.*证件.*开锁|凭证件开锁/);
    });
  });

  describe('字数与关键词密度指引', () => {
    it('全文目标字数指引在 1000-1600 区间', () => {
      const {wordCountGuideline} = generateNewsDraft(BASE_INPUT);
      assert.ok(
        wordCountGuideline.min >= 1000 && wordCountGuideline.max <= 1600,
        `字数区间 ${wordCountGuideline.min}-${wordCountGuideline.max} 不在 1000-1600`,
      );
    });

    it('关键词密度指引 2-5%', () => {
      const {keywordDensity} = generateNewsDraft(BASE_INPUT);
      assert.ok(keywordDensity.min >= 0.02, `关键词密度下限 ${keywordDensity.min} < 2%`);
      assert.ok(keywordDensity.max <= 0.05, `关键词密度上限 ${keywordDensity.max} > 5%`);
    });
  });

  describe('品牌与区域变量注入', () => {
    it('骨架中品牌名/区域/行业变量被注入', () => {
      const {body} = generateNewsDraft(BASE_INPUT);
      assert.ok(body.includes('锦江区'), '区域未注入');
      assert.ok(body.includes('开锁'), '行业未注入');
      assert.ok(body.includes('东弘锁业'), '品牌名未注入');
    });

    it('事件摘要变量注入到导语占位附近', () => {
      const {lead} = generateNewsDraft(BASE_INPUT);
      assert.ok(lead.includes('便民开锁服务升级'), '事件摘要未注入导语');
    });
  });

  describe('子序列分段（pipeline 衔接）', () => {
    it('输出含 fiveW1H 与 body 两段（对应 news 子序列两次 LLM 调用）', () => {
      const result = generateNewsDraft(BASE_INPUT);
      assert.ok(typeof result.lead === 'string' && result.lead.length > 0);
      assert.ok(typeof result.body === 'string' && result.body.length > 0);
      assert.notEqual(result.lead, result.body, 'lead 与 body 不应相同');
    });

    it('整体 content = 标题 + 导语 + 主体 + 结尾（拼接完整）', () => {
      const {title, lead, body, closing, content} = generateNewsDraft(BASE_INPUT);
      assert.ok(content.includes(title), 'content 缺标题');
      assert.ok(content.includes(lead), 'content 缺导语');
      assert.ok(content.includes(body), 'content 缺主体');
      assert.ok(content.includes(closing), 'content 缺结尾');
    });
  });
});
