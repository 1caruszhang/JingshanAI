/**
 * geoflow/retrieval/conflictResolution.ts
 *
 * GEOFlow KnowledgeRetrievalService.resolveEvidenceConflicts 的 TS 移植——
 * 证据冲突仲裁。当多个 chunk 属于"同一主题"（按 section_path + title 归并）且有
 * effective_date 分歧时，按权威性元组挑出胜者，淘汰其余。
 *
 * 权威性元组（按顺序比较，首个决出胜负即停，对齐 PHP compareEvidenceAuthority）：
 *   1. reviewStatusRank：reviewed/approved/verified → 2，其余 → 1
 *   2. effectiveDateTimestamp：越新越权威（Carbon parse，失败 → 0）
 *   3. riskLevelRank：low → 3，默认 → 2，high → 1
 *   4. score：混合检索分（越高越好）
 *   5. -chunkIndex：低 index 优先（稳定排序）
 *
 * 不变式：单 candidate 的 group → conflict_merged_count=0，原样通过。
 * 多 candidate 但无 effective_date 分歧 → 视为同主题不同章节，全部通过。
 *
 * 设计权威：参考/GEOFlow/app/Services/GeoFlow/KnowledgeRetrievalService.php:472-616
 */

/** 证据候选（chunk 维度）。调用方填齐字段，冲突仲裁只读不写。 */
export interface EvidenceCandidate {
  chunkId: number;
  chunkIndex: number;
  content: string;
  title: string;
  sectionPath?: string;
  // 治理元数据
  reviewStatus?: string; // 'reviewed' | 'approved' | 'verified' | 其他
  effectiveDate?: string | null; // ISO date
  riskLevel?: string | null; // 'low' | 'high' | 其他
  sourceName?: string;
  // 评分（混合检索已算好）
  score: number;
  vectorScore: number;
  keywordScore: number;
  titleScore: number;
  metadataScore: number;
}

/** 仲裁后的证据，多了 conflict_merged_count。 */
export interface ResolvedEvidence extends EvidenceCandidate {
  conflictMergedCount: number;
  knowledgeBaseRank?: number;
}

/** reviewStatus 权威 rank：已审核类 → 2，其余 → 1。 */
function reviewStatusRank(s?: string): number {
  if (!s) return 1;
  const norm = s.toLowerCase();
  return norm === 'reviewed' || norm === 'approved' || norm === 'verified' ? 2 : 1;
}

/** riskLevel 权威 rank：low → 3，默认 → 2，high → 1。 */
function riskLevelRank(s?: string | null): number {
  if (!s) return 2;
  const norm = s.toLowerCase();
  if (norm === 'low') return 3;
  if (norm === 'high') return 1;
  return 2;
}

/** effectiveDate → timestamp，失败 → 0。 */
function effectiveDateTimestamp(s?: string | null): number {
  if (!s) return 0;
  const t = Date.parse(s);
  return Number.isNaN(t) ? 0 : t;
}

/** 治理排除：high risk + 未审核 → 整条丢弃。对齐 shouldExcludeByGovernance。 */
export function shouldExcludeByGovernance(c: EvidenceCandidate): boolean {
  if (!c.riskLevel) return false;
  const risk = c.riskLevel.toLowerCase();
  if (risk !== 'high') return false;
  const review = (c.reviewStatus ?? '').toLowerCase();
  return review !== 'reviewed' && review !== 'approved' && review !== 'verified';
}

/** 归一化主题 key：lowercase + 去空白/标点/符号。 */
function normalizeTopicKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\p{Z}\p{P}\p{S}]+/gu, '')
    .trim();
}

/** 计算候选的冲突主题 key。title/sectionPath 都空 → 用 chunk:{index}。 */
function conflictTopicKey(c: EvidenceCandidate): string {
  const section = normalizeTopicKey(c.sectionPath ?? '');
  const title = normalizeTopicKey(c.title ?? '');
  if (title || section) {
    return `topic:${hashStr(section + '|' + title)}`;
  }
  return `chunk:${c.chunkIndex}`;
}

/** 简单字符串 hash（稳定性即可，不要求密码学安全）。 */
function hashStr(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(16);
}

/** 一组候选是否有 effective_date 分歧信号（≥2 个不同非空日期）。 */
function hasVersionConflictSignal(group: EvidenceCandidate[]): boolean {
  const dates = new Set<string>();
  let nonEmpty = 0;
  for (const c of group) {
    if (c.effectiveDate) {
      dates.add(c.effectiveDate);
      nonEmpty++;
    }
  }
  return nonEmpty >= 1 && dates.size >= 2;
}

/**
 * 权威性比较：返回负数表示 a 更权威（a 应排在 b 前，Array.sort 升序语义下胜者在前）。
 * 与 PHP compareEvidenceAuthority 的"返回正数表示 a 胜"相反，因为 PHP 用的是自定义
 * usort 而 TS 直接用 Array.sort——后者要求比较函数返回负数表示 a 排前。
 */
function compareEvidenceAuthority(a: EvidenceCandidate, b: EvidenceCandidate): number {
  const tuples: Array<[number, number]> = [
    [reviewStatusRank(a.reviewStatus), reviewStatusRank(b.reviewStatus)],
    [effectiveDateTimestamp(a.effectiveDate), effectiveDateTimestamp(b.effectiveDate)],
    [riskLevelRank(a.riskLevel), riskLevelRank(b.riskLevel)],
    [a.score, b.score],
    [-a.chunkIndex, -b.chunkIndex],
  ];
  for (const [va, vb] of tuples) {
    if (va !== vb) return vb - va; // 负数 = a 更权威 = a 排前
  }
  return 0;
}

/**
 * 证据冲突仲裁主入口。
 *
 * @param candidates 混合检索后的候选池（已做 governance 排除）。
 * @returns 仲裁后的证据列表（同主题只保留胜者，conflictMergedCount 标记淘汰数）。
 */
export function resolveEvidenceConflicts(
  candidates: EvidenceCandidate[],
): ResolvedEvidence[] {
  // 1. 按主题 key 分组
  const groups = new Map<string, EvidenceCandidate[]>();
  for (const c of candidates) {
    const key = conflictTopicKey(c);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(c);
  }

  const result: ResolvedEvidence[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      result.push({...group[0], conflictMergedCount: 0});
      continue;
    }
    // 多 candidate：只有 effective_date 分歧才视为冲突
    if (!hasVersionConflictSignal(group)) {
      // 同主题不同章节，全部保留
      for (const c of group) result.push({...c, conflictMergedCount: 0});
      continue;
    }
    // 真冲突：挑胜者
    const sorted = [...group].sort(compareEvidenceAuthority);
    const winner = sorted[0];
    result.push({...winner, conflictMergedCount: group.length - 1});
  }

  return result;
}

/**
 * 治理排除 + 冲突仲裁的组合入口（调用方常用）。
 */
export function governAndResolve(
  candidates: EvidenceCandidate[],
): ResolvedEvidence[] {
  const filtered = candidates.filter((c) => !shouldExcludeByGovernance(c));
  return resolveEvidenceConflicts(filtered);
}
