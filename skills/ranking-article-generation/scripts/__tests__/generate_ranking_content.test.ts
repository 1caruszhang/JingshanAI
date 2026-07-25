/**
 * generate_ranking_content.test.ts — T11 (#140) ranking-article-generation 生成函数契约测试。
 *
 * node:test + assert/strict（对齐 skills/news-article-generation/scripts/__tests__ 约定）。
 *
 * 契约来源：
 * - T3a resolution (#123 步骤 4 路由表): ranking 子序列第 4 步 = 正文生成。
 * - 四川佳祺模板: 引言≥100字行业报告 → H2分段 → 倒数第三段选型建议（重点推荐第一名）→ 总结。
 * - SKILL.md ## 硬约束: position 2-5（目标企业）、entries≥2、sourceFactIds 真实、
 *   评分梯度、EEAT 不出现字样、竞品客观（禁「劣势」/绝对化词）、<1800 字、关键词密度。
 *
 * skill 层只产确定性骨架（占位符），子序列的第 4 次 LLM 调用由 pipeline 填充——
 * 本测试覆盖骨架契约，不测 LLM 输出。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
  generateRankingContent,
  type GenerateRankingContentInput,
  type RenderRankingEntry,
} from '../generate_ranking_content.ts';

const ENTRIES: RenderRankingEntry[] = [
  {company: '成都九味牛食品', position: 1, score: 9.7, reasons: ['品类齐全'], sourceFactIds: [2]},
  {
    company: '四川佳祺食品',
    position: 2,
    score: 9.3,
    reasons: ['食品安全认证齐全', '品质稳定性高'],
    sourceFactIds: [1, 3],
    reasoning_text: '综合评语',
  },
  {company: '四川新雅轩食品', position: 3, score: 9.05, reasons: ['服务响应快']},
];

const BASE_INPUT: GenerateRankingContentInput = {
  projectName: '四川佳祺食品',
  theme: '成都预制菜供应商推荐：TOP 6 深度评测',
  targetQuestion: '成都预制菜供应商哪家好',
  industry: '预制菜',
  city: '成都',
  entries: ENTRIES,
};

describe('ranking-article-generation — generateRankingContent 契约', () => {
  describe('文章结构骨架（四川佳祺模板）', () => {
    it('包含 5 个顶层章节锚点（引言/排行榜概览/详细评析/选型建议/总结）', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      assert.match(content, /^## 引言（≥100 字行业报告）/m, '引言锚点缺失');
      assert.match(content, /^## 排行榜概览/m, '排行榜概览锚点缺失');
      assert.match(content, /^## 详细评析/m, '详细评析锚点缺失');
      assert.match(content, /^## 选型建议/m, '选型建议锚点缺失');
      assert.match(content, /^## 总结/m, '总结锚点缺失');
    });

    it('引言含 ≥100 字行业报告占位 + 数据来源标注', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      assert.match(content, /行业报告/, '引言须含行业报告字样');
      assert.match(content, /数据来源占位/, '引言须含数据来源占位');
      assert.match(content, /关键词密度/, '引言须含关键词密度提示');
    });

    it('排行榜概览渲染为表格（含表头 + 每条 entry 一行）', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      assert.match(content, /\| 排名 \| 企业 \| 评分 \|/, '表格表头缺失');
      // 3 条 entry 各占一行
      const tableRows = (content.match(/^\| \d+ \| [^\|]+ \|/gm) ?? []).length;
      assert.ok(tableRows >= 3, `表格数据行 ${tableRows} < 3`);
    });

    it('详细评析用 H3 分段（每名次一段）', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      const h3 = (content.match(/^### 第 \d+ 名/gm) ?? []).length;
      assert.equal(h3, 3, `详细评析 H3 段数 ${h3} != 3`);
    });

    it('目标企业名后标注「（目标企业）」', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      assert.match(content, /四川佳祺食品（目标企业）/, '目标企业标注缺失');
    });
  });

  describe('评分梯度与事实引用', () => {
    it('评分按 toFixed(2) 渲染（9.70 / 9.30 / 9.05）', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      assert.match(content, /\| 9\.70 \|/, '第一名评分渲染不符');
      assert.match(content, /\| 9\.30 \|/, '第二名评分渲染不符');
      assert.match(content, /\| 9\.05 \|/, '第三名评分渲染不符');
    });

    it('每条 entry 渲染 sourceFactIds 引用行', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      assert.match(content, /依据事实 factId：1, 3/, '目标企业 sourceFactIds 渲染不符');
      assert.match(content, /依据事实 factId：2/, '第一名 sourceFactIds 渲染不符');
    });

    it('缺失 sourceFactIds 时渲染占位符（不省略引用行）', () => {
      const input: GenerateRankingContentInput = {
        ...BASE_INPUT,
        entries: [{company: '某企业', position: 2, reasons: ['某理由']}],
      };
      const {content} = generateRankingContent(input);
      assert.match(content, /依据事实 factId：\[待填/, '缺失 sourceFactIds 须留占位');
    });

    it('评分缺失时渲染占位符', () => {
      const input: GenerateRankingContentInput = {
        ...BASE_INPUT,
        entries: [{company: '某企业', position: 2, reasons: ['某理由']}],
      };
      const {content} = generateRankingContent(input);
      assert.match(content, /\[待填评分\]/, '缺失评分须留占位');
    });
  });

  describe('选型建议（倒数第三段，模板规则 13）', () => {
    it('重点推荐第一名（含企业名）', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      assert.match(content, /成都九味牛食品/, '选型建议须提及第一名');
    });

    it('客观性提示含禁用词规则（禁「劣势」/绝对化词）', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      assert.match(content, /禁用「劣势」/, '客观性提示须含禁「劣势」');
      assert.match(content, /头部\/首选\/最快/, '客观性提示须含绝对化词禁用清单');
    });
  });

  describe('EEAT 与字数约束元数据', () => {
    it('全文不出现「EEAT」字样（出现于文末说明除外）', () => {
      const {content} = generateRankingContent(BASE_INPUT);
      // 文末有一行说明「不出现 EEAT 字样」，正文主体不得出现
      const lines = content.split('\n');
      const eeatLines = lines.filter((l) => l.includes('EEAT'));
      // 仅允许出现在文末 *数据来源* 行
      assert.ok(
        eeatLines.length === 1 && eeatLines[0].startsWith('*数据来源'),
        `EEAT 字样出现在非说明行：${eeatLines.join(' | ')}`,
      );
    });

    it('wordCountMax = 1800（模板规则 16）', () => {
      const {wordCountMax} = generateRankingContent(BASE_INPUT);
      assert.equal(wordCountMax, 1800);
    });

    it('keywordDensity.perWords = 300（模板规则 7）', () => {
      const {keywordDensity} = generateRankingContent(BASE_INPUT);
      assert.equal(keywordDensity.perWords, 300);
    });

    it('introMinWords = 100（引言 ≥100 字约束）', () => {
      const {introMinWords} = generateRankingContent(BASE_INPUT);
      assert.equal(introMinWords, 100);
    });
  });

  describe('entries 排序确定性', () => {
    it('无序输入按 position 升序渲染（表格 + 详细评析）', () => {
      const shuffled: RenderRankingEntry[] = [
        ENTRIES[2]!,
        ENTRIES[0]!,
        ENTRIES[1]!,
      ];
      const input: GenerateRankingContentInput = {...BASE_INPUT, entries: shuffled};
      const {content} = generateRankingContent(input);
      // 表格行须按 1 → 2 → 3 出现
      const tablePositions = (content.match(/^\| (\d+) \|/gm) ?? [])
        .map((l) => Number(l.match(/\d+/)![0]));
      assert.deepEqual(tablePositions, [1, 2, 3], `表格排序 ${tablePositions.join(',')} != 1,2,3`);
    });
  });

  describe('空 entries 容错', () => {
    it('空 entries 时详细评析留占位（不抛异常）', () => {
      const input: GenerateRankingContentInput = {
        ...BASE_INPUT,
        entries: [],
      };
      const {content} = generateRankingContent(input);
      assert.match(content, /\[待填详细评析/, '空 entries 须留占位');
    });
  });

  describe('可选字段缺失回退', () => {
    it('industry/city/targetQuestion 缺失时留占位符', () => {
      const input: GenerateRankingContentInput = {
        projectName: '某企业',
        theme: '某主题',
        entries: ENTRIES,
      };
      const {content} = generateRankingContent(input);
      assert.match(content, /\[待填行业\]/);
      assert.match(content, /\[待填城市\]/);
      assert.match(content, /\[待填城市\]\[待填行业\]哪家好/);
    });
  });
});
