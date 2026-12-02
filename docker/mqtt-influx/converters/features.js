const {Point} = require('@influxdata/influxdb-client')

/**
 * Feature types that are recorded. These are the on/off things of the house.
 * `sensor` is left out on purpose: the temperatures and meters already have
 * their own measurements, and they publish often. `button` has no state worth
 * a history. A new type is one more word here.
 */
const RECORDED_TYPES = new Set(['light', 'relay', 'open', 'lock', 'switch'])

const NAME = /^[a-z0-9_-]+$/i

/**
 * Converts a feature status, `homy/features/<type>/<name>/status` with the
 * payload `{"state": <value>}`, into one point of the `feature` measurement.
 * Tags `type` and `name` come from the topic.
 *
 * Each JS type of the state has its own field name, so a field never changes
 * type in InfluxDB, whatever feature type sends it:
 * - boolean -> `state_on` (boolean)
 * - number  -> `value` (float, also for whole numbers)
 * - string  -> `state` (string)
 *
 * Anything else (no state, null, an object, NaN, a topic of another shape) is
 * dropped.
 */
module.exports = function features(data, topic) {
    const parts = String(topic || '').split('/')
    if (parts.length !== 5 || parts[0] !== 'homy' || parts[1] !== 'features' || parts[4] !== 'status') {
        return []
    }
    const [, , type, name] = parts
    if (!RECORDED_TYPES.has(type) || !NAME.test(name)) {
        return []
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        return []
    }

    const point = new Point('feature').tag('type', type).tag('name', name)
    const state = data.state
    if (typeof state === 'boolean') {
        point.booleanField('state_on', state)
    } else if (typeof state === 'number') {
        if (!Number.isFinite(state)) return []
        point.floatField('value', state)
    } else if (typeof state === 'string') {
        point.stringField('state', state)
    } else {
        return []
    }
    return [point]
}
