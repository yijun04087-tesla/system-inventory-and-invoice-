-- Cups the cafe only sells to other shops: counted per carton in Cup supply and not shown in Stock.
-- supply_only items are also inactive, so every Stock list, count, order and report leaves them out.
ALTER TABLE items ADD COLUMN IF NOT EXISTS supply_only BOOLEAN NOT NULL DEFAULT false;

-- The unit is copied onto each order line, so old orders keep the unit they were made in.
ALTER TABLE supply_order_lines ADD COLUMN IF NOT EXISTS unit TEXT;
UPDATE supply_order_lines l SET unit = i.unit FROM items i WHERE i.id = l.item_id AND l.unit IS NULL;

-- The two printed cups. Only while they are at 0 pcs, because pieces can't be turned into cartons here.
-- Their selling price was for one piece, so it is cleared until somebody types the price of a carton.
WITH moved AS (
  UPDATE items SET supply_only = true, active = false, unit = 'ctn', updated_at = now()
  WHERE lower(name) IN ('12 oz printed cup', '16 oz printed cup') AND qty = 0 AND NOT supply_only
  RETURNING id
), special AS (
  DELETE FROM supply_shop_prices WHERE item_id IN (SELECT id FROM moved)
)
INSERT INTO supply_products (item_id) SELECT id FROM moved
ON CONFLICT (item_id) DO UPDATE SET price = NULL;
