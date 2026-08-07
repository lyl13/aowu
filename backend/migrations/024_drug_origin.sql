-- 024: 药品增加「产地」字段（企业端诊所结算价页展示产地与规格）
-- drugs 表已有 specification(规格)；此处新增 origin(产地)，便于企业维护药品来源信息。

ALTER TABLE drugs ADD COLUMN origin text NOT NULL DEFAULT '';
