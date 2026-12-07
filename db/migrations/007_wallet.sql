-- One company wallet. Currency balances are derived from its immutable entries.
CREATE TABLE wallet_entry (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    charge_id bigint UNIQUE REFERENCES charge,
    operation_id uuid UNIQUE,
    deposit_amount numeric(16,4),
    deposit_currency text CHECK (deposit_currency ~ '^[A-Z]{3}$'),
    deposit_on date,
    note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (charge_id IS NOT NULL AND num_nonnulls(operation_id, deposit_amount, deposit_currency, deposit_on) = 0)
        OR (charge_id IS NULL AND num_nonnulls(operation_id, deposit_amount, deposit_currency, deposit_on) = 4 AND deposit_amount > 0)
    )
);

-- Already-paid historical charges are ledger entries. Open reimbursements still await posting.
INSERT INTO wallet_entry(charge_id)
SELECT c.id FROM charge c JOIN subscription_term t ON t.id=c.term_id
WHERE t.funding <> 'employee_reimbursed' OR c.reimbursed_on IS NOT NULL;

CREATE VIEW v_wallet_entry AS
SELECT w.id, t.subscription_id, w.charge_id, w.note, w.created_at,
       coalesce(t.currency, w.deposit_currency) AS currency,
       coalesce(c.amount, w.deposit_amount) AS amount,
       coalesce(w.deposit_on, CASE t.funding WHEN 'employee_reimbursed' THEN c.reimbursed_on ELSE c.vendor_paid_on END) AS booked_on,
       CASE WHEN w.charge_id IS NULL THEN 'deposit' ELSE t.funding END AS kind,
       CASE WHEN w.charge_id IS NULL THEN w.deposit_amount WHEN t.funding = 'employee_self' THEN 0 ELSE -c.amount END AS delta
FROM wallet_entry w
LEFT JOIN charge c ON c.id = w.charge_id
LEFT JOIN subscription_term t ON t.id = c.term_id;
