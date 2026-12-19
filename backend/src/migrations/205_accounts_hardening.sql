-- Defence in depth: a hold must be denominated in its account's currency, otherwise
-- available-balance arithmetic (which sums holds per account) would mix currencies.
CREATE OR REPLACE FUNCTION account_holds_currency_matches() RETURNS trigger AS $$
DECLARE acct_ccy char(3);
BEGIN
  SELECT currency INTO acct_ccy FROM accounts WHERE id = NEW.account_id;
  IF acct_ccy IS NULL OR NEW.currency IS DISTINCT FROM acct_ccy THEN
    RAISE EXCEPTION 'hold currency % does not match account currency %', NEW.currency, acct_ccy
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER account_holds_currency_check
  BEFORE INSERT OR UPDATE OF account_id, currency ON account_holds
  FOR EACH ROW EXECUTE FUNCTION account_holds_currency_matches();
