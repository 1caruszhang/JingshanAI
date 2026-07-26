/**
 * 内容生产工作台阶段类型。
 *
 * Phase 1A IA 收敛：原 contentDashboard / questionPool / sourceDiscovery /
 * articleGeneration / drafts 五个独立 view 捏成一个 contentProduction view，
 * 内部用 viewParams.stage 决定渲染哪个子组件。
 *
 * 阶段顺序对齐 GEOFlow 哲学：知识(→kbIngest) → 问题 → 信源 → 文章 → 审核。
 * 注意：阶段枚举里没有独立的「知识」阶段——知识管理属于项目维度的 kbIngest view，
 * Stepper 的「知识」节点是特殊跳转（见 GeoFlowStepper）。
 */
export type ProductionStage =
  | 'overview' // 总览（原 contentDashboard 改造，跨项目资产汇总 + 流程入口）
  | 'questionPool' // 问题池
  | 'sourceDiscovery' // 信源发现
  | 'articleGeneration' // 文章生成
  | 'drafts'; // 稿件管理（含审核入口）

export const VALID_STAGES: readonly ProductionStage[] = [
  'overview',
  'questionPool',
  'sourceDiscovery',
  'articleGeneration',
  'drafts',
];

/** 从 viewParams.stage 解析合法阶段，非法/缺省回落到 overview。 */
export function pickStage(raw: unknown): ProductionStage {
  return typeof raw === 'string' && (VALID_STAGES as readonly string[]).includes(raw)
    ? (raw as ProductionStage)
    : 'overview';
}
