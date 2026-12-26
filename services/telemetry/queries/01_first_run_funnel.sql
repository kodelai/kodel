-- The first run, by install: who opened kodel with nothing set up, and how far they got.
WITH fresh AS (
  SELECT DISTINCT install_id FROM events
  WHERE name = 'app_opened' AND json_extract(props, '$.first') = 1 AND channel IN ('beta', 'stable')
)
SELECT
  COUNT(DISTINCT install_id) AS opened,
  COUNT(DISTINCT CASE WHEN name = 'action_done'
    AND json_extract(props, '$.action') IN ('project_add', 'project_clone') THEN install_id END) AS added_project,
  COUNT(DISTINCT CASE WHEN name = 'action_done' AND json_extract(props, '$.action') = 'task_create'
    THEN install_id END) AS made_task,
  COUNT(DISTINCT CASE WHEN name = 'action_done'
    AND json_extract(props, '$.action') IN ('task_start', 'session_start') THEN install_id END) AS started_work,
  COUNT(DISTINCT CASE WHEN name = 'action_done' AND json_extract(props, '$.action') = 'gate_decide'
    THEN install_id END) AS decided,
  COUNT(DISTINCT CASE WHEN name = 'run_result_seen' THEN install_id END) AS saw_result,
  COUNT(DISTINCT CASE WHEN name = 'run_result_seen' AND json_extract(props, '$.outcome') = 'completed'
    THEN install_id END) AS saw_completed
FROM events
WHERE source = 'ui' AND install_id IN (SELECT install_id FROM fresh);
