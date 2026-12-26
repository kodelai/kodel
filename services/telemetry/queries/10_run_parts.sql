-- What the runs are made of, in the last 30 days: every count of the daily summaries, summed.
SELECT parts.key AS part, words.key AS word, SUM(words.value) AS count, COUNT(DISTINCT events.install_id) AS nodes
FROM events, json_each(events.props) AS parts, json_each(parts.value) AS words
WHERE name = 'daily_summary' AND channel IN ('beta', 'stable') AND parts.type = 'object'
  AND time >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')
GROUP BY part, word ORDER BY part, count DESC;
