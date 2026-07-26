import { dbApi } from '../lib/electron-api';
import type { ChannelStat, PublishRecord } from '../types/domain';

export const publishService = {
  async getByArtifact(artifactId: number): Promise<PublishRecord[]> {
    return dbApi.query(
      `SELECT id, artifact_id, project_id, platform, channel_name, channel_type,
              publish_title, external_id, published_url, status,
              estimated_price, actual_price, published_at, created_at
       FROM publish_records
       WHERE artifact_id = ?
       ORDER BY created_at DESC`,
      [artifactId],
    ) as Promise<PublishRecord[]>;
  },

  async getByProject(projectId: number): Promise<PublishRecord[]> {
    return dbApi.query(
      `SELECT id, artifact_id, project_id, platform, channel_name, channel_type,
              publish_title, external_id, published_url, status,
              estimated_price, actual_price, published_at, created_at
       FROM publish_records
       WHERE project_id = ?
       ORDER BY created_at DESC`,
      [projectId],
    ) as Promise<PublishRecord[]>;
  },

  async getAll(): Promise<PublishRecord[]> {
    return dbApi.query(
      `SELECT id, artifact_id, project_id, platform, channel_name, channel_type,
              publish_title, external_id, published_url, status,
              estimated_price, actual_price, published_at, created_at
       FROM publish_records
       ORDER BY created_at DESC`,
    ) as Promise<PublishRecord[]>;
  },

  /**
   * 广场「超级媒介」分区上半区数据源：按 (channel_name, channel_type) 聚合
   * publish_records，返回每个历史渠道的发布次数与最近发布时间。
   * channel_name 为 NULL 的脏数据不参与统计。
   */
  async getChannelStats(): Promise<ChannelStat[]> {
    return dbApi.query(
      `SELECT channel_name, channel_type,
              COUNT(*) AS publish_count,
              MAX(published_at) AS last_published_at
       FROM publish_records
       WHERE channel_name IS NOT NULL
       GROUP BY channel_name, channel_type
       ORDER BY publish_count DESC`,
    ) as Promise<ChannelStat[]>;
  },

  async publish(artifactId: number, platform: string): Promise<number> {
    const result = await dbApi.exec(
      `INSERT INTO publish_records (
         artifact_id, platform, status, created_at
       ) VALUES (?, ?, 'pending', datetime('now'))`,
      [artifactId, platform],
    );
    return Number(result.lastInsertRowid);
  },

  async updateStatus(id: number, status: PublishRecord['status']): Promise<void> {
    await dbApi.exec(
      'UPDATE publish_records SET status = ? WHERE id = ?',
      [status, id],
    );
  },
};
