-- enterprise_facts: add evidence_tier
--
-- Introduces the evidence tier dimension (verbatim / synthesized / inferred) so
-- the extractor can produce inferred facts (industry, core_advantages, …) that
-- aren't stated verbatim in the source. See doc/inferred_facts_design.md.
-- confidence bands and high-risk gating derive from this column.
ALTER TABLE enterprise_facts ADD COLUMN evidence_tier TEXT;

-- Backfill: every existing fact predates inferred extraction, so all of them
-- were verbatim-sourced (they had to pass sourceQuoteExistsInChunk). Mark them
-- accordingly; user_input facts from the 企业资料 form are also verbatim-grade
-- (confidence 1.0, human-entered).
UPDATE enterprise_facts SET evidence_tier = 'verbatim' WHERE evidence_tier IS NULL;
