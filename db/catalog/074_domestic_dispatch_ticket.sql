SET ROLE ice_p0_02_owner;

-- 新订单按北京时间共用当日流水，已保存的票号及物流引用不变。
CREATE TABLE IF NOT EXISTS catalog.scm_dispatch_daily_number (
  business_date date PRIMARY KEY,
  last_number bigint NOT NULL
);
REVOKE ALL ON catalog.scm_dispatch_daily_number FROM PUBLIC;

-- 首次启用当日已创建的旧票也占用序号。
INSERT INTO catalog.scm_dispatch_daily_number(business_date, last_number)
SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date, count(*)
FROM catalog.scm_dispatch_order
WHERE (created_at AT TIME ZONE 'Asia/Shanghai')::date = (now() AT TIME ZONE 'Asia/Shanghai')::date
ON CONFLICT (business_date) DO NOTHING;

CREATE OR REPLACE FUNCTION catalog.assign_dispatch_ticket() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  business_day date := (NEW.created_at AT TIME ZONE 'Asia/Shanghai')::date;
  country_name text := upper(btrim(NEW.country));
  prefix text;
  serial_text text;
BEGIN
  prefix := CASE
    WHEN country_name IN ('PH','菲律宾','PHILIPPINES','THE PHILIPPINES') THEN 'PH'
    WHEN country_name IN ('TH','泰国','THAILAND') THEN 'TH'
    WHEN country_name IN ('VN','越南','VIETNAM','VIET NAM') THEN 'VN'
    WHEN country_name IN ('MY','马来西亚','马来','MALAYSIA') THEN 'MY'
    WHEN country_name IN ('ID','印度尼西亚','印尼','INDONESIA') THEN 'ID'
    WHEN country_name IN ('SG','新加坡','SINGAPORE') THEN 'SG'
    WHEN country_name IN ('KH','柬埔寨','CAMBODIA') THEN 'KH'
    WHEN country_name IN ('CN','中国','CHINA') THEN 'CN'
    ELSE 'XX'
  END;

  INSERT INTO catalog.scm_dispatch_daily_number AS counter(business_date, last_number)
  VALUES (business_day, 1)
  ON CONFLICT (business_date) DO UPDATE SET last_number = counter.last_number + 1
  RETURNING last_number::text INTO serial_text;

  NEW.ticket_no := prefix || '-' || to_char(business_day, 'YYYYMMDD') || '-'
    || lpad(serial_text, greatest(3, length(serial_text)), '0');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION catalog.assign_dispatch_ticket() FROM PUBLIC;

CREATE OR REPLACE TRIGGER assign_dispatch_ticket
BEFORE INSERT ON catalog.scm_dispatch_order
FOR EACH ROW EXECUTE FUNCTION catalog.assign_dispatch_ticket();

RESET ROLE;
