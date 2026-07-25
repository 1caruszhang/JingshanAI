/**
 * eval-runner.ts — geo-* skill 离线评测 runner（T6 / Issue #129）
 *
 * 跑法：npx tsx scripts/eval-runner.ts [--skill <name>] [--update-baseline]
 *
 * 设计：
 * - **确定性断言检查**（非 LLM-as-judge）。基线必须可复现 —— LLM 评判引入方差，
 *   不适合做回归基线。本 runner 检查 skill 的契约输出（scripts/*.ts 的纯函数结果）
 *   是否满足 evals.json 里声明的可检查断言。
 * - 每个 eval 条目带 `format`/`topic`（输入）和 `assertions`（可检查断言）。
 *   runner 调对应 skill 的生成函数，对输出逐条跑断言。
 * - 结果写到 skills/_evals-baseline.json，供 baseline-diff 对比（与 scripts/baseline.json 同范式）。
 * - LLM 语义评测作为未来扩展（--llm 标志），默认不开 —— 保证基线确定性。
 *
 * 断言类型：
 * - contains:        输出包含子串
 * - regex:           输出匹配正则
 * - minH2Count:      输出中 ## 标题数 ≥ value
 * - hasMarkdownTable:输出含 markdown 表格（| ... | 行）
 *
 * 新增 skill 时：在 SKILL_EVALUATORS 注册 script 调用，evals.json 按 schema 写断言。
 */
import {readFileSync, writeFileSync, readdirSync, existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {generateContent, type CitationContentFormat} from '../skills/geo-citation-writer/scripts/generate_content.ts';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

interface Assertion {
  type: 'contains' | 'regex' | 'minH2Count' | 'hasMarkdownTable';
  value?: string | number;
  desc?: string;
}

interface EvalCase {
  id: number;
  name: string;
  prompt: string;
  format?: string;
  topic?: string;
  expected_output: string;
  assertions?: Assertion[];
}

interface EvalFile {
  skill_name: string;
  evals: EvalCase[];
}

interface AssertionResult {
  desc: string;
  passed: boolean;
  error?: string;
}

interface CaseResult {
  skill: string;
  case: string;
  passed: boolean;
  assertions: AssertionResult[];
}

interface RunResult {
  skill: string;
  total: number;
  passed: number;
  cases: CaseResult[];
}

// ---------------------------------------------------------------------------
// skill evaluator 注册表 —— 每个 skill 的"如何生成输出"逻辑
// ---------------------------------------------------------------------------

interface EvaluatorInput {
  format?: string;
  topic?: string;
}

type Evaluator = (input: EvaluatorInput) => string;

const SKILL_EVALUATORS: Record<string, Evaluator> = {
  'geo-citation-writer': (input) =>
    generateContent({
      format: (input.format as CitationContentFormat) ?? 'definition',
      topic: input.topic ?? '',
    }).content,
  // 其余 7 个 skill 在 P1-P3 子票升级时注册
};

// ---------------------------------------------------------------------------
// 断言检查
// ---------------------------------------------------------------------------

function countH2(md: string): number {
  return (md.match(/^##\s+/gm) ?? []).length;
}

function hasMarkdownTable(md: string): boolean {
  // 至少一行 | ... | 紧跟一行 |---|（分隔行）
  return /\|.+\|\s*\n\s*\|[\s:|-]+\|/.test(md);
}

function checkAssertion(output: string, a: Assertion): AssertionResult {
  const desc = a.desc ?? `${a.type}:${a.value ?? ''}`;
  try {
    switch (a.type) {
      case 'contains':
        if (typeof a.value !== 'string') throw new Error('contains needs string value');
        return {desc, passed: output.includes(a.value)};
      case 'regex':
        if (typeof a.value !== 'string') throw new Error('regex needs string value');
        return {desc, passed: new RegExp(a.value).test(output)};
      case 'minH2Count': {
        const min = typeof a.value === 'number' ? a.value : parseInt(String(a.value), 10);
        if (Number.isNaN(min)) throw new Error('minH2Count needs numeric value');
        return {desc, passed: countH2(output) >= min};
      }
      case 'hasMarkdownTable':
        return {desc, passed: hasMarkdownTable(output)};
      default:
        return {desc, passed: false, error: `unknown assertion type: ${(a as {type: string}).type}`};
    }
  } catch (err) {
    return {desc, passed: false, error: (err as Error).message};
  }
}

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------

const SKILLS_DIR = resolve(import.meta.dirname, '..', 'skills');
const BASELINE_PATH = resolve(SKILLS_DIR, '_evals-baseline.json');

function loadEvals(skill: string): EvalFile | null {
  const p = join(SKILLS_DIR, skill, 'evals', 'evals.json');
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8')) as EvalFile;
}

function runSkill(skill: string): RunResult {
  const evalFile = loadEvals(skill);
  const evaluator = SKILL_EVALUATORS[skill];
  if (!evalFile || !evaluator) {
    return {skill, total: 0, passed: 0, cases: []};
  }
  const cases: CaseResult[] = evalFile.evals.map((c) => {
    const output = evaluator({format: c.format, topic: c.topic});
    const assertions = (c.assertions ?? []).map((a) => checkAssertion(output, a));
    const passed = assertions.length > 0 && assertions.every((r) => r.passed);
    return {skill, case: c.name, passed, assertions};
  });
  return {
    skill,
    total: cases.length,
    passed: cases.filter((c) => c.passed).length,
    cases,
  };
}

function listSkills(): string[] {
  return readdirSync(SKILLS_DIR, {withFileTypes: true})
    .filter((d) => d.isDirectory() && d.name.startsWith('geo-'))
    .map((d) => d.name);
}

function main() {
  const args = process.argv.slice(2);
  const skillFlagIdx = args.indexOf('--skill');
  const onlySkill = skillFlagIdx >= 0 ? args[skillFlagIdx + 1] : undefined;
  const updateBaseline = args.includes('--update-baseline');

  const skills = (onlySkill ? [onlySkill] : listSkills()).filter(
    (s) => SKILL_EVALUATORS[s],
  );

  if (skills.length === 0) {
    console.error('No skills with registered evaluators. Register in SKILL_EVALUATORS.');
    process.exit(1);
  }

  const results = skills.map(runSkill);
  let allPassed = 0;
  let allTotal = 0;
  for (const r of results) {
    allPassed += r.passed;
    allTotal += r.total;
    console.log(`\n=== ${r.skill} === (${r.passed}/${r.total})`);
    for (const c of r.cases) {
      const mark = c.passed ? '✓' : '✗';
      console.log(`  ${mark} ${c.case}`);
      for (const a of c.assertions) {
        if (!a.passed) {
          console.log(`      ✗ ${a.desc}${a.error ? ` — ${a.error}` : ''}`);
        }
      }
    }
  }
  console.log(`\n${allPassed}/${allTotal} eval cases passed`);

  // baseline 对比 / 更新
  const summary = results.map((r) => ({
    skill: r.skill,
    passed: r.passed,
    total: r.total,
    cases: r.cases.map((c) => ({case: c.case, passed: c.passed})),
  }));

  if (updateBaseline) {
    writeFileSync(BASELINE_PATH, JSON.stringify(summary, null, 2) + '\n', 'utf8');
    console.log(`\nBaseline written to ${BASELINE_PATH}`);
  } else if (existsSync(BASELINE_PATH)) {
    const prev = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as typeof summary;
    const prevMap = new Map(prev.map((r) => [r.skill, r]));
    let regressions = 0;
    for (const cur of summary) {
      const before = prevMap.get(cur.skill);
      if (!before) continue;
      const beforePass = new Set(before.cases.filter((c) => c.passed).map((c) => c.case));
      for (const c of cur.cases) {
        if (beforePass.has(c.case) && !c.passed) {
          regressions++;
          console.log(`  REGRESSION: ${cur.skill}/${c.case} was passing, now failing`);
        }
      }
    }
    if (regressions > 0) {
      console.log(`\n${regressions} regression(s) detected. Re-run with --update-baseline if intentional.`);
      process.exit(1);
    }
  }

  if (allPassed < allTotal) process.exit(1);
}

main();
