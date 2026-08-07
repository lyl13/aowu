-- 021: 增补患者档案与病历字段
-- 覆盖需求：
--   Q190 保存身份证（可选填写）
--   Q192 过敏史独立于既往病史
--   Q30/66 病历增加「主诉」「现病史」（与既有 diagnosis/medical_history/advice 并存）
-- 全部带默认值 NOT NULL，不影响既有写入路径（增量兼容，无需回填）。

ALTER TABLE patients ADD COLUMN id_card text NOT NULL DEFAULT '';
ALTER TABLE patients ADD COLUMN allergy_history text NOT NULL DEFAULT '';

ALTER TABLE visits ADD COLUMN chief_complaint text NOT NULL DEFAULT '';
ALTER TABLE visits ADD COLUMN present_history text NOT NULL DEFAULT '';
