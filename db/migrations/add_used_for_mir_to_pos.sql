-- Whether a PO can be picked when creating an MIR (chosen on the Create PO screen).
-- Existing POs default to true so they keep showing up for MIR.
ALTER TABLE pos ADD COLUMN IF NOT EXISTS used_for_mir BOOLEAN NOT NULL DEFAULT TRUE;
