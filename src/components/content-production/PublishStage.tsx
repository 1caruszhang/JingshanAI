/**
 * PublishStage — GEOFlow ⑦ 发布 / 可见性阶段（骨架态）。
 *
 * Phase 10 尚未落地：publish:plan/approve/execute 的完整 UI 还在 spec 中。
 * 本组件作为骨架占位，展示：
 * - 「即将上线」提示
 * - 已有 publish_records 历史列表（只读，来自 publishService.getByProject）
 *
 * 待 Phase 10 落地后替换为完整发布工作流 UI。
 */
import {useEffect, useState} from 'react';
import {useAppState} from '@/context/AppStateContext';
import {useTheme} from '@/hooks/use-theme';
import {publishService} from '@/services/publishService';
import {cn} from '@/lib/utils';
import {Badge} from '@/components/ui/badge';
import {Card} from '@/components/ui/card';
import {Send, Clock, ExternalLink} from 'lucide-react';
import type {PublishRecord, PublishStatus} from '@/types/domain';

const STATUS_LABEL: Record<PublishStatus, string> = {
  pending: '待发布',
  publishing: '发布中',
  published: '已发布',
  failed: '失败',
  rejected: '已拒绝',
};

const STATUS_BADGE_VARIANT: Record<PublishStatus, 'default' | 'secondary' | 'destructive'> = {
  pending: 'secondary',
  publishing: 'default',
  published: 'default',
  failed: 'destructive',
  rejected: 'destructive',
};

export default function PublishStage() {
  const {currentProject} = useAppState();
  const {t, cls} = useTheme();
  const [records, setRecords] = useState<PublishRecord[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!currentProject) {
      setRecords([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const data = await publishService.getByProject(currentProject.id);
        if (!cancelled) setRecords(data);
      } catch (err) {
        console.error('Failed to load publish records:', err);
        if (!cancelled) setRecords([]);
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
        <Send className="w-10 h-10 mx-auto mb-3 opacity-40" />
        <p className="text-sm">{t.noProjectSelected ?? '请先选择一个项目'}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className={cn('text-xl font-bold flex items-center gap-2', cls('text-gray-900', 'text-white'))}>
          <Send className="w-5 h-5 text-primary" />
          {t.geoFlowStepPublish ?? '发布'}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t.publishStageDesc ?? '将审核通过的文章发布到目标平台，并检测生成式引擎可见性。'}
        </p>
      </div>

      {/* 骨架态提示 */}
      <Card className={cn('p-4 border-dashed', cls('bg-amber-50/50 border-amber-200', 'bg-amber-950/20 border-amber-800/50'))}>
        <div className="flex items-start gap-3">
          <Clock className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
          <div>
            <p className={cn('text-sm font-medium', cls('text-amber-900', 'text-amber-200'))}>
              {t.publishStageSkeletonTitle ?? '发布功能即将上线'}
            </p>
            <p className={cn('text-xs mt-1', cls('text-amber-700', 'text-amber-300/80'))}>
              {t.publishStageSkeletonDesc ?? '完整的多平台发布工作流（规划、审批、执行、可见性检测）正在开发中。下方为历史发布记录。'}
            </p>
          </div>
        </div>
      </Card>

      {/* 历史发布记录 */}
      <div>
        <h3 className={cn('text-sm font-bold mb-3', cls('text-gray-700', 'text-zinc-200'))}>
          {t.publishStageHistoryTitle ?? '历史发布记录'}
        </h3>
        {loading ? (
          <div className="space-y-2">
            {Array.from({length: 3}).map((_, i) => (
              <div key={i} className="h-14 rounded-xl bg-gray-100 dark:bg-zinc-800 animate-pulse" />
            ))}
          </div>
        ) : records.length === 0 ? (
          <div className={cn('text-center py-12 rounded-xl border', cls('border-gray-200', 'border-white/5'))}>
            <p className="text-sm text-muted-foreground">
              {t.publishStageEmpty ?? '暂无发布记录。'}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {records.map((rec) => (
              <div
                key={rec.id}
                className={cn(
                  'flex items-center gap-3 p-3 rounded-xl border',
                  cls('bg-white border-gray-100', 'bg-[#1c1c1f] border-white/5'),
                )}
              >
                <div className="flex-1 min-w-0">
                  <p className={cn('text-sm font-medium truncate', cls('text-gray-900', 'text-zinc-100'))}>
                    {rec.publish_title || rec.channel_name || `记录 #${rec.id}`}
                  </p>
                  <p className={cn('text-xs mt-0.5', cls('text-gray-500', 'text-zinc-400'))}>
                    {rec.platform} · {new Date(rec.created_at).toLocaleString()}
                  </p>
                </div>
                <Badge variant={STATUS_BADGE_VARIANT[rec.status]} className="shrink-0">
                  {STATUS_LABEL[rec.status]}
                </Badge>
                {rec.published_url && rec.status === 'published' && (
                  <a
                    href={rec.published_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn('shrink-0 p-1.5 rounded-lg transition-colors', cls('hover:bg-gray-100', 'hover:bg-white/10'))}
                    title={t.publishStageOpenUrl ?? '打开发布链接'}
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
