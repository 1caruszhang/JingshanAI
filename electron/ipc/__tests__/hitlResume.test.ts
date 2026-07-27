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
import type {LangchainInterruptValue} from '../hitlResume.ts';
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

// ── Scenario 6 (#186 / ADR-0002 不变量 6 / T3 §3.1) ───────────────────────────
//
// HITL resume 顺序匹配的完整契约验证：触发含 N 个 actionRequests 的 interrupt →
// 用户 decisions 按 i 索引顺序匹配 actionRequests[i] → 适配层
// buildLangchainResumeValue 翻译为 langchain `{type, message?, editedAction?}` 后
// 顺序正确（type/name/args 各字段都按 i 对齐）。
//
// 与 #182 describe 的区别：#182 锁的是「单条 decision 翻译正确性」（单元粒度），
// 本 Scenario 锁的是「N≥2 多 actionRequests 端到端顺序匹配」（集成粒度）——
// 覆盖 T3 §3.1 字面「触发含 2 个 actionRequests 的 interrupt → decisions 顺序匹配」
// + 端到端 parseLastInterrupt → buildLangchainResumeValue → extractActionRequestIds
// 三函数协同（模拟 agentTask:respondInterrupt handler 的链路，但不触 DB / mainWindow）。
//
// 见 docs/wayfinder/175/T3-resolution.md §3.1 Scenario 6 + T4-resolution.md §4.2。

describe('Scenario 6 (#186)：HITL 多 actionRequests → decisions 顺序匹配', () => {
  it('2 个 actionRequests（commit_article + review_fact）+ 2 decisions（approve + reject）→ 顺序匹配', () => {
    // 模拟 HITL tool 调用 commit_article 与 review_fact 同时被中间件中断（批量审核场景）
    const interrupt: LangchainInterruptValue = {
      actionRequests: [
        {id: 'tc_commit_1', name: 'commit_article', args: {projectId: 7, articleType: 'ranking'}},
        {id: 'tc_review_1', name: 'review_fact', args: {factId: 42, decision: 'confirmed'}},
      ],
      reviewConfigs: [
        {description: '为项目 7 创建 ranking 文章', allowedDecisions: ['approve', 'reject', 'edit']},
        {description: '确认事实 #42', allowedDecisions: ['approve', 'reject']},
      ],
    };

    // 用户对 commit_article approve、对 review_fact reject（带 note）
    const decisions: InterruptDecisionV2[] = [
      {type: 'approve'},
      {type: 'reject', note: '事实有误，需重新核查'},
    ];

    const result = buildLangchainResumeValue(decisions, interrupt);

    // 长度对齐
    assert.equal(result.decisions.length, 2, 'decisions 应与 actionRequests 等长');
    // 顺序匹配：[0]=approve commit_article / [1]=reject review_fact
    assert.deepEqual(result.decisions[0], {type: 'approve'}, 'decision[0] → approve commit_article');
    assert.equal(result.decisions[1]?.type, 'reject', 'decision[1] → reject review_fact');
    assert.equal(result.decisions[1]?.message, '事实有误，需重新核查', 'reject 的 note → message');
  });

  it('3 个 actionRequests + 混合 decisions（edit/approve/reject）→ editedAction.name 来自 actionRequests[i].name', () => {
    const interrupt = {
      actionRequests: [
        {id: 'tc_1', name: 'commit_article', args: {projectId: 7, articleType: 'ranking'}},
        {id: 'tc_2', name: 'select_question', args: {questionIds: [1, 2, 3]}},
        {id: 'tc_3', name: 'execute_publish', args: {artifactId: 100, channels: [{name: '公众号'}]}},
      ],
    };

    // 用户改 commit_article 类型 + approve select_question + reject execute_publish
    const decisions: InterruptDecisionV2[] = [
      {type: 'edit', editedArgs: {projectId: 7, articleType: 'news'}},
      {type: 'approve'},
      {type: 'reject', note: '发布渠道不完整'},
    ];

    const result = buildLangchainResumeValue(decisions, interrupt);

    assert.equal(result.decisions.length, 3);
    // edit：name 来自 actionRequests[0].name，args 用 editedArgs
    assert.equal(result.decisions[0]?.type, 'edit');
    assert.equal(result.decisions[0]?.editedAction?.name, 'commit_article', 'editedAction.name 顺序匹配 actionRequests[0]');
    assert.deepEqual(
      result.decisions[0]?.editedAction?.args,
      {projectId: 7, articleType: 'news'},
      'editedAction.args 用 editedArgs 替换（非 actionRequests[0].args）',
    );
    // approve
    assert.deepEqual(result.decisions[1], {type: 'approve'});
    // reject
    assert.equal(result.decisions[2]?.type, 'reject');
    assert.equal(result.decisions[2]?.message, '发布渠道不完整');
  });

  it('端到端：interrupt_data_json JSON 序列化 → parseLastInterrupt → buildLangchainResumeValue 链路', () => {
    // 模拟 agent_tasks.interrupt_data_json 列里存的真实形态：
    // JSON.stringify(interrupts.map(i => i.value))——一个数组，每元素是 interrupt value
    const interruptValue = {
      actionRequests: [
        {id: 'tc_real_id_a', name: 'commit_article', args: {projectId: 9, articleType: 'news'}},
        {id: 'tc_real_id_b', name: 'adopt_source', args: {sourceDecisionId: 5, adopted: true}},
      ],
      reviewConfigs: [
        {description: '为项目 9 创建 news 文章'},
        {description: '采纳信源 #5'},
      ],
    };
    const interruptDataJson = JSON.stringify([interruptValue]);

    // 端到端：parse → build
    const parsed = parseLastInterrupt(interruptDataJson);
    assert.ok(parsed !== null, 'parseLastInterrupt 应成功解析');
    assert.equal(parsed?.actionRequests?.length, 2);

    const decisions: InterruptDecisionV2[] = [
      {type: 'approve'},
      {type: 'reject', note: '信源不够权威'},
    ];
    const result = buildLangchainResumeValue(decisions, parsed);

    assert.equal(result.decisions.length, 2);
    assert.equal(result.decisions[0]?.type, 'approve');
    assert.equal(result.decisions[1]?.type, 'reject');
    assert.equal(result.decisions[1]?.message, '信源不够权威');
  });

  it('顺序错位回归：edit 的 editedAction.name 必须取 actionRequests[i].name（而非 decisions[i] 自填）', () => {
    // 关键回归点（T3 §1.3 + #186 Scenario 6）：UI 不传 name，name 必须由适配层
    // 按 i 索引从 actionRequests[i].name 拿。这是「顺序匹配」契约的核心——
    // 用户只关心"改/通过/拒"，工具名映射由适配层负责。
    const interrupt = {
      actionRequests: [
        {id: 'tc_first', name: 'select_question', args: {questionIds: [10, 20]}},
        {id: 'tc_second', name: 'commit_article', args: {projectId: 3, articleType: 'ranking'}},
      ],
    };

    // decision[0]=edit 不传 name——适配层必须用 actionRequests[0].name='select_question'
    const decisions: InterruptDecisionV2[] = [
      {type: 'edit', editedArgs: {questionIds: [10]}}, // 改 select_question 只留 1 条
      {type: 'approve'},
    ];

    const result = buildLangchainResumeValue(decisions, interrupt);

    assert.equal(result.decisions[0]?.type, 'edit');
    assert.equal(
      result.decisions[0]?.editedAction?.name,
      'select_question',
      'editedAction.name 必须是 actionRequests[0].name（不是 commit_article）',
    );
    assert.deepEqual(
      result.decisions[0]?.editedAction?.args,
      {questionIds: [10]},
      'editedAction.args 用 editedArgs',
    );
    // decision[1]=approve commit_article——i=1 顺序匹配
    assert.deepEqual(result.decisions[1], {type: 'approve'});
  });

  it('actionRequests[i] 越界（decisions 比 actionRequests 长）→ edit 兜底 name="unknown"', () => {
    // 容错策略（T3 §1.3）：decisions 长度 > actionRequests 时，多出的 decision
    // 无法做 edit 翻译——兜底 name="unknown"+空/editedArgs。approve/reject 不受影响。
    const interrupt = {
      actionRequests: [{id: 'only', name: 'commit_article'}],
    };
    const decisions: InterruptDecisionV2[] = [
      {type: 'approve'},
      {type: 'edit', editedArgs: {x: 1}}, // 第 2 条无对应 actionRequest
      {type: 'reject', note: '多拒一条'},
    ];

    const result = buildLangchainResumeValue(decisions, interrupt);

    assert.equal(result.decisions.length, 3);
    assert.deepEqual(result.decisions[0], {type: 'approve'});
    assert.equal(result.decisions[1]?.editedAction?.name, 'unknown', '越界 edit 兜底 name=unknown');
    assert.deepEqual(result.decisions[1]?.editedAction?.args, {x: 1});
    assert.equal(result.decisions[2]?.type, 'reject');
    assert.equal(result.decisions[2]?.message, '多拒一条');
  });
});
