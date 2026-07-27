/**
 * ceoPromptCache.ts
 *
 * #163/T3: CEO system prompt 的模块级 lazy singleton 缓存。
 *
 * 背景：原 loadCeoSystemPrompt()（在 geoAgentDeepAgentRuntime.ts）每次 turn 都
 * readFileSync 三个文件（soul.md + rule.md + CEO AGENT.md 28KB）并拼接 ~31KB。
 * 每条消息重建开销主要来自磁盘 I/O——同一进程内 CEO prompt 是静态的（部署后不变），
 * 缓存即可消除重复读盘。
 *
 * 设计要点：
 *   - **Lazy singleton**：首次调用读盘 + 拼接，后续直接返回缓存值。模块加载时不
 *     构造（避免拖慢启动 + 文件缺失时崩溃）。
 *   - **DISABLE_PROMPT_CACHE 环境变量**：值 === 'true' 时绕过缓存，每次重新读盘
 *     —— 保留开发时的热加载能力（dev 修改 AGENT.md 后无需重启进程）。
 *   - **测试 seam**：readCeoAgentMd 默认走真实 readFileSync；测试可通过
 *     `__setCeoAgentMdReader` 注入 mock reader 验证缓存命中行为。生产代码不应
 *     调用 `__setCeoAgentMdReader` / `__resetCeoSystemPromptCache`（命名前缀
 *     `__` 标记仅测试用）。
 *
 * 该模块独立于 geoAgentDeepAgentRuntime.ts，避免与并发编辑 runDeepAgentTask
 * 的 agent 产生合并冲突。runtime 通过 re-export 暴露 getCeoSystemPrompt。
 */

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadSoulAndRule, stripFrontmatter} from '../../prompts/loader.ts';

/**
 * CEO AGENT.md 的默认读取器（生产路径）。
 *
 * 读 `process.cwd()/agents/ceo/AGENT.md` 全文并返回。readFileSync 每次调用都
 * 真正读盘——这是 #163 要消除的开销，通过 getCeoSystemPrompt 的缓存层兜底。
 */
function defaultReadCeoAgentMd(): string {
  const ceoPath = join(process.cwd(), 'agents', 'ceo', 'AGENT.md');
  return readFileSync(ceoPath, 'utf8');
}

/**
 * 当前生效的 CEO AGENT.md 读取器。测试可通过 `__setCeoAgentMdReader` 替换。
 * 默认指向 `defaultReadCeoAgentMd`（真实 fs 读盘）。
 */
let ceoAgentMdReader: () => string = defaultReadCeoAgentMd;

/**
 * 缓存槽。null 表示尚未构造（或已被 reset）。
 *
 * 注：DISABLE_PROMPT_CACHE=true 时此槽不用——每次都走 reader 重新构造。
 */
let cachedPrompt: string | null = null;

/**
 * 是否应绕过缓存。
 *
 * 抽成独立函数便于测试（断言行为而非直接读 env）+ 未来扩展（如文件 mtime 检测）。
 */
function isCacheDisabled(): boolean {
  return process.env.DISABLE_PROMPT_CACHE === 'true';
}

/**
 * 获取 CEO system prompt：soul.md（身份）+ rule.md（全局硬约束）+ CEO AGENT.md body
 * （角色 / 决策流程 / 工具白名单），三者拼接。
 *
 * CEO AGENT.md 的 YAML frontmatter（工具声明 / 权限等元数据）被剥离，仅注入正文指令。
 *
 * 缓存行为：
 *   - 默认首次调用读盘 + 拼接，后续直接返回缓存值（同进程内 prompt 静态）。
 *   - DISABLE_PROMPT_CACHE=true 时每次都重新读盘（dev 热加载）。
 *
 * @returns CEO system prompt 字符串
 */
export function getCeoSystemPrompt(): string {
  // dev 热加载：绕过缓存，每次读盘。
  if (isCacheDisabled()) {
    return buildCeoPrompt(ceoAgentMdReader());
  }

  // 默认路径：lazy singleton——首次构造，后续命中缓存。
  if (cachedPrompt === null) {
    cachedPrompt = buildCeoPrompt(ceoAgentMdReader());
  }
  return cachedPrompt;
}

/**
 * 拼接 soul+rule 与 CEO AGENT.md body（剥离 frontmatter）。
 *
 * 纯函数，无副作用——便于单测。生产路径从 getCeoSystemPrompt 内部调用，
 * 测试可独立验证其拼接行为。
 */
function buildCeoPrompt(rawCeoAgentMd: string): string {
  const soulAndRule = loadSoulAndRule();
  const body = stripFrontmatter(rawCeoAgentMd);
  return `${soulAndRule}\n\n${body}`;
}

// ─── 测试 seam（命名前缀 `__` 标记仅测试用，生产代码不应调用） ────────────────

/**
 * 【仅测试用】替换 CEO AGENT.md 读取器（用于断言缓存命中 vs 未命中）。
 *
 * 测试用此注入一个带计数器的 reader，验证：
 *   - 首次调用 getCeoSystemPrompt 触发 reader
 *   - 第二次调用不触发 reader（命中缓存）
 *   - DISABLE_PROMPT_CACHE=true 时每次都触发 reader
 *
 * 调用后请记得在 afterEach 调 `__resetCeoSystemPromptCache` 恢复默认 reader。
 */
export function __setCeoAgentMdReader(reader: () => string): void {
  ceoAgentMdReader = reader;
}

/**
 * 【仅测试用】清空缓存槽 + 恢复默认 reader。
 *
 * 每个测试 beforeEach 调用以确保起点干净；afterEach 也可调以避免跨用例泄漏。
 */
export function __resetCeoSystemPromptCache(): void {
  cachedPrompt = null;
  ceoAgentMdReader = defaultReadCeoAgentMd;
}
