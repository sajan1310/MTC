-- Goods returned to a vendor can come off the Warehouse Pool, not only off
-- Items Stock.
--
-- A return line has always named an Items Master item and debited Items
-- Stock (stock_service's RETURN term). Goods a process made go back too -- a
-- vendor's labour bill puts painted frames in the Warehouse Pool, and the bad
-- ones are sent back to be done again. Returned as an item, they came off an
-- Items Stock that never held them, and the pool went on showing frames that
-- had left.
--
-- The three columns are wastage's (migration 048), with the same meaning.
-- source_type says which ledger a line debits: 'ITEM' is an Items Master
-- item, 'POOL' a Warehouse Pool bucket. Every existing row is an ITEM line,
-- which the default makes true without a backfill. A POOL line names its
-- bucket by Output Item Name (item_name), Product Tag and Color; its size
-- stays '' and its unit 'Pcs', because the pool counts pieces.
ALTER TABLE erp.return_lines
    ADD COLUMN IF NOT EXISTS source_type VARCHAR(10) NOT NULL DEFAULT 'ITEM'
        CHECK (source_type IN ('ITEM', 'POOL'));
ALTER TABLE erp.return_lines
    ADD COLUMN IF NOT EXISTS color VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE erp.return_lines
    ADD COLUMN IF NOT EXISTS product_tag VARCHAR(50) NOT NULL DEFAULT '';

-- How much of a bucket's consumed_qty was sent back to a vendor, next to
-- 048's wasted_qty and for the same reason: Ready to Dispatch reports what is
-- left of consumed_qty as "Dispatched", and a return is not a dispatch.
--
-- A cache column like the rest of this table: _recalculate_warehouse_pool
-- rewrites it in full on every rebuild.
ALTER TABLE erp.warehouse_pool
    ADD COLUMN IF NOT EXISTS returned_qty NUMERIC NOT NULL DEFAULT 0;
