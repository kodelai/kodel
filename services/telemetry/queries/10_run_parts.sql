-- Every count of the summaries of the last 30 days, word by word, and on how many nodes. For `features` and `plugins`
-- (what is on) `count` is days: read `nodes`.
WITH days AS (
  SELECT install_id, props FROM events
  WHERE name = 'daily_summary' AND channel IN ('beta', 'stable')
    AND time >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')
)
SELECT p.key AS part, w.key AS word, SUM(w.value) AS count, COUNT(DISTINCT install_id) AS nodes
FROM days, json_each(days.props) AS p, json_each(p.value) AS w WHERE p.type = 'object' GROUP BY part, word
UNION ALL
SELECT p.key, w.value, COUNT(*), COUNT(DISTINCT install_id)
FROM days, json_each(days.props) AS p, json_each(p.value) AS w WHERE p.type = 'array' GROUP BY p.key, w.value
UNION ALL
SELECT p.key, NULL, SUM(p.value), COUNT(DISTINCT install_id)
FROM days, json_each(days.props) AS p WHERE p.type = 'integer' AND p.value > 0 GROUP BY p.key
ORDER BY part, count DESC;
