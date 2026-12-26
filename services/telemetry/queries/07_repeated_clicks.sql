-- The same control or action twice within 2 seconds in one session: something that seemed not to answer.
WITH steps AS (
  SELECT install_id, session_id, screen,
    COALESCE(json_extract(props, '$.control'), json_extract(props, '$.action')) AS what,
    julianday(time) * 86400 AS at,
    LAG(COALESCE(json_extract(props, '$.control'), json_extract(props, '$.action')))
      OVER (PARTITION BY session_id ORDER BY seq) AS before_what,
    LAG(julianday(time) * 86400) OVER (PARTITION BY session_id ORDER BY seq) AS before_at
  FROM events
  WHERE name IN ('clicked', 'action_done', 'action_failed') AND channel IN ('beta', 'stable')
)
SELECT what, screen, COUNT(*) AS times, COUNT(DISTINCT install_id) AS installs
FROM steps WHERE what = before_what AND at - before_at <= 2
GROUP BY what, screen ORDER BY installs DESC, times DESC;
