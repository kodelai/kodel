-- Of the installs first seen each week: how many came back on day 1, within days 7-13 and within days 30-36.
WITH seen AS (
  SELECT DISTINCT install_id, date(time) AS day FROM events WHERE source = 'ui' AND channel IN ('beta', 'stable')
), born AS (SELECT install_id, MIN(day) AS first FROM seen GROUP BY install_id)
SELECT strftime('%Y-%W', first) AS week, COUNT(DISTINCT born.install_id) AS installs,
  COUNT(DISTINCT CASE WHEN julianday(day) - julianday(first) = 1 THEN born.install_id END) AS day_1,
  COUNT(DISTINCT CASE WHEN julianday(day) - julianday(first) BETWEEN 7 AND 13 THEN born.install_id END) AS day_7,
  COUNT(DISTINCT CASE WHEN julianday(day) - julianday(first) BETWEEN 30 AND 36 THEN born.install_id END) AS day_30
FROM born JOIN seen USING (install_id) GROUP BY week ORDER BY week DESC;
