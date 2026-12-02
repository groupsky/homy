const features = require('../features')

// One point as line protocol, without the timestamp.
const line = (points) => points.map((p) => p.toLineProtocol().replace(/ \d+$/, ''))
const T = 'homy/features'

describe('features converter', () => {
    it('logs a light switched on and off as a boolean state_on', () => {
        expect(line(features({state: true}, `${T}/light/kitchen/status`)))
            .toEqual(['feature,name=kitchen,type=light state_on=T'])
        expect(line(features({state: false}, `${T}/light/kitchen/status`)))
            .toEqual(['feature,name=kitchen,type=light state_on=F'])
    })

    it('logs a relay', () => {
        expect(line(features({state: true}, `${T}/relay/irrigation_grass_west_center/status`)))
            .toEqual(['feature,name=irrigation_grass_west_center,type=relay state_on=T'])
    })

    it('logs a door (open) and a lock', () => {
        expect(line(features({state: false}, `${T}/open/front_door/status`)))
            .toEqual(['feature,name=front_door,type=open state_on=F'])
        expect(line(features({state: true}, `${T}/lock/front_door/status`)))
            .toEqual(['feature,name=front_door,type=lock state_on=T'])
    })

    it('logs a number as a float field value, integers included', () => {
        expect(line(features({state: 21}, `${T}/switch/level/status`)))
            .toEqual(['feature,name=level,type=switch value=21'])
        expect(line(features({state: 21.5}, `${T}/switch/level/status`)))
            .toEqual(['feature,name=level,type=switch value=21.5'])
    })

    it('logs text as a string field', () => {
        expect(line(features({state: 'ON'}, `${T}/switch/pump/status`)))
            .toEqual(['feature,name=pump,type=switch state="ON"'])
    })

    it('never uses one field name for two types', () => {
        const names = [true, 1.5, 'x'].map((s) =>
            features({state: s}, `${T}/switch/a/status`)[0].toLineProtocol().split(' ')[1].split('=')[0])
        expect(new Set(names).size).toBe(3)
    })

    it.each([
        ['null state', {state: null}],
        ['missing state', {other: 1}],
        ['a bare string', 'ON'],
        ['null', null],
        ['an array', [1]],
        ['a nested object', {state: {a: 1}}],
        ['NaN', {state: NaN}],
        ['Infinity', {state: Infinity}],
    ])('drops a bad payload: %s', (_, payload) => {
        expect(features(payload, `${T}/light/kitchen/status`)).toEqual([])
    })

    it('drops types that are not recorded (sensors have their own measurements)', () => {
        expect(features({state: 21.5}, `${T}/sensor/temperature_boiler_low/status`)).toEqual([])
        expect(features({state: true}, `${T}/button/doorbell/status`)).toEqual([])
    })

    it.each([
        'homy/features/light/status',
        'homy/features/light/kitchen/set',
        'homy/features/light/kitchen/status/extra',
        'other/light/kitchen/status',
        'homy/features/light/Kit chen/status',
        'homy/features/light//status',
        undefined,
    ])('drops a topic that is not a feature status: %s', (topic) => {
        expect(features({state: true}, topic)).toEqual([])
    })
})
