-- What is opened and by how many, and the median time until it was ready; each time belongs to its own opening.
WITH recent AS (
  SELECT * FROM events
  WHERE source = 'ui' AND channel IN ('beta', 'stable') AND time >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')
), total AS (SELECT COUNT(DISTINCT install_id) AS n FROM recent),
places AS (
  SELECT *, SUM(name = 'screen_opened' AND COALESCE(screen, '') NOT LIKE 'panel_%')
    OVER (PARTITION BY session_id ORDER BY seq) AS visit
  FROM recent WHERE name IN ('screen_opened', 'screen_ready')
), opened AS (
  SELECT p.install_id, COALESCE(p.screen, 'unknown') AS screen, json_extract(p.props, '$.section') AS section,
    CASE WHEN p.screen LIKE 'panel_%' THEN NULL ELSE (
      SELECT json_extract(r.props, '$.ms') FROM places r
      WHERE r.name = 'screen_ready' AND r.session_id = p.session_id AND r.visit = p.visit) END AS ms
  FROM places p WHERE p.name = 'screen_opened'
), ranked AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY screen, section ORDER BY ms IS NULL, ms) AS rank,
    COUNT(ms) OVER (PARTITION BY screen, section) AS measured
  FROM opened
)
SELECT screen, section, COUNT(DISTINCT install_id) AS installs,
  ROUND(100.0 * COUNT(DISTINCT install_id) / (SELECT n FROM total), 1) AS percent, COUNT(*) AS times,
  MAX(measured) AS measured, MAX(CASE WHEN rank = (measured + 1) / 2 THEN ms END) AS median_ready_ms
FROM ranked GROUP BY screen, section ORDER BY installs DESC, times DESC;
