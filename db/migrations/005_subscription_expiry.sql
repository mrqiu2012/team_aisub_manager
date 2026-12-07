-- Fill only missing dates, using the term in effect on the purchase date.
UPDATE subscription AS s
SET service_ends_on = (s.purchased_on + make_interval(months => t.cycle_months))::date
FROM subscription_term AS t
WHERE s.service_ends_on IS NULL AND t.subscription_id = s.id
  AND t.valid_from <= s.purchased_on
  AND (t.valid_to IS NULL OR s.purchased_on < t.valid_to);
