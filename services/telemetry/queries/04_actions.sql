-- Actions by the share of installs in the last 30 days, with the share of calls that failed. An action that is not
-- listed was used by nobody: compare with the list in docs/telemetry.md.
WITH recent AS (
  SELECT install_id, name, json_extract(props, '$.action') AS action, json_extract(props, '$.choice') AS choice,
    json_extract(props, '$.ms') AS ms, json_extract(props, '$.repeats') AS repeats
  FROM events
  WHERE source = 'ui' AND channel IN ('beta', 'stable') AND time >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')
), total AS (SELECT COUNT(DISTINCT install_id) AS n FROM recent)
SELECT action, choice, COUNT(DISTINCT install_id) AS installs,
  ROUND(100.0 * COUNT(DISTINCT install_id) / (SELECT n FROM total), 1) AS percent,
  COUNT(*) AS times,
  ROUND(100.0 * SUM(name = 'action_failed') / COUNT(*), 1) AS failed_percent,
  ROUND(AVG(ms)) AS avg_ms,
  COALESCE(SUM(repeats), 0) AS clicked_again
FROM recent WHERE action IS NOT NULL
GROUP BY action, choice ORDER BY installs DESC, times DESC;
