-- The runs of the nodes by week, from the daily summaries: outcomes, and who started them.
SELECT strftime('%Y-%W', json_extract(props, '$.day')) AS week,
  COUNT(DISTINCT install_id) AS nodes,
  COUNT(DISTINCT CASE WHEN json_extract(props, '$.runs') <> '{}' THEN install_id END) AS nodes_with_runs,
  SUM(COALESCE(json_extract(props, '$.runs.completed'), 0)) AS completed,
  SUM(COALESCE(json_extract(props, '$.runs.failed'), 0)) AS failed,
  SUM(COALESCE(json_extract(props, '$.runs.canceled'), 0)) AS canceled,
  SUM(json_extract(props, '$.gates')) AS gates,
  SUM(COALESCE(json_extract(props, '$.decisions.approved'), 0)) AS approved,
  SUM(COALESCE(json_extract(props, '$.decisions.rejected'), 0)) AS rejected,
  SUM(json_extract(props, '$.repeats')) AS steps_repeated
FROM events WHERE name = 'daily_summary' AND channel IN ('beta', 'stable')
GROUP BY week ORDER BY week DESC;
