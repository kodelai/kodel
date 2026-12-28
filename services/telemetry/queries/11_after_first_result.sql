-- What people do right after they first see how a run ended: the next ten events of that session.
WITH r AS (
  SELECT install_id, session_id, MIN(seq) AS seq FROM events
  WHERE name = 'run_result_seen' AND json_extract(props, '$.first') = 1 AND channel IN ('beta', 'stable')
  GROUP BY install_id
)
SELECT e.seq - r.seq AS nth, e.name,
  COALESCE(json_extract(e.props, '$.action'), json_extract(e.props, '$.control'), e.screen) AS what, COUNT(*) AS installs
FROM events e JOIN r ON e.session_id = r.session_id AND e.seq > r.seq AND e.seq <= r.seq + 10
WHERE e.name <> 'screen_ready' GROUP BY nth, e.name, what ORDER BY nth, installs DESC;
