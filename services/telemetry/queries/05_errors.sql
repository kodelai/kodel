-- What fails for people in the last 30 days: the code, where, and how many installs it touches.
SELECT json_extract(props, '$.code') AS code, name,
  COALESCE(json_extract(props, '$.action'), json_extract(props, '$.place')) AS what, screen,
  COUNT(DISTINCT install_id) AS installs, COUNT(*) AS times
FROM events
WHERE name IN ('action_failed', 'error_shown', 'ui_crashed') AND channel IN ('beta', 'stable')
  AND time >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')
GROUP BY code, name, what, screen ORDER BY installs DESC, times DESC;
