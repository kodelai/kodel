-- The first run, by install: how many who opened kodel with nothing set up got to each step, and the median minutes to
-- it. The steps are not nested: a run started at a terminal or by the node skips `start_worked`.
WITH fresh AS (
  SELECT DISTINCT install_id FROM events
  WHERE name = 'app_opened' AND json_extract(props, '$.first') = 1 AND channel IN ('beta', 'stable')
), ui AS (
  SELECT *, json_extract(props, '$.action') AS action FROM events
  WHERE source = 'ui' AND install_id IN (SELECT install_id FROM fresh)
), steps AS (
  SELECT install_id, 1 AS n, 'opened' AS step, MIN(time) AS time FROM ui WHERE name = 'app_opened' GROUP BY install_id
  UNION ALL SELECT install_id, 2, 'added_project', MIN(time) FROM ui
    WHERE name = 'action_done' AND action IN ('project_add', 'project_clone') GROUP BY install_id
  UNION ALL SELECT install_id, 3, 'made_pipeline', MIN(time) FROM ui
    WHERE name = 'action_done' AND action IN ('pipeline_save', 'pipeline_proposal_accept') GROUP BY install_id
  UNION ALL SELECT install_id, 4, 'made_task', MIN(time) FROM ui
    WHERE name = 'action_done' AND action = 'task_create' GROUP BY install_id
  UNION ALL SELECT install_id, 5, 'pressed_start', MIN(time) FROM ui
    WHERE name IN ('action_done', 'action_failed') AND action IN ('task_start', 'session_start') GROUP BY install_id
  UNION ALL SELECT install_id, 6, 'start_worked', MIN(time) FROM ui
    WHERE name = 'action_done' AND action IN ('task_start', 'session_start') GROUP BY install_id
  UNION ALL SELECT install_id, 7, 'opened_run', MIN(time) FROM ui
    WHERE name = 'screen_opened' AND screen IN ('work', 'run') GROUP BY install_id
  UNION ALL SELECT install_id, 8, 'decided_gate', MIN(time) FROM ui
    WHERE name = 'action_done' AND action = 'gate_decide' GROUP BY install_id
  UNION ALL SELECT install_id, 9, 'saw_completed', MIN(time) FROM ui
    WHERE name = 'run_result_seen' AND json_extract(props, '$.outcome') = 'completed' GROUP BY install_id
), names(n, step) AS (
  VALUES (1, 'opened'), (2, 'added_project'), (3, 'made_pipeline'), (4, 'made_task'), (5, 'pressed_start'),
    (6, 'start_worked'), (7, 'opened_run'), (8, 'decided_gate'), (9, 'saw_completed')
), ranked AS (
  SELECT s.n, (julianday(s.time) - julianday(o.time)) * 1440 AS minutes,
    ROW_NUMBER() OVER (PARTITION BY s.n ORDER BY julianday(s.time) - julianday(o.time)) AS rank,
    COUNT(*) OVER (PARTITION BY s.n) AS installs
  FROM steps s JOIN steps o ON o.install_id = s.install_id AND o.n = 1
)
SELECT names.step, COALESCE(MAX(installs), 0) AS installs,
  ROUND(MAX(CASE WHEN rank = (installs + 1) / 2 THEN minutes END), 1) AS median_minutes
FROM names LEFT JOIN ranked USING (n) GROUP BY names.n, names.step ORDER BY names.n;
