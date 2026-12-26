-- Of the installs first seen each week: how many came back on day 1, within days 7-13 and within days 30-36. Empty while
-- those days are not over for the whole week.
WITH seen AS (
  SELECT DISTINCT install_id, date(time) AS day FROM events WHERE source = 'ui' AND channel IN ('beta', 'stable')
), born AS (SELECT install_id, MIN(day) AS first FROM seen GROUP BY install_id)
SELECT strftime('%Y-%W', first) AS week, COUNT(DISTINCT born.install_id) AS installs,
  CASE WHEN julianday(date('now')) - julianday(MAX(first)) > 1 THEN
    COUNT(DISTINCT CASE WHEN julianday(day) - julianday(first) = 1 THEN born.install_id END) END AS day_1,
  CASE WHEN julianday(date('now')) - julianday(MAX(first)) > 13 THEN
    COUNT(DISTINCT CASE WHEN julianday(day) - julianday(first) BETWEEN 7 AND 13 THEN born.install_id END) END AS day_7,
  CASE WHEN julianday(date('now')) - julianday(MAX(first)) > 36 THEN
    COUNT(DISTINCT CASE WHEN julianday(day) - julianday(first) BETWEEN 30 AND 36 THEN born.install_id END) END AS day_30
FROM born JOIN seen USING (install_id) GROUP BY week ORDER BY week DESC;
