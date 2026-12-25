-- The counts of an item that was merged into another are over.
--
-- A merge carries the merged item's stock across and leaves its counts where
-- they were: they were never counts of the shelf that is kept. They stayed
-- under the old name, though, and an item's Current Stock starts from the
-- newest count under its name. So an item added again under that name, or
-- renamed to it, started from the merged item's count instead of its own
-- stock: added with 10, it showed 55, goods the kept item already held. A
-- merge logged under the name (049's MERGE row) counted along in the same
-- way, and the Audit report listed the name as moving without a Stock row.
--
-- From now on a merge marks them (items_service._merge_stock_and_delete), and
-- everything that computes stock leaves the marked ones out. They stay in the
-- table as the record of what was counted.
ALTER TABLE erp.stock_adjustments
    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- Those of earlier merges: a name with neither a live item nor a live Stock
-- row. No screen shows such a name, so no figure moves. A name that has been
-- added again since is left alone -- its figure has been on screen, and may
-- have been counted anew.
UPDATE erp.stock_adjustments a
   SET deleted_at = NOW()
 WHERE a.deleted_at IS NULL
   AND NOT EXISTS (
       SELECT 1 FROM erp.items i
        WHERE i.deleted_at IS NULL
          AND lower(btrim(i.item_name)) = lower(btrim(a.item_name))
          AND lower(btrim(COALESCE(i.size, ''))) = lower(btrim(COALESCE(a.size, ''))))
   AND NOT EXISTS (
       SELECT 1 FROM erp.stock s
        WHERE s.deleted_at IS NULL
          AND lower(btrim(s.item_name)) = lower(btrim(a.item_name))
          AND lower(btrim(COALESCE(s.size, ''))) = lower(btrim(COALESCE(a.size, ''))));
