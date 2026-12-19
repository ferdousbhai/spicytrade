-- Add stance classification (`supporting`, `risk`, `neutral`) and optional thesis linkage to
-- verified evidence cards so readers and the morning DD workflow can distinguish supporting
-- evidence from falsifying kill-switch receipts.

ALTER TABLE symbol_evidence
  ADD COLUMN stance TEXT NOT NULL DEFAULT 'neutral' CHECK (stance IN ('supporting', 'risk', 'neutral'));

ALTER TABLE symbol_evidence
  ADD COLUMN thesis_id TEXT REFERENCES theses (id) ON DELETE SET NULL;

CREATE INDEX symbol_evidence_thesis_recorded_at ON symbol_evidence (thesis_id, recorded_at DESC);
