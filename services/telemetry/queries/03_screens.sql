-- Screens by the share of installs that opened them in the last 30 days, and how long they took to load.
WITH recent AS (
  SELECT * FROM events
  WHERE source = 'ui' AND channel IN ('beta', 'stable') AND time >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')
), total AS (SELECT COUNT(DISTINCT install_id) AS n FROM recent)
SELECT screen, json_extract(props, '$.section') AS section,
  COUNT(DISTINCT install_id) AS installs,
  ROUND(100.0 * COUNT(DISTINCT install_id) / (SELECT n FROM total), 1) AS percent,
  COUNT(*) AS times,
  (SELECT ROUND(AVG(json_extract(r.props, '$.ms'))) FROM recent r
    WHERE r.name = 'screen_ready' AND r.screen = recent.screen) AS avg_ready_ms
FROM recent WHERE name = 'screen_opened'
GROUP BY screen, section ORDER BY installs DESC, times DESC;
