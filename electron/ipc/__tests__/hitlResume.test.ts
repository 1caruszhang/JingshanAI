/**
 * hitlResume.test.ts
 *
 * #182/T3 §1.3: HITL resume 适配层单测——验证项目本地 decisions ↔ langchain
 * resumeValue 翻译 + interrupt_data_json 解析容错。
 *
 * 纯函数测试（无 Electron / DB 副作用），覆盖：
 *   - parseLastInterrupt：正常 / 空 / 非法 JSON / 结构异常
 *   - buildLangchainResumeValue：approve / reject / edit 三类决策翻译
 *   - extractActionRequestIds：tool_call_id 提取 + 兜底
 *
 * 对应 issue #182 acceptance #2 + #4（resume shape 对齐 + tool_call_id bug 回归）。
 */

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

import {
  parseLastInterrupt,
  buildLangchainResumeValue,
  extractActionRequestIds,
} from '../hitlResume.ts';
import type {InterruptDecisionV2} from '@/types/domain';

// ── parseLastInterrupt ──────────────────────────────────────────────────────

describe('#182 parseLastInterrupt', () => {
  it('正常解析单元素数组（常见情况）', () => {
    const json = JSON.stringify([
      {
        actionRequests: [{id: 'tc_1', name: 'commit_article', args: {projectId: 3}}],
        reviewConfigs: [{description: '为项目 3 创建 ranking 文章'}],
      },
    ]);
    const result = parseLastInterrupt(json);
    assert.ok(result !== null);
    assert.equal(result.actionRequests?.length, 1);
    assert.equal(result.actionRequests?.[0]?.id, 'tc_1');
    assert.equal(result.actionRequests?.[0]?.name, 'commit_article');
    assert.equal(result.reviewConfigs?.[0]?.description, '为项目 3 创建 ranking 文章');
  });

  it('多 interrupt 时取最后一个（最近未处理）', () => {
    const json = JSON.stringify([
      {actionRequests: [{id: 'old', name: 'old_tool'}]},
      {actionRequests: [{id: 'new', name: 'new_tool'}]},
    ]);
    const result = parseLastInterrupt(json);
    assert.equal(result?.actionRequests?.[0]?.id, 'new');
  });

  it('空数组返回 null', () => {
    assert.equal(parseLastInterrupt('[]'), null);
  });

  it('null / undefined / 空串返回 null', () => {
    assert.equal(parseLastInterrupt(null), null);
    assert.equal(parseLastInterrupt(undefined), null);
    assert.equal(parseLastInterrupt(''), null);
  });

  it('非法 JSON 返回 null（容错——不抛错）', () => {
    assert.equal(parseLastInterrupt('not json'), null);
    assert.equal(parseLastInterrupt('{broken'), null);
  });

  it('非数组 JSON 返回 null', () => {
    assert.equal(parseLastInterrupt('{"foo":"bar"}'), null);
    assert.equal(parseLastInterrupt('"string"'), null);
    assert.equal(parseLastInterrupt('42'), null);
  });
});

// ── buildLangchainResumeValue ───────────────────────────────────────────────

describe('#182 buildLangchainResumeValue', () => {
  const lastInterrupt = {
    actionRequests: [
      {id: 'tc_real_id_1', name: 'commit_article', args: {projectId: 3, articleType: 'ranking'}},
      {id: 'tc_real_id_2', name: 'review_fact', args: {factId: 10}},
    ],
  };

  it('approve 决策翻译为 {type:"approve"}（无额外字段）', () => {
    const decisions: InterruptDecisionV2[] = [{type: 'approve'}, {type: 'approve'}];
    const result = buildLangchainResumeValue(decisions, lastInterrupt);
    assert.equal(result.decisions.length, 2);
    assert.deepEqual(result.decisions[0], {type: 'approve'});
    assert.deepEqual(result.decisions[1], {type: 'approve'});
  });

  it('reject 决策翻译为 {type:"reject", message:note}', () => {
    const decisions: InterruptDecisionV2[] = [
      {type: 'reject', note: '参数不对'},
      {type: 'reject'},
    ];
    const result = buildLangchainResumeValue(decisions, lastInterrupt);
    assert.equal(result.decisions[0]?.type, 'reject');
    assert.equal(result.decisions[0]?.message, '参数不对');
    // note 缺省时 message 为 undefined
    assert.equal(result.decisions[1]?.type, 'reject');
    assert.equal(result.decisions[1]?.message, undefined);
  });

  it('edit 决策翻译为 {type:"edit", editedAction:{name, args}}——name 来自 actionRequest', () => {
    // 关键回归点（issue #182 acceptance #2 + T3 §1.3）：edit 决策的 editedAction.name
    // 必须来自 actionRequests[i].name（用户不提供 name），args 用 editedArgs 替换。
    const decisions: InterruptDecisionV2[] = [
      {type: 'edit', editedArgs: {projectId: 3, articleType: 'news'}},
      {type: 'approve'},
    ];
    const result = buildLangchainResumeValue(decisions, lastInterrupt);
    assert.equal(result.decisions[0]?.type, 'edit');
    assert.equal(result.decisions[0]?.editedAction?.name, 'commit_article');
    assert.deepEqual(result.decisions[0]?.editedAction?.args, {projectId: 3, articleType: 'news'});
  });

  it('edit 决策缺省 editedArgs 时回退原 actionRequest.args', () => {
    const decisions: InterruptDecisionV2[] = [{type: 'edit'}];
    const result = buildLangchainResumeValue(decisions, lastInterrupt);
    assert.equal(result.decisions[0]?.editedAction?.name, 'commit_article');
    assert.deepEqual(
      result.decisions[0]?.editedAction?.args,
      {projectId: 3, articleType: 'ranking'},
    );
  });

  it('顺序匹配——decisions[i] ↔ actionRequests[i]（T3 §1.4 bug 4 回归）', () => {
    // 第 0 条 edit commit_article、第 1 条 reject review_fact——名字必须对得上。
    const decisions: InterruptDecisionV2[] = [
      {type: 'edit', editedArgs: {articleType: 'news'}},
      {type: 'reject', note: '事实有误'},
    ];
    const result = buildLangchainResumeValue(decisions, lastInterrupt);
    assert.equal(result.decisions[0]?.editedAction?.name, 'commit_article');
    assert.equal(result.decisions[1]?.type, 'reject');
    assert.equal(result.decisions[1]?.message, '事实有误');
  });

  it('interrupt 为 null 时兜底——edit 因无 actionRequest 回退 name="unknown"', () => {
    // 容错策略（T3 §1.3）：parse 失败时不阻塞用户。edit 无法拿到真实 name，
    // 兜底 "unknown"+空 args。approve/reject 不受影响。
    const decisions: InterruptDecisionV2[] = [
      {type: 'approve'},
      {type: 'edit', editedArgs: {x: 1}},
    ];
    const result = buildLangchainResumeValue(decisions, null);
    assert.deepEqual(result.decisions[0], {type: 'approve'});
    assert.equal(result.decisions[1]?.editedAction?.name, 'unknown');
    assert.deepEqual(result.decisions[1]?.editedAction?.args, {x: 1});
  });
});

// ── extractActionRequestIds ─────────────────────────────────────────────────

describe('#182 extractActionRequestIds', () => {
  it('提取真实 actionRequest.id + name（T3 §1.4 bug 1 回归——不写 taskId）', () => {
    const interrupt = {
      actionRequests: [
        {id: 'tc_real_id_1', name: 'commit_article'},
        {id: 'tc_real_id_2', name: 'review_fact'},
      ],
    };
    const result = extractActionRequestIds(interrupt, 42);
    assert.equal(result.length, 2);
    assert.equal(result[0]?.toolCallId, 'tc_real_id_1');
    assert.equal(result[0]?.toolName, 'commit_article');
    assert.equal(result[1]?.toolCallId, 'tc_real_id_2');
    assert.equal(result[1]?.toolName, 'review_fact');
    // 回归断言：绝不是 taskId
    assert.notEqual(result[0]?.toolCallId, 42);
    assert.notEqual(result[1]?.toolCallId, 42);
  });

  it('actionRequest.id 缺失时回退 task-${taskId}-${i}', () => {
    const interrupt = {
      actionRequests: [{name: 'commit_article'}, {name: 'review_fact'}],
    };
    const result = extractActionRequestIds(interrupt, 7);
    assert.equal(result[0]?.toolCallId, 'task-7-0');
    assert.equal(result[1]?.toolCallId, 'task-7-1');
  });

  it('interrupt 为 null 时返回空数组', () => {
    assert.deepEqual(extractActionRequestIds(null, 1), []);
  });
});
