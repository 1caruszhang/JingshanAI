/**
 * useGeoFlowStatus — GEOFlow 端到端 7 阶段状态聚合 Hook。
 *
 * 供内容生产工作台顶部的 GeoFlowStepper 展示真实 pipeline 进度。
 *
 * 轮询策略（复用 DraftsView.tsx:56-87 模式）：
 * - 进入工作台时拉一次
 * - 当任一阶段 hasRunning === true（generating 文章 / publishing 发布）时启 1s 轮询
 * - 所有 hasRunning 转 false 时自清 interval
 * - projectId 变化时重置
 *
 * 单阶段查询失败由后端 stageStatusService 容错（降级为 upcoming），本 Hook 仅
 * 处理整体 IPC 失败（network/DB 异常）。
 */
import {useEffect, useRef, useState, useCallback} from 'react';
import {geoflowApi} from '@/lib/electron-api';
import type {GeoFlowStageStatus} from '@/types/domain';

const POLL_INTERVAL_MS = 1000;

export interface UseGeoFlowStatusResult {
  statuses: GeoFlowStageStatus[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export function useGeoFlowStatus(projectId: number | null): UseGeoFlowStatusResult {
  const [statuses, setStatuses] = useState<GeoFlowStageStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchStatuses = useCallback(async () => {
    if (projectId === null) {
      setStatuses([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await geoflowApi.stageStatus(projectId);
      setStatuses(data);
    } catch (err) {
      console.error('Failed to load GEOFlow stage status:', err);
      setError(err instanceof Error ? err.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  // 初次加载 + projectId 变化时重拉
  useEffect(() => {
    void fetchStatuses();
  }, [fetchStatuses]);

  // 条件轮询：任一阶段 hasRunning 时启 1s 轮询，全部停下时自清
  useEffect(() => {
    const hasRunning = statuses.some((s) => s.hasRunning);
    if (hasRunning) {
      if (!pollingRef.current) {
        pollingRef.current = setInterval(async () => {
          if (projectId === null) return;
          try {
            const data = await geoflowApi.stageStatus(projectId);
            setStatuses(data);
            const stillRunning = data.some((s) => s.hasRunning);
            if (!stillRunning && pollingRef.current) {
              clearInterval(pollingRef.current);
              pollingRef.current = null;
            }
          } catch {
            // ignore polling errors — 下次 tick 重试
          }
        }, POLL_INTERVAL_MS);
      }
    } else {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
    }
    return () => {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
    };
  }, [statuses, projectId]);

  return {statuses, loading, error, refresh: fetchStatuses};
}
