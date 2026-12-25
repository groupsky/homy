# Replay stored Ioniq readings

`cli/replay-ioniq-sessions.js` runs the `ioniq-sessions` bot offline over stored car and charger
meter readings and prints the trips, charges and parks it makes, one JSON line each. Use it to
check why a stored session looks wrong, or what a change to the bot does to it. It connects to
nothing and writes nothing.

1. Pick the UTC days: from the day of the drive **before** the session to the day of the drive after
   it. The bot starts with an empty state, so the first session of the replay can be incomplete.
2. Copy the raw daily files of these days (see "Raw readings" in `docs/influxdb-schema.md`) to a
   folder outside the repository, because they hold GPS positions:
   - the car: `<RAW_DATA_PATH>/ioniq/<day>.mqtt-ndjson-ioniq.ndjson`
   - the charger meter: `<RAW_DATA_PATH>/monitoring/<day>.monitoring.ndjson` (the script uses only the
     lines of the device `charger`)

   A day that exists only as Parquet must first be written out again as NDJSON with the same lines:
   `{topic, payload}` for the car, the flat reading for the meter.
3. Run it with all the files. Their order does not matter; the readings are sorted by `_tz`, the
   time they were received.

   ```bash
   cd docker/automations
   node cli/replay-ioniq-sessions.js /path/to/copy/*.ndjson > /path/to/copy/sessions.out
   ```

   Keep the output outside the repository too: the trips in it have GPS positions.

4. Find the session by `start_ts` and compare it with the point in `ioniq_sessions`. `seq` always
   differs, and `closed_by` too when the service was restarted during the stored session.

The replay uses the default settings of the bot, which are the ones deployed in
`config/automations/config.js`; if they differ one day, pass them as the second argument of `replay()`.
