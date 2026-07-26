-- 035_publish_records_chaojimeijie.sql
--
-- T7 / #130: 超级媒介发布链路所需的 publish_records 附加列。
--
-- 新增 3 列：
--   order_sn     TEXT     代理商订单号（chaojimeijie /media/order 的 sn 字段，轮询用）
--   resource_id  INTEGER  超级媒介资源 id（/media/order 的 resource_id）
--   preview_url  TEXT     OSS 预览 URL（/media/order 的 content 字段，与 published_url 区分）
--
-- 设计：
--   - published_url 已存在（026），代表"发布后的真实回执 URL"（轮询命中 status=4 时写）
--   - preview_url 是"发布前的 OSS 托管地址"（建订单时写），两者语义不同，分列存储
--   - order_sn 是轮询 key，唯一性靠超级媒介 API 侧校验（sn 必须唯一 ≤64）
--   - resource_id 便于后续按资源维度统计（哪个门户发稿率高）
--
-- 不加 NOT NULL 约束：legacy 渠道（doubao/website）的 record 这 3 列永为 NULL。
-- 不加 CHECK 约束：跟随 026/033 先例（SQLite 无法给现存列加 CHECK，小表不值得 rebuild）。
--
-- 写点：
--   - chaojimeijiePublisher.publish(): order_sn/resource_id/preview_url 一同写入（裸 UPDATE）
--   - chaojimeijiePoller.runChaojimeijiePollPass(): 只读 order_sn，不改这 3 列

ALTER TABLE publish_records ADD COLUMN order_sn TEXT;
ALTER TABLE publish_records ADD COLUMN resource_id INTEGER;
ALTER TABLE publish_records ADD COLUMN preview_url TEXT;
