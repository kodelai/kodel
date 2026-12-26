-- Of those who opened kodel with nothing set up and never saw a result: the last place they were at, the last thing
-- that worked, the last action refused, and the last reason the board gave for starting nothing.
WITH fresh AS (
  SELECT DISTINCT install_id FROM events
  WHERE name = 'app_opened' AND json_extract(props, '$.first') = 1 AND channel IN ('beta', 'stable')
), stuck AS (
  SELECT install_id FROM fresh
  WHERE install_id NOT IN (SELECT install_id FROM events WHERE name = 'run_result_seen')
), last AS (
  SELECT install_id,
    (SELECT COALESCE(screen, 'unknown') FROM events e WHERE e.install_id = s.install_id
      AND name = 'screen_opened' ORDER BY time DESC, seq DESC LIMIT 1) AS screen,
    (SELECT json_extract(props, '$.action') FROM events e WHERE e.install_id = s.install_id
      AND name = 'action_done' ORDER BY time DESC, seq DESC LIMIT 1) AS last_done,
    (SELECT json_extract(props, '$.action') || ': ' || json_extract(props, '$.code') FROM events e
      WHERE e.install_id = s.install_id AND name = 'action_failed' ORDER BY time DESC, seq DESC LIMIT 1) AS refused,
    (SELECT json_extract(props, '$.code') FROM events e WHERE e.install_id = s.install_id
      AND name = 'error_shown' AND json_extract(props, '$.place') = 'board' ORDER BY time DESC, seq DESC LIMIT 1) AS blocked
  FROM stuck s
)
SELECT screen, last_done, refused, blocked, COUNT(*) AS installs FROM last
GROUP BY screen, last_done, refused, blocked ORDER BY installs DESC;
