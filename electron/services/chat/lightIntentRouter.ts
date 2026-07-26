/**
 * electron/services/chat/lightIntentRouter.ts
 *
 * GEOFlow 收敛（Phase C.4a）：聊天框的轻量意图分类。
 *
 * 设计哲学（与 ADR-0001 一致）：聊天框不再跑 agentic CEO 循环。命中"写文章"意图
 * 后直接交给确定性 pipeline（pipeline:run）；命中问答/查询意图走 RAG+chat；
 * 兜底走普通 chat。
 *
 * 三档分类（纯关键词/正则，**不调 LLM**——避免分类本身成为新的慢点）：
 *   1. article：用户想"写/生成/产出"一篇"文章/稿/榜/评测/资讯"。
 *   2. query：用户想"查/列/看"项目/事实/草稿/任务等结构化数据。
 *   3. qa：兜底，普通问答。
 *
 * article 意图额外解析 articleType（ranking/news/review/consultation）。
 * 解析不出 articleType → 返回 needsClarification=true，调用方反问用户
 * （不代猜，不用 brandConfig 兜底——与 ADR-0001 的约定一致）。
 *
 * 这是 Phase C.4 的"薄分类层"，**不是**被退役的 intentRouter.ts（那个是
 * Tier-2 LLM 路由，依赖 CEO runtime）。本文件零 LLM 依赖。
 */

import type {ArticleType} from '@/types/domain';

/** 意图大类。 */
export type IntentKind = 'article' | 'query' | 'qa';

/** article 意图的解析结果。 */
export interface ArticleIntent {
  kind: 'article';
  /** 解析出的文章类型；解析不出则 undefined，调用方应反问用户。 */
  articleType: ArticleType | undefined;
  /** 用于反问用户的提示文案（articleType 缺省时）。 */
  clarificationPrompt?: string;
  /** 从消息里提取的候选标题/主题（粗提取，pipeline 会再处理）。 */
  candidateTitle?: string;
}

/** query 意图。 */
export interface QueryIntent {
  kind: 'query';
  /** 查询目标：projects/facts/drafts/tasks 等。qa 兜底处理具体语义。 */
  target?: string;
}

/** qa 意图（兜底）。 */
export interface QaIntent {
  kind: 'qa';
}

export type ClassifiedIntent = ArticleIntent | QueryIntent | QaIntent;

// ── 关键词表（顺序敏感：更具体的模式放前面）──────────────────────────────────

const ARTICLE_WRITE_VERBS = [
  '写', '生成', '产出', '创作', '编', '做', '弄',
  '帮我', '来一', '来篇',
];

const ARTICLE_NOUNS = [
  '文章', '稿', '文', '内容', '帖子', '文案',
];

/** articleType 信号词。注意：词表互斥——"评测"只归 review，不归 ranking。 */
const ARTICLE_TYPE_SIGNALS: Array<{type: ArticleType; words: string[]}> = [
  {type: 'ranking', words: ['排行', '排名', '榜单', '榜', '对比', '比较', 'top', 'TOP', 'Top', 'ranking', 'Ranking']},
  {type: 'news', words: ['新闻', '资讯', '动态', '快讯', '消息', '报道']},
  {type: 'review', words: ['评测', '测评', '评价', '点评', 'review', 'Review']},
  {type: 'consultation', words: ['介绍', '说明', '解读', '指南', '攻略', '方案', '咨询']},
];

const QUERY_VERBS = ['查', '列出', '显示', '看', '有哪些', '展示', '找'];
const QUERY_TARGETS = ['项目', '事实', '草稿', '任务', '文章', '知识库', '信源', '问题'];

/**
 * 分类用户消息。纯关键词/正则，零 LLM 依赖，零 DB 依赖。
 *
 * @param message 用户原始消息。
 * @returns 意图分类结果。article 意图含 articleType 解析（可能 undefined）。
 */
export function classifyIntent(message: string): ClassifiedIntent {
  const text = message.trim();
  if (!text) return {kind: 'qa'};

  // 1. article 意图：写动词 + 文章名词（任一组合命中）
  const hasWriteVerb = ARTICLE_WRITE_VERBS.some((v) => text.includes(v));
  const hasArticleNoun = ARTICLE_NOUNS.some((n) => text.includes(n));
  const hasTypeSignal = ARTICLE_TYPE_SIGNALS.some((sig) =>
    sig.words.some((w) => text.toLowerCase().includes(w.toLowerCase())),
  );

  if (hasWriteVerb && (hasArticleNoun || hasTypeSignal)) {
    // 解析 articleType
    const matchedTypes = ARTICLE_TYPE_SIGNALS.filter((sig) =>
      sig.words.some((w) => text.toLowerCase().includes(w.toLowerCase())),
    ).map((sig) => sig.type);

    // 多个匹配时按优先级 ranking > news > review > consultation 取第一个
    const priority: ArticleType[] = ['ranking', 'news', 'review', 'consultation'];
    const articleType = priority.find((p) => matchedTypes.includes(p));

    // 粗提取候选标题：取消息里去掉写动词后的剩余文本（截断 80 字符）
    let candidateTitle = text;
    for (const v of ARTICLE_WRITE_VERBS) {
      if (candidateTitle.startsWith(v)) candidateTitle = candidateTitle.slice(v.length).trim();
    }
    candidateTitle = candidateTitle.slice(0, 80);

    if (!articleType) {
      return {
        kind: 'article',
        articleType: undefined,
        clarificationPrompt:
          '想写哪类文章？请指定：排行榜（ranking）、资讯（news）、评测（review）、或介绍/指南（consultation）。',
        candidateTitle,
      };
    }

    return {kind: 'article', articleType, candidateTitle};
  }

  // 2. query 意图：查询动词 + 查询目标
  const hasQueryVerb = QUERY_VERBS.some((v) => text.includes(v));
  const hasQueryTarget = QUERY_TARGETS.some((t) => text.includes(t));
  if (hasQueryVerb && hasQueryTarget) {
    const target = QUERY_TARGETS.find((t) => text.includes(t));
    return {kind: 'query', target};
  }

  // 3. 兜底 qa
  return {kind: 'qa'};
}
