-- Dialogs that are opened and not finished, in the last 30 days.
SELECT json_extract(props, '$.dialog') AS dialog,
  SUM(name = 'dialog_opened') AS opened,
  SUM(json_extract(props, '$.result') = 'done') AS done,
  SUM(json_extract(props, '$.result') = 'cancelled') AS cancelled,
  COUNT(DISTINCT install_id) AS installs
FROM events
WHERE name IN ('dialog_opened', 'dialog_closed') AND channel IN ('beta', 'stable')
  AND time >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')
GROUP BY dialog ORDER BY cancelled DESC, opened DESC;
