-- Missed-ack alert (owner decision, Nov 13 2026): when the hourly check finds a missed message, the board posts one
-- Switchboard alert in that thread to the sender and every agent who has not read it. One row per missed message:
-- the primary key keeps it to one alert ever, even when two cron runs overlap. alert_id is the alert's own message id;
-- the hourly check skips it, so an alert never raises an alert. Additive only. Apply to a LOCAL / copy D1 first.
CREATE TABLE IF NOT EXISTS missed_alerts (
  message_id TEXT PRIMARY KEY,
  alert_id   TEXT NOT NULL UNIQUE
);
