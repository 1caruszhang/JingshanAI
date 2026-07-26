/**
 * 内容生产工作台阶段类型。
 *
 * Phase 1A IA 收敛：原 contentDashboard / questionPool / sourceDiscovery /
 * articleGeneration / drafts 五个独立 view 捏成一个 contentProduction view，
 * 内部用 viewParams.stage 决定渲染哪个子组件。
 *
 * GEOFlow 端到端 7 阶段（对齐 AGENTS.md Sprint0 闭环）：
 *   ① 企业资料（brandConfig）
 *   ② 事实确认（facts）
 *   ③ 问题池（questionPool）
 *   ④ 信源发现（sourceDiscovery）
 *   ⑤ 文章生成（articleGeneration）
 *   ⑥ 审核稿件（drafts）
 *   ⑦ 发布（publish，骨架态）
 *
 * 企业资料 / 事实确认 / 发布 均为工作台内独立 stage——前两者复用知识库的编辑
 * 组件（BrandConfigPanel / 事实列表），后者是骨架态占位。知识管理（kbIngest）
 * 仍保留为项目维度 view，工作台内 brandConfig/facts stage 是「生产前置数据层」
 * 的快速入口。
 */
export type ProductionStage =
  | 'overview' // 总览（跨项目资产汇总 + 流程入口）
  | 'brandConfig' // 企业资料 / 品牌配置
  | 'facts' // 事实抽取与确认
  | 'questionPool' // 问题池
  | 'sourceDiscovery' // 信源发现
  | 'articleGeneration' // 文章生成
  | 'drafts' // 稿件管理（含审核入口）
  | 'publish'; // 发布 / 可见性（骨架态）

export const VALID_STAGES: readonly ProductionStage[] = [
  'overview',
  'brandConfig',
  'facts',
  'questionPool',
  'sourceDiscovery',
  'articleGeneration',
  'drafts',
  'publish',
];

/** 从 viewParams.stage 解析合法阶段，非法/缺省回落到 overview。 */
export function pickStage(raw: unknown): ProductionStage {
  return typeof raw === 'string' && (VALID_STAGES as readonly string[]).includes(raw)
    ? (raw as ProductionStage)
    : 'overview';
}
