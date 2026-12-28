-- Is what the runs made used, and do the agents hold? By week: what the completed runs left, how the agents ended, and
-- how many nodes had no engine an agent could start with.
WITH days AS (
  SELECT install_id, props, strftime('%Y-%W', json_extract(props, '$.day')) AS week,
    json_array_length(props, '$.engines_found') AS found, json_array_length(props, '$.engines_signed_out') AS signed_out
  FROM events WHERE name = 'daily_summary' AND channel IN ('beta', 'stable')
)
SELECT week, COUNT(DISTINCT install_id) AS nodes,
  COUNT(DISTINCT CASE WHEN found = 0 THEN install_id END) AS nodes_without_engine,
  COUNT(DISTINCT CASE WHEN found > 0 AND found = signed_out THEN install_id END) AS nodes_signed_out,
  SUM(COALESCE(json_extract(props, '$.results.merged'), 0)) AS merged,
  SUM(COALESCE(json_extract(props, '$.results.pull_request'), 0)) AS pull_request,
  SUM(COALESCE(json_extract(props, '$.results.committed'), 0)) AS committed,
  SUM(COALESCE(json_extract(props, '$.results.uncommitted'), 0)) AS uncommitted,
  SUM(COALESCE(json_extract(props, '$.results.no_changes'), 0)) AS no_changes,
  SUM(COALESCE(json_extract(props, '$.results.unknown'), 0)) AS unknown,
  SUM(COALESCE(json_extract(props, '$.tasks_done'), 0)) AS tasks_done,
  SUM(COALESCE(json_extract(props, '$.agents.done'), 0)) AS agents_done,
  SUM(COALESCE(json_extract(props, '$.agents.stopped'), 0)) AS agents_stopped,
  SUM(COALESCE(json_extract(props, '$.agents.limit'), 0)) AS agents_limit,
  SUM(COALESCE(json_extract(props, '$.agents.signed_out'), 0)) AS agents_signed_out,
  SUM(COALESCE(json_extract(props, '$.agents.failed'), 0)) AS agents_failed,
  SUM(COALESCE(json_extract(props, '$.agents.lost'), 0)) AS agents_lost
FROM days GROUP BY week ORDER BY week DESC;
