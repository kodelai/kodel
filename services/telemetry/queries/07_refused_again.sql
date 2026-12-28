-- An action that was refused: was it tried again, and did it work later? `code` is one of them when there were several.
WITH tries AS (
  SELECT install_id, time, seq, name, json_extract(props, '$.action') AS action, json_extract(props, '$.code') AS code
  FROM events WHERE name IN ('action_done', 'action_failed') AND channel IN ('beta', 'stable')
    AND time >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')
), failed AS (
  SELECT install_id, action, MIN(time) AS first_at, COUNT(*) AS times, MAX(code) AS code
  FROM tries WHERE name = 'action_failed' GROUP BY install_id, action
)
SELECT f.action, f.code, COUNT(*) AS installs, SUM(f.times) AS refusals, SUM(f.times > 1) AS tried_again,
  SUM(EXISTS (SELECT 1 FROM tries t WHERE t.install_id = f.install_id AND t.action = f.action
    AND t.name = 'action_done' AND t.time > f.first_at)) AS worked_later
FROM failed f GROUP BY f.action, f.code ORDER BY installs DESC, refusals DESC;
