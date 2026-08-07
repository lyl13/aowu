-- 024b: 诊所级药品隐藏标记
-- 需求：
--   诊所端可自行「隐藏」某些药品（仅对本诊所生效，不改企业 drugs.enabled），
--   隐藏后开方无法选择该药品；药品明细页仍显示（便于取消隐藏）。
--
-- 设计：
--   hidden 加在 organization_drug_prices（organization+drug 的诊所级表，天然按诊所隔离）。
--   注：drugs.origin 已在 024_drug_origin.sql 添加，此处不再重复。

ALTER TABLE organization_drug_prices ADD COLUMN hidden boolean NOT NULL DEFAULT false;
