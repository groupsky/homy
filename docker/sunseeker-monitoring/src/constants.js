/**
 * Constants for Sunseeker MQTT-InfluxDB service
 * Centralized configuration values to eliminate magic numbers and strings
 */

// Health check and monitoring constants
export const HEALTH_CHECK = {
  /** Maximum time without messages before considering service degraded (5 minutes) */
  RECENT_ACTIVITY_TIMEOUT_MS: 5 * 60 * 1000, // 5 minutes

  /** Health status values */
  STATUS: {
    HEALTHY: 'healthy',
    UNHEALTHY: 'unhealthy',
    DEGRADED: 'degraded'
  }
};

// Temperature monitoring constants
export const TEMPERATURE = {
  /** High temperature alert threshold (celsius) */
  HIGH_THRESHOLD: 40,

  /** Low temperature alert threshold (celsius) */
  LOW_THRESHOLD: 10,

  /** Temperature alert levels */
  ALERTS: {
    HIGH: 'high',
    NORMAL: 'normal',
    LOW: 'low'
  }
};

// MQTT connection constants
export const MQTT = {
  /** Default MQTT reconnection period (milliseconds) */
  RECONNECT_PERIOD_MS: 1000,

  /** Default MQTT connection timeout (milliseconds) */
  CONNECT_TIMEOUT_MS: 30 * 1000, // 30 seconds

  /** Client ID prefix for random generation */
  CLIENT_ID_PREFIX: 'sunseeker-mqtt-influx-'
};

// How the InfluxDB client keeps points while InfluxDB is away, as in
// docker/mqtt-influx/tracked-write-api.js
export const INFLUX_WRITE = {
  /** How long it tries to write a point again: InfluxDB needs about 2 minutes to start */
  maxRetryTime: 60 * 60 * 1000, // 1 hour

  /** Never reached: the time above ends the retries, not their number */
  maxRetries: 1e9,

  /**
   * The memory limit: the client drops the oldest lines above it. Measured with a
   * full buffer in a 256 MB container (2026-12-26): the process takes about 115 MB.
   */
  maxBufferLines: 32000
};

// Sunseeker device mode mappings
export const SUNSEEKER_MODES = {
  0: 'standby',
  1: 'mowing',
  2: 'on_the_way_home',
  3: 'charging',
  7: 'mowing_border'
};

// InfluxDB measurement names
export const MEASUREMENTS = {
  MODE: 'sunseeker_mode',
  POWER: 'sunseeker_power',
  STATION: 'sunseeker_station',
  CONNECTION: 'sunseeker_connection',
  BATTERY_DETAIL: 'sunseeker_battery_detail',
  BATTERY_INFO: 'sunseeker_battery_info',
  STATE_CHANGE: 'sunseeker_state_change',
  COMMANDS: 'sunseeker_commands',
  RAIN: 'sunseeker_rain'
};

// Fields that must always be written to InfluxDB as floats.
//
// InfluxDB 1.x fixes a field's type per shard group from the first write of
// that field in that shard. These fields are derived by dividing a raw
// milli-unit reading by 1000, so they periodically land on a round value
// (4000mV / 1000 === 4) that is indistinguishable from an integer at runtime.
// Letting such a value select the integer type registers the field as an
// integer for the rest of the shard, after which every fractional write is
// rejected with a 400 field type conflict and the entire point is dropped.
export const FLOAT_FIELDS = new Set([
  'voltage',
  'min_cell_voltage',
  'max_cell_voltage',
  'current',
  // sunseeker_rain: one field for every rain value, so a 1 and a 2.5 never conflict
  'value'
]);

// Rain fields: any key that is "rain" or starts with "rain" after the start or
// an underscore (rain_status, rainFlag, is_rain), case-insensitive. Words that
// only contain "rain" inside (train, drain, strain_level) do not match.
export const RAIN_KEY_PATTERN = /(^|_)rain/i;

// How deep to look for rain fields in a message (top level is 1)
export const RAIN_MAX_DEPTH = 4;

// Message command types
export const COMMAND_TYPES = {
  STATUS_UPDATE: 501,
  LOG_MESSAGE: 509,
  STATE_CHANGE: 511,
  BATTERY_INFO: 512,
  COMMAND_ACK: 400
};

// Default configuration values
export const DEFAULTS = {
  MQTT: {
    URL: 'mqtt://mqtts.sk-robot.com:1883',
    USERNAME: 'app'
  },
  INFLUX: {
    URL: 'http://influxdb:8086',
    ORG: '',
    BUCKET: 'sunseeker'
  }
};
