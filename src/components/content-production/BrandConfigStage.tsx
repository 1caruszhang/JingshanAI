/**
 * BrandConfigStage — GEOFlow ① 企业资料阶段。
 *
 * 组合视图（对齐用户预期：「企业资料 = 已提取的知识库信息 + 品牌配置」）：
 * 1. 知识库条目列表（knowledge_entries）—— 项目已上传/提取的资料，只读预览
 * 2. 品牌配置编辑（BrandConfigPanel）—— 竞品/关键词/禁用词等营销字段
 *
 * 知识库完整管理（上传/索引/删除）仍在 kbIngest view；本 stage 是「生产前置
 * 数据层」的快速查看 + 品牌配置编辑入口。
 */
import {useEffect, useState} from 'react';
import {useAppState} from '@/context/AppStateContext';
import {useView} from '@/context/ViewContext';
import {useTheme} from '@/hooks/use-theme';
import {knowledgeBaseService} from '@/services/knowledgeBaseService';
import BrandConfigPanel from '@/components/knowledge-base/BrandConfigPanel';
import {cn} from '@/lib/utils';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {Building2, FileText, ExternalLink, Inbox} from 'lucide-react';
import type {KnowledgeEntry, KnowledgeEntryStatus} from '@/types/domain';

const STATUS_LABEL: Record<KnowledgeEntryStatus, string> = {
  pending: '待索引',
  indexed: '已索引',
  failed: '索引失败',
};

export default function BrandConfigStage() {
  const {currentProject} = useAppState();
  const {navigateTo} = useView();
  const {t, cls} = useTheme();
  const [entries, setEntries] = useState<KnowledgeEntry[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!currentProject) {
      setEntries([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const data = await knowledgeBaseService.getEntriesByProject(currentProject.id);
        if (!cancelled) setEntries(data);
      } catch (err) {
        console.error('Failed to load knowledge entries:', err);
        if (!cancelled) setEntries([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentProject]);

  if (!currentProject) {
    return (
      <div className={cn('text-center py-16', cls('text-gray-500', 'text-zinc-400'))}>
        <Building2 className="w-10 h-10 mx-auto mb-3 opacity-40" />
        <p className="text-sm">{t.noProjectSelected ?? '请先选择一个项目'}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className={cn('text-xl font-bold flex items-center gap-2', cls('text-gray-900', 'text-white'))}>
            <Building2 className="w-5 h-5 text-primary" />
            {t.geoFlowStepBrand ?? '企业资料'}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t.brandConfigStageDesc ?? '管理企业知识库资料与品牌配置，作为文章生成的数据前置。'}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="gap-2 shrink-0"
          onClick={() => navigateTo('kbIngest', {projectId: currentProject.id})}
        >
          <ExternalLink className="w-4 h-4" />
          {t.brandConfigStageGoKb ?? '前往知识库管理'}
        </Button>
      </div>

      {/* 知识库条目列表 */}
      <div>
        <h3 className={cn('text-sm font-bold mb-3 flex items-center gap-2', cls('text-gray-700', 'text-zinc-200'))}>
          <FileText className="w-4 h-4 text-primary" />
          {t.brandConfigStageEntriesTitle ?? '知识库资料'}
          {entries.length > 0 && (
            <Badge variant="secondary" className="text-[10px]">{entries.length}</Badge>
          )}
        </h3>
        {loading ? (
          <div className="space-y-2">
            {Array.from({length: 3}).map((_, i) => (
              <div key={i} className="h-14 rounded-xl bg-gray-100 dark:bg-zinc-800 animate-pulse" />
            ))}
          </div>
        ) : entries.length === 0 ? (
          <div className={cn('text-center py-10 rounded-xl border border-dashed', cls('border-gray-200', 'border-white/5'))}>
            <Inbox className="w-8 h-8 mx-auto mb-2 opacity-40" />
            <p className="text-sm text-muted-foreground">
              {t.brandConfigStageEntriesEmpty ?? '尚无知识库资料，请先在知识库中上传企业资料。'}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="mt-3 gap-2"
              onClick={() => navigateTo('kbIngest', {projectId: currentProject.id})}
            >
              <ExternalLink className="w-4 h-4" />
              {t.brandConfigStageGoUpload ?? '前往上传资料'}
            </Button>
          </div>
        ) : (
          <div className="space-y-2">
            {entries.map((entry) => (
              <div
                key={entry.id}
                className={cn(
                  'flex items-center gap-3 p-3 rounded-xl border',
                  cls('bg-white border-gray-100', 'bg-[#1c1c1f] border-white/5'),
                )}
              >
                <FileText className={cn('w-4 h-4 shrink-0', cls('text-gray-400', 'text-zinc-500'))} />
                <div className="flex-1 min-w-0">
                  <p className={cn('text-sm font-medium truncate', cls('text-gray-900', 'text-zinc-100'))}>
                    {entry.title || entry.source_file_path || `条目 #${entry.id}`}
                  </p>
                  <p className={cn('text-xs mt-0.5', cls('text-gray-500', 'text-zinc-400'))}>
                    {entry.source_type === 'file' ? '文件' : '文本'} · {new Date(entry.created_at).toLocaleDateString()}
                  </p>
                </div>
                <Badge
                  variant={entry.status === 'indexed' ? 'default' : entry.status === 'failed' ? 'destructive' : 'secondary'}
                  className="shrink-0 text-[10px]"
                >
                  {STATUS_LABEL[entry.status]}
                </Badge>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 品牌配置编辑 */}
      <div>
        <h3 className={cn('text-sm font-bold mb-3 flex items-center gap-2', cls('text-gray-700', 'text-zinc-200'))}>
          <Building2 className="w-4 h-4 text-primary" />
          {t.brandConfigStageConfigTitle ?? '品牌配置'}
        </h3>
        <BrandConfigPanel projectId={currentProject.id} />
      </div>
    </div>
  );
}
