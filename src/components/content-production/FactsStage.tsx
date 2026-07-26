/**
 * FactsStage — GEOFlow ② 事实抽取与确认阶段。
 *
 * 轻量只读列表：展示已确认事实概览，提供跳转 kbIngest 进行完整审核的入口。
 * 完整的 confirm/reject/modify 交互仍在 kbIngest 的 facts tab 里——这里是「生产
 * 前置数据层」的快速查看，避免与 KbIngestPanel 的复杂审核逻辑重复实现。
 *
 * 后续若要在工作台内完成全量审核，可抬升 KbIngestPanel 的 facts tab 为独立组件。
 */
import {useEffect, useState} from 'react';
import {useAppState} from '@/context/AppStateContext';
import {useView} from '@/context/ViewContext';
import {useTheme} from '@/hooks/use-theme';
import {factApi} from '@/lib/electron-api';
import {cn} from '@/lib/utils';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {CheckCircle2, ExternalLink} from 'lucide-react';
import type {EnterpriseFact} from '@/types/domain';

export default function FactsStage() {
  const {currentProject} = useAppState();
  const {navigateTo} = useView();
  const {t, cls} = useTheme();
  const [facts, setFacts] = useState<EnterpriseFact[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!currentProject) {
      setFacts([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const {facts: confirmed} = await factApi.list({
          projectId: currentProject.id,
          status: 'confirmed',
          limit: 50,
        });
        if (!cancelled) setFacts(confirmed);
      } catch (err) {
        console.error('Failed to load confirmed facts:', err);
        if (!cancelled) setFacts([]);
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
        <CheckCircle2 className="w-10 h-10 mx-auto mb-3 opacity-40" />
        <p className="text-sm">{t.noProjectSelected ?? '请先选择一个项目'}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className={cn('text-xl font-bold flex items-center gap-2', cls('text-gray-900', 'text-white'))}>
            <CheckCircle2 className="w-5 h-5 text-primary" />
            {t.geoFlowStepFacts ?? '事实确认'}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t.factsStageDesc ?? '已确认的企业事实作为文章生成的证据包基础。'}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="gap-2 shrink-0"
          onClick={() => navigateTo('kbIngest', {projectId: currentProject.id})}
        >
          <ExternalLink className="w-4 h-4" />
          {t.factsStageGoReview ?? '前往审核'}
        </Button>
      </div>

      {loading ? (
        <div className="space-y-2">
          {Array.from({length: 5}).map((_, i) => (
            <div key={i} className="h-16 rounded-xl bg-gray-100 dark:bg-zinc-800 animate-pulse" />
          ))}
        </div>
      ) : facts.length === 0 ? (
        <div className={cn('text-center py-16 rounded-xl border', cls('border-gray-200', 'border-white/5'))}>
          <p className="text-sm text-muted-foreground">
            {t.factsStageEmpty ?? '尚无已确认事实，请先在知识库中完成事实抽取与确认。'}
          </p>
          <Button
            variant="outline"
            size="sm"
            className="mt-4 gap-2"
            onClick={() => navigateTo('kbIngest', {projectId: currentProject.id})}
          >
            <ExternalLink className="w-4 h-4" />
            {t.factsStageGoExtract ?? '前往抽取事实'}
          </Button>
        </div>
      ) : (
        <div className="space-y-2">
          {facts.map((fact) => (
            <div
              key={fact.id}
              className={cn(
                'flex items-start gap-3 p-3 rounded-xl border',
                cls('bg-white border-gray-100', 'bg-[#1c1c1f] border-white/5'),
              )}
            >
              <Badge variant="secondary" className="text-[10px] shrink-0">
                {fact.fact_type}
              </Badge>
              <div className="flex-1 min-w-0">
                <p className={cn('text-sm font-medium truncate', cls('text-gray-900', 'text-zinc-100'))}>
                  {fact.fact_value}
                </p>
                {fact.source_quote && (
                  <p className={cn('text-xs mt-1 line-clamp-2', cls('text-gray-500', 'text-zinc-400'))}>
                    {fact.source_quote}
                  </p>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
