-- Where those who never saw a result stopped: the last screen, the last step of the first run and the last error.
WITH fresh AS (
  SELECT DISTINCT install_id FROM events
  WHERE name = 'app_opened' AND json_extract(props, '$.first') = 1 AND channel IN ('beta', 'stable')
), stuck AS (
  SELECT install_id FROM fresh
  WHERE install_id NOT IN (SELECT install_id FROM events WHERE name = 'run_result_seen')
), last AS (
  SELECT install_id,
    (SELECT screen FROM events e WHERE e.install_id = s.install_id AND name = 'screen_opened'
      ORDER BY time DESC, seq DESC LIMIT 1) AS screen,
    (SELECT json_extract(props, '$.step') FROM events e WHERE e.install_id = s.install_id
      AND name = 'onboarding_step' ORDER BY time DESC, seq DESC LIMIT 1) AS step,
    (SELECT json_extract(props, '$.code') FROM events e WHERE e.install_id = s.install_id
      AND name IN ('action_failed', 'error_shown') ORDER BY time DESC, seq DESC LIMIT 1) AS error
  FROM stuck s
)
SELECT screen, step, error, COUNT(*) AS installs FROM last GROUP BY screen, step, error ORDER BY installs DESC;
