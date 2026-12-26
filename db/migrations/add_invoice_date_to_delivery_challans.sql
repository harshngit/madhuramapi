-- Date on the vendor's invoice for this challan. Existing challans have none.
ALTER TABLE delivery_challans
ADD COLUMN IF NOT EXISTS invoice_date DATE;
