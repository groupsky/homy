const featuresPrefix = process.env.FEATURES_TOPIC_PREFIX || 'homy/features'
const haPrefix = process.env.HA_TOPIC_PREFIX || 'homeassistant'

const areas = {
  antre: 'Антре',
  bath1: 'Баня 1',
  bath2: 'Баня 2',
  bath3: 'Баня 3',
  bedroom: 'Спалня',
  boris: 'Борис',
  cabinet: 'Кабинет',
  corridor1: 'Коридор 1',
  corridor2: 'Коридор 2',
  external: 'Вън',
  gergana: 'Гергана',
  irrigation: 'Поливане',
  kitchen: 'Кухня',
  laundry: 'Мокро',
  livingroom: 'Хол',
  martin: 'Мартин',
  roof: 'Покрив',
  service: 'Сервизно',
}

const devices = {
  ...Object.fromEntries(Object.entries(areas).map(([key, name]) => [key, {
    identifiers: `device_area_${key}`,
    name,
    suggested_area: areas[key]
  }])),

  boiler: {
    identifiers: 'boiler_eldom_200l',
    manufacturer: 'eldom',
    model: '200l',
    name: 'Бойлер',
    suggested_area: areas.service
  },

  solarPanel: {
    identifiers: 'solar_panel',
    name: 'Соларен панел',
    suggested_area: areas.roof
  },

  mower: {
    identifiers: 'sunseeker_mower',
    manufacturer: 'sunseeker',
    name: 'Косачка',
    suggested_area: areas.external
  },
}

const haLight = (
  {
    name,
    feature,
    config
  }
) => ({
  [`${name}HaDiscovery`]: {
    type: 'transform',
    input: {
      name: 'inputs/static', params: {
        payload: {
          schema: 'template',
          command_topic: `${featuresPrefix}/light/${feature}/set`,
          command_on_template: JSON.stringify({ state: true, _src: 'ha' }),
          command_off_template: JSON.stringify({ state: false, _src: 'ha' }),
          state_topic: `${featuresPrefix}/light/${feature}/status`,
          state_template: `{{- 'on' if value_json.state else 'off' -}}`,
          unique_id: `homy_light_${feature}`,
          ...config,
          ...(config.object_id && { default_entity_id: `light.${config.object_id}` })
        }
      }
    },
    transform: [],
    output: { name: 'outputs/mqtt', params: { topic: `${haPrefix}/light/${feature}/config`, retain: true } }
  }
})

const haSwitch = (
  {
    name,
    feature_type,
    feature,
    config
  }
) => ({
  [`${name}HaDiscovery`]: {
    type: 'transform',
    input: {
      name: 'inputs/static', params: {
        payload: {
          command_topic: `${featuresPrefix}/${feature_type}/${feature}/set`,
          payload_on: JSON.stringify({ state: true, _src: 'ha' }),
          payload_off: JSON.stringify({ state: false, _src: 'ha' }),
          state_topic: `${featuresPrefix}/${feature_type}/${feature}/status`,
          state_on: 'on',
          state_off: 'off',
          value_template: `{{- 'on' if value_json.state else 'off' -}}`,
          unique_id: `homy_${feature_type}_${feature}`,
          ...config,
          ...(config.object_id && { default_entity_id: `switch.${config.object_id}` })
        }
      }
    },
    transform: [],
    output: { name: 'outputs/mqtt', params: { topic: `${haPrefix}/switch/${feature}/config`, retain: true } }
  }
})

const haSelect = (
  {
    name,
    feature_type,
    feature,
    options,
    config
  }
) => ({
  [`${name}HaDiscovery`]: {
    type: 'transform',
    input: {
      name: 'inputs/static', params: {
        payload: {
          command_topic: `${featuresPrefix}/${feature_type}/${feature}/set`,
          command_template: `{"mode": "{{ value }}"}`,
          state_topic: `${featuresPrefix}/${feature_type}/${feature}/status`,
          options,
          value_template: `{{ value_json.mode if value_json.mode is defined else 'automatic' }}`,
          optimistic: false,
          unique_id: `homy_${feature_type}_${feature}`,
          ...config,
          ...(config.object_id && { default_entity_id: `select.${config.object_id}` })
        }
      }
    },
    transform: [],
    output: { name: 'outputs/mqtt', params: { topic: `${haPrefix}/select/${feature}/config`, retain: true } }
  }
})

// A text box. Home Assistant sends the typed text as plain text, which the
// features topics do not read, so the command template wraps it as JSON:
// {"value": "..."}. The bot that owns it publishes the same shape as status.
const haText = (
  {
    name,
    feature_type,
    feature,
    config
  }
) => ({
  [`${name}HaDiscovery`]: {
    type: 'transform',
    input: {
      name: 'inputs/static', params: {
        payload: {
          command_topic: `${featuresPrefix}/${feature_type}/${feature}/set`,
          command_template: `{"value": "{{ value }}", "_src": "ha"}`,
          state_topic: `${featuresPrefix}/${feature_type}/${feature}/status`,
          value_template: `{{ value_json.value if value_json.value is defined else '' }}`,
          unique_id: `homy_${feature_type}_${feature}`,
          ...config,
          ...(config.object_id && { default_entity_id: `text.${config.object_id}` })
        }
      }
    },
    transform: [],
    output: { name: 'outputs/mqtt', params: { topic: `${haPrefix}/text/${feature}/config`, retain: true } }
  }
})

// A number box. Home Assistant sends the number as plain text, so the
// command template wraps it as JSON: {"value": 2.5}. The bot that owns it
// publishes {"value": ...} as status; a null value shows as unknown (the
// default payload_reset of an MQTT number is "None").
const haNumber = (
  {
    name,
    feature_type,
    feature,
    config
  }
) => ({
  [`${name}HaDiscovery`]: {
    type: 'transform',
    input: {
      name: 'inputs/static', params: {
        payload: {
          command_topic: `${featuresPrefix}/${feature_type}/${feature}/set`,
          command_template: `{"value": {{ value }}, "_src": "ha"}`,
          state_topic: `${featuresPrefix}/${feature_type}/${feature}/status`,
          value_template: `{{ value_json.value if value_json.value is not none else 'None' }}`,
          unique_id: `homy_${feature_type}_${feature}`,
          ...config,
          ...(config.object_id && { default_entity_id: `number.${config.object_id}` })
        }
      }
    },
    transform: [],
    output: { name: 'outputs/mqtt', params: { topic: `${haPrefix}/number/${feature}/config`, retain: true } }
  }
})

const haAutomationSwitch = (
  {
    name,
    bot_name,
    config
  }
) => ({
  [`${name}HaDiscovery`]: {
    type: 'transform',
    input: {
      name: 'inputs/static', params: {
        payload: {
          command_topic: `homy/automation/${bot_name}/control`,
          payload_on: JSON.stringify({ enabled: true }),
          payload_off: JSON.stringify({ enabled: false }),
          state_topic: `homy/automation/${bot_name}/status`,
          state_on: 'on',
          state_off: 'off',
          value_template: `{{- 'on' if value_json.enabled else 'off' -}}`,
          unique_id: `homy_automation_${bot_name}`,
          ...config,
          ...(config.object_id && { default_entity_id: `switch.${config.object_id}` })
        }
      }
    },
    transform: [],
    output: { name: 'outputs/mqtt', params: { topic: `${haPrefix}/switch/automation_${bot_name}/config`, retain: true } }
  }
})

const haButton = (
  {
    name,
    feature,
    config
  }
) => ({
  [`${name}HaDiscovery`]: {
    type: 'transform',
    input: {
      name: 'inputs/static', params: {
        payload: {
          command_topic: `${featuresPrefix}/button/${feature}/trigger`,
          payload_press: JSON.stringify({ _src: 'ha' }),
          unique_id: `homy_button_${feature}`,
          ...config,
          ...(config.object_id && { default_entity_id: `button.${config.object_id}` })
        }
      }
    },
    transform: [],
    output: { name: 'outputs/mqtt', params: { topic: `${haPrefix}/button/${feature}/config`, retain: true } }
  }
})

/**
 * @param {string} name
 * @param {string} feature
 * @param {('door'|'lock'|'window')} device_class
 * @param {object} config
 * @param {string} feature_type
 * @return {Object}
 */
const haBinarySensor = (
  {
    name,
    feature,
    type: device_class,
    config,
    feature_type = device_class === 'lock' ? 'lock' : 'open'
  }
) => ({
  [`${name}HaDiscovery`]: {
    type: 'transform',
    input: {
      name: 'inputs/static', params: {
        payload: {
          name,
          device_class,
          state_topic: `${featuresPrefix}/${feature_type}/${feature}/status`,
          value_template: device_class === 'lock' ? '{{ \'OFF\' if value_json.state else \'ON\' }}' : '{{ \'ON\' if value_json.state else \'OFF\' }}',
          unique_id: `homy_${device_class}_${feature}`,
          ...config,
          ...(config.object_id && { default_entity_id: `binary_sensor.${config.object_id}` })
        }
      }
    },
    transform: [],
    output: { name: 'outputs/mqtt', params: { topic: `${haPrefix}/binary_sensor/${feature}/config`, retain: true } }
  }
})

/**
 * @param {string} name
 * @param {string} feature
 * @param {null|'apparent_power'|'current'|'energy'|'frequency'|'humidity'|'power_factor'|'power'|'pressure'|'reactive_power'|'temperature'|'timestamp'|'voltage'} device_class
 * @param {object} config
 * @param {string} feature_type
 * @return {Object}
 */
const haSensor = (
  {
    name,
    feature,
    type: device_class,
    config,
    feature_type = 'sensor'
  }
) => ({
  [`${name}HaDiscovery`]: {
    type: 'transform',
    input: {
      name: 'inputs/static', params: {
        payload: {
          name,
          device_class,
          state_topic: `${featuresPrefix}/${feature_type}/${feature}/status`,
          value_template: '{{ value_json.state }}',
          unique_id: `homy_${device_class}_${feature}`,
          ...config,
          ...(config.object_id && { default_entity_id: `sensor.${config.object_id}` })
        }
      }
    },
    transform: [],
    output: { name: 'outputs/mqtt', params: { topic: `${haPrefix}/sensor/${feature}/config`, retain: true } }
  }
})

const config = {
  bots: {
    ...haLight({
      name: 'bath2CeilingLight',
      feature: 'bath2_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.bath2,
        object_id: 'bath2_ceiling_light',
        unique_id: 'homy_bath2_ceiling_light',
      }
    }),
    ...haLight({
      name: 'bath3CeilingLight',
      feature: 'bath3_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.bath3,
        object_id: 'bath3_ceiling_light',
        unique_id: 'homy_bath3_ceiling_light',
      }
    }),
    ...haLight({
      name: 'bedroomCeilingLight',
      feature: 'bedroom_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.bedroom,
        object_id: 'bedroom_ceiling_light',
        unique_id: 'homy_bedroom_ceiling_light',
      }
    }),
    ...haLight({
      name: 'martinCeilingLight',
      feature: 'martin_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.martin,
        object_id: 'martin_ceiling_light',
        unique_id: 'homy_martin_ceiling_light',
      }
    }),
    ...haLight({
      name: 'bath1CeilingLight',
      feature: 'bath1_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.bath1,
        object_id: 'bath1_ceiling_light',
        unique_id: 'homy_bath1_ceiling_light',
      }
    }),
    ...haLight({
      name: 'officeCeilingLight',
      feature: 'office_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.cabinet,
        object_id: 'office_ceiling_light',
        unique_id: 'homy_office_ceiling_light',
      }
    }),
    ...haLight({
      name: 'gerganaCeilingLight',
      feature: 'gergana_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.gergana,
        object_id: 'gergana_ceiling_light',
        unique_id: 'homy_gegana_ceiling_light',
      }
    }),
    ...haLight({
      name: 'borisCeilingLight',
      feature: 'boris_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.boris,
        object_id: 'boris_ceiling_light',
        unique_id: 'homy_boris_ceiling_light',
      }
    }),
    ...haLight({
      name: 'laundryCeilingLight',
      feature: 'laundry_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.laundry,
        object_id: 'laundry_ceiling_light',
        unique_id: 'homy_laundry_ceiling_light',
      }
    }),
    ...haLight({
      name: 'corridor2BothCeilingLights',
      feature: 'corridor2_both_ceiling_lights',
      config: {
        name: 'Таван',
        device: devices.corridor2,
        object_id: 'corridor2_both_ceiling_lights',
        unique_id: 'homy_corridor2_both_ceiling_lights',
      }
    }),
    ...haLight({
      name: 'kitchenAllCeilingLights',
      feature: 'kitchen_all_ceiling_lights',
      config: {
        name: 'Таван',
        device: devices.kitchen,
        object_id: 'kitchen_all_ceiling_lights',
        unique_id: 'homy_kitchen_all_ceiling_lights',
      }
    }),
    ...haLight({
      name: 'corridor1CeilingLight',
      feature: 'corridor1_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.corridor1,
        object_id: 'corridor1_ceiling_light',
        unique_id: 'homy_corridor1_ceiling_light',
      }
    }),
    ...haLight({
      name: 'livingroomCeilingLight',
      feature: 'livingroom_ceiling_light',
      config: {
        name: 'Таван',
        device: devices.livingroom,
        object_id: 'livingroom_ceiling_light',
        unique_id: 'homy_livingroom_ceiling_light',
      }
    }),
    ...haLight({
      name: 'externalHouseLights',
      feature: 'external_house_lights',
      config: {
        name: 'Къща',
        device: devices.external,
        object_id: 'external_house_lights',
        unique_id: 'homy_external_house_lights',
      }
    }),

    ...haBinarySensor({
      name: 'frontMainDoorOpen',
      feature_type: 'open',
      feature: 'front_main_door_open',
      type: 'door',
      config: {
        name: 'Входна врата',
        device: devices.antre,
        object_id: 'front_main_door_open',
        unique_id: 'homy_front_main_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'frontSideDoorOpen',
      feature_type: 'open',
      feature: 'front_side_door_open',
      type: 'door',
      config: {
        name: 'Помощна врата',
        device: devices.antre,
        object_id: 'front_side_door_open',
        unique_id: 'homy_front_side_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'laundryWindowOpen',
      feature_type: 'open',
      feature: 'laundry_window_open',
      type: 'window',
      config: {
        name: 'Прозорец',
        device: devices.laundry,
        object_id: 'laundry_window_open',
        unique_id: 'homy_laundry_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'livingWindowOpen',
      feature_type: 'open',
      feature: 'living_window_open',
      type: 'window',
      config: {
        name: 'Прозорец запад',
        device: devices.livingroom,
        object_id: 'living_window_open',
        unique_id: 'homy_living_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'cabinetSouthWindowOpen',
      feature_type: 'open',
      feature: 'cabinet_south_window_open',
      type: 'window',
      config: {
        name: 'Прозорец юг',
        device: devices.cabinet,
        object_id: 'cabinet_south_window_open',
        unique_id: 'homy_cabinet_south_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'cabinetWestWindowOpen',
      feature_type: 'open',
      feature: 'cabinet_west_window_open',
      type: 'window',
      config: {
        name: 'Прозорец запад',
        device: devices.cabinet,
        object_id: 'cabinet_west_window_open',
        unique_id: 'homy_cabinet_west_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'bath1DoorLock',
      feature_type: 'lock',
      feature: 'bath1_door_lock',
      type: 'lock',
      config: {
        name: 'Ключ',
        device: devices.bath1,
        object_id: 'bath1_door_lock',
        unique_id: 'homy_bath1_door_lock',
      },
    }),
    ...haBinarySensor({
      name: 'bath1DoorOpen',
      feature_type: 'open',
      feature: 'bath1_door_open',
      type: 'door',
      config: {
        name: 'Врата',
        device: devices.bath1,
        object_id: 'bath1_door_open',
        unique_id: 'homy_bath1_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'cabinetDoorLock',
      feature_type: 'lock',
      feature: 'cabinet_door_lock',
      type: 'lock',
      config: {
        name: 'Ключ',
        device: devices.cabinet,
        object_id: 'cabinet_door_lock',
        unique_id: 'homy_cabinet_door_lock',
      },
    }),
    ...haBinarySensor({
      name: 'cabinetDoorOpen',
      feature_type: 'open',
      feature: 'cabinet_door_open',
      type: 'door',
      config: {
        name: 'Врата',
        device: devices.cabinet,
        object_id: 'cabinet_door_open',
        unique_id: 'homy_cabinet_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'bath2DoorLock',
      feature_type: 'lock',
      feature: 'bath2_door_lock',
      type: 'lock',
      config: {
        name: 'Ключ',
        device: devices.bath2,
        object_id: 'bath2_door_lock',
        unique_id: 'homy_bath2_door_lock',
      },
    }),
    ...haBinarySensor({
      name: 'bath2DoorOpen',
      feature_type: 'open',
      feature: 'bath2_door_open',
      type: 'door',
      config: {
        name: 'Врата',
        device: devices.bath2,
        object_id: 'bath2_door_open',
        unique_id: 'homy_bath2_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'bath3DoorLock',
      feature_type: 'lock',
      feature: 'bath3_door_lock',
      type: 'lock',
      config: {
        name: 'Ключ',
        device: devices.bath3,
        object_id: 'bath3_door_lock',
        unique_id: 'homy_bath3_door_lock',
      },
    }),
    ...haBinarySensor({
      name: 'bath3DoorOpen',
      feature_type: 'open',
      feature: 'bath3_door_open',
      type: 'door',
      config: {
        name: 'Врата',
        device: devices.bath3,
        object_id: 'bath3_door_open',
        unique_id: 'homy_bath3_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'gerganaDoorLock',
      feature_type: 'lock',
      feature: 'gergana_door_lock',
      type: 'lock',
      config: {
        name: 'Ключ',
        device: devices.gergana,
        object_id: 'gergana_door_lock',
        unique_id: 'homy_gergana_door_lock',
      },
    }),
    ...haBinarySensor({
      name: 'gerganaDoorOpen',
      feature_type: 'open',
      feature: 'gergana_door_open',
      type: 'door',
      config: {
        name: 'Врата',
        device: devices.gergana,
        object_id: 'gergana_door_open',
        unique_id: 'homy_gergana_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'bedroomDoorLock',
      feature_type: 'lock',
      feature: 'bedroom_door_lock',
      type: 'lock',
      config: {
        name: 'Ключ',
        device: devices.bedroom,
        object_id: 'bedroom_door_lock',
        unique_id: 'homy_bedroom_door_lock',
      },
    }),
    ...haBinarySensor({
      name: 'bedroomDoorOpen',
      feature_type: 'open',
      feature: 'bedroom_door_open',
      type: 'door',
      config: {
        name: 'Врата',
        device: devices.bedroom,
        object_id: 'bedroom_door_open',
        unique_id: 'homy_bedroom_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'borisDoorLock',
      feature_type: 'lock',
      feature: 'boris_door_lock',
      type: 'lock',
      config: {
        name: 'Ключ',
        device: devices.boris,
        object_id: 'boris_door_lock',
        unique_id: 'homy_boris_door_lock',
      },
    }),
    ...haBinarySensor({
      name: 'borisDoorOpen',
      feature_type: 'open',
      feature: 'boris_door_open',
      type: 'door',
      config: {
        name: 'Врата',
        device: devices.boris,
        object_id: 'boris_door_open',
        unique_id: 'homy_boris_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'bath1WindowOpen',
      feature_type: 'open',
      feature: 'bath1_window_open',
      type: 'window',
      config: {
        name: 'Прозорец',
        device: devices.bath1,
        object_id: 'bath1_window_open',
        unique_id: 'homy_bath1_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'martinDoorLock',
      feature_type: 'lock',
      feature: 'martin_door_lock',
      type: 'lock',
      config: {
        name: 'Ключ',
        device: devices.martin,
        object_id: 'martin_door_lock',
        unique_id: 'homy_martin_door_lock',
      },
    }),
    ...haBinarySensor({
      name: 'martinDoorOpen',
      feature_type: 'open',
      feature: 'martin_door_open',
      type: 'door',
      config: {
        name: 'Врата',
        device: devices.martin,
        object_id: 'martin_door_open',
        unique_id: 'homy_martin_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'serviceInternalDoorLock',
      feature_type: 'lock',
      feature: 'service_internal_door_lock',
      type: 'lock',
      config: {
        name: 'Ключ вътрешна врата',
        device: devices.service,
        object_id: 'service_internal_door_lock',
        unique_id: 'homy_service_internal_door_lock',
      },
    }),
    ...haBinarySensor({
      name: 'serviceInternalDoorOpen',
      feature_type: 'open',
      feature: 'service_internal_door_open',
      type: 'door',
      config: {
        name: 'Вътрешна врата',
        device: devices.service,
        object_id: 'service_internal_door_open',
        unique_id: 'homy_service_internal_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'kitchenWindowOpen',
      feature_type: 'open',
      feature: 'kitchen_window_open',
      type: 'window',
      config: {
        name: 'Прозорец',
        device: devices.kitchen,
        object_id: 'kitchen_window_open',
        unique_id: 'homy_kitchen_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'bath2WindowOpen',
      feature_type: 'open',
      feature: 'bath2_window_open',
      type: 'window',
      config: {
        name: 'Прозорец',
        device: devices.bath2,
        object_id: 'bath2_window_open',
        unique_id: 'homy_bath2_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'bath3WindowOpen',
      feature_type: 'open',
      feature: 'bath3_window_open',
      type: 'window',
      config: {
        name: 'Прозорец',
        device: devices.bath3,
        object_id: 'bath3_window_open',
        unique_id: 'homy_bath3_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'bedroomExternalDoorOpen',
      feature_type: 'open',
      feature: 'bedroom_external_door_open',
      type: 'door',
      config: {
        name: 'Врата тераса',
        device: devices.bedroom,
        object_id: 'bedroom_external_door_open',
        unique_id: 'homy_bedroom_external_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'bedroomWindowOpen',
      feature_type: 'open',
      feature: 'bedroom_window_open',
      type: 'window',
      config: {
        name: 'Прозорец',
        device: devices.bedroom,
        object_id: 'bedroom_window_open',
        unique_id: 'homy_bedroom_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'martinWestWindowOpen',
      feature_type: 'open',
      feature: 'martin_west_window_open',
      type: 'window',
      config: {
        name: 'Прозорец запад',
        device: devices.martin,
        object_id: 'martin_west_window_open',
        unique_id: 'homy_martin_west_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'martinSouthWindowOpen',
      feature_type: 'open',
      feature: 'martin_south_window_open',
      type: 'window',
      config: {
        name: 'Прозорец юг',
        device: devices.martin,
        object_id: 'martin_south_window_open',
        unique_id: 'homy_martin_south_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'gerganaExternalDoorOpen',
      feature_type: 'open',
      feature: 'gergana_external_door_open',
      type: 'door',
      config: {
        name: 'Врата тераса',
        device: devices.gergana,
        object_id: 'gergana_external_door_open',
        unique_id: 'homy_gergana_external_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'borisExternalDoorOpen',
      feature_type: 'open',
      feature: 'boris_external_door_open',
      type: 'door',
      config: {
        name: 'Врата тераса',
        device: devices.boris,
        object_id: 'boris_external_door_open',
        unique_id: 'homy_boris_external_door_open',
      },
    }),
    ...haBinarySensor({
      name: 'gerganaWindowOpen',
      feature_type: 'open',
      feature: 'gergana_window_open',
      type: 'window',
      config: {
        name: 'Прозорец',
        device: devices.gergana,
        object_id: 'gergana_window_open',
        unique_id: 'homy_gergana_window_open',
      },
    }),
    ...haBinarySensor({
      name: 'borisWindowOpen',
      feature_type: 'open',
      feature: 'boris_window_open',
      type: 'window',
      config: {
        name: 'Прозорец',
        device: devices.boris,
        object_id: 'boris_window_open',
        unique_id: 'homy_boris_window_open',
      },
    }),

    // Read only (#1912): the boiler controller owns the contactor. To heat by
    // hand use the controller's mode or the button "Загрей целия бойлер". The old
    // switch entity is removed by haBoilerContactorSwitchRemoved in config.js.
    ...haBinarySensor({
      name: 'serviceBoilerContactor',
      feature_type: 'relay',
      feature: 'service_boiler_contactor',
      type: 'power',
      config: {
        name: 'Контактор',
        unique_id: 'homy_power_service_boiler_contactor',
        device: devices.boiler,
      }
    }),

    ...haSwitch({
      name: 'irrigationGrassNorthWest',
      feature_type: 'relay',
      feature: 'irrigation_grass_north_west',
      config: {
        name: 'Трева северозапад',
        unique_id: 'irrigation_grass_north_west',
        device: devices.irrigation,
        device_class: 'outlet',
      }
    }),
    ...haSwitch({
      name: 'irrigationGrassPergola',
      feature_type: 'relay',
      feature: 'irrigation_grass_pergola',
      config: {
        name: 'Трева пергола',
        unique_id: 'irrigation_grass_pergola',
        device: devices.irrigation,
        device_class: 'outlet',
      }
    }),
    ...haSwitch({
      name: 'irrigationFlowerPots',
      feature_type: 'relay',
      feature: 'irrigation_flower_pots',
      config: {
        name: 'Саксии',
        unique_id: 'irrigation_flower_pots',
        device: devices.irrigation,
        device_class: 'outlet',
      }
    }),
    ...haSwitch({
      name: 'irrigationFlowerGround',
      feature_type: 'relay',
      feature: 'irrigation_flower_ground',
      config: {
        name: 'Растения',
        unique_id: 'irrigation_flower_ground',
        device: devices.irrigation,
        device_class: 'outlet',
      }
    }),
    ...haSwitch({
      name: 'irrigationGrassWestCenter',
      feature_type: 'relay',
      feature: 'irrigation_grass_west_center',
      config: {
        name: 'Трева запад-център',
        object_id: 'irrigation_grass_west_center',
        unique_id: 'irrigation_grass_west_center',
        device: devices.irrigation,
        device_class: 'outlet',
      }
    }),

    ...haSensor({
      name: 'temperatureBoilerLow',
      feature: 'temperature_boiler_low',
      type: 'temperature',
      config: {
        name: 'Температура долу',
        device: devices.boiler,
        object_id: 'temperature_boiler_low',
        unique_id: 'homy_temperature_boiler_low',
        unit_of_measurement: "°C"
      },
    }),
    ...haSensor({
      name: 'temperatureBoilerHigh',
      feature: 'temperature_boiler_high',
      type: 'temperature',
      config: {
        name: 'Температура горе',
        device: devices.boiler,
        object_id: 'temperature_boiler_high',
        unique_id: 'homy_temperature_boiler_high',
        unit_of_measurement: "°C"
      },
    }),
    ...haSensor({
      name: 'temperatureSolarPanel',
      feature: 'temperature_solar_panel',
      type: 'temperature',
      config: {
        name: 'Температура',
        device: devices.solarPanel,
        object_id: 'temperature_solar_panel',
        unique_id: 'homy_temperature_solar_panel',
        unit_of_measurement: "°C"
      },
    }),
    ...haSensor({
      name: 'temperatureRoomService',
      feature: 'temperature_room_service',
      type: 'temperature',
      config: {
        name: 'Температура',
        device: devices.service,
        object_id: 'temperature_room_service',
        unique_id: 'homy_temperature_room_service',
        unit_of_measurement: "°C"
      },
    }),

    ...haBinarySensor({
      name: 'relaySolarHeaterCirculation',
      feature_type: 'relay',
      feature: 'solar_heater_circulation',
      type: 'power',
      config: {
        name: 'Циркулация',
        device: devices.solarPanel,
        object_id: 'solar_heater_circulation',
        unique_id: 'homy_solar_heater_circulation',
      },
    }),
    ...haBinarySensor({
      name: 'relaySolarHeaterElecticHeater',
      feature_type: 'relay',
      feature: 'solar_heater_electric_heater',
      type: 'power',
      config: {
        name: 'Електрически нагревател',
        device: devices.boiler,
        object_id: 'solar_heater_electric_heater',
        unique_id: 'homy_solar_heater_electric_heater',
      },
    }),

    ...haSelect({
      name: 'boilerControllerMode',
      feature_type: 'control_mode',
      feature: 'boiler_controller',
      options: ['automatic', 'boost', 'manual_on', 'manual_off', 'vacation_3d', 'vacation_5d', 'vacation_7d', 'vacation_10d', 'vacation_14d', 'vacation_until'],
      config: {
        name: 'Режим на управление',
        unique_id: 'boiler_controller_mode',
        device: devices.boiler,
        icon: 'mdi:water-boiler',
      }
    }),

    // Heat the whole tank now: until the bottom is at 60 °C, never the top
    // to 70 °C, for at most 2 h, whatever the night hold and the load gates
    // say; then the controller goes back to automatic (#1912, #1976, #2074).
    ...haButton({
      name: 'boilerBoost',
      feature: 'boiler_boost',
      config: {
        name: 'Загрей целия бойлер',
        device: devices.boiler,
        object_id: 'boiler_boost',
        icon: 'mdi:water-boiler-alert',
        command_topic: `${featuresPrefix}/control_mode/boiler_controller/set`,
        payload_press: JSON.stringify({ mode: 'boost', _src: 'ha' }),
      }
    }),

    ...haSensor({
      name: 'boilerControllerStatus',
      feature: 'boiler_controller_status',
      type: null,
      config: {
        name: 'Състояние на контролера',
        device: devices.boiler,
        object_id: 'boiler_controller_status',
        unique_id: 'homy_boiler_controller_status',
        state_topic: `homy/automation/boiler_controller/status`,
        value_template: '{{ value_json.reason }}',
        json_attributes_topic: `homy/automation/boiler_controller/status`
      },
    }),

    // Baths ready now and the minutes to one more, as a short Bulgarian
    // sentence that the controller writes (#1984). Unknown while the boiler
    // readings are old or missing: the controller then sends no sentence.
    ...haSensor({
      name: 'boilerBathsReady',
      feature: 'boiler_baths_ready',
      type: null,
      config: {
        name: 'Готова вода',
        device: devices.boiler,
        object_id: 'boiler_baths_ready',
        unique_id: 'homy_boiler_baths_ready',
        icon: 'mdi:shower-head',
        state_topic: `homy/automation/boiler_controller/status`,
        value_template: '{{ value_json.bathText if value_json.bathText else None }}',
        json_attributes_topic: `homy/automation/boiler_controller/status`,
        json_attributes_template: '{{ {"bathsReady": value_json.bathsReady, "usableLitres": value_json.usableLitres, "minutesToNextBath": value_json.minutesToNextBath, "boostMinutesToNextBath": value_json.boostMinutesToNextBath, "bathInputs": value_json.bathInputs} | tojson }}'
      },
    }),

    // Hot water used today (#2034): the controller's estimate in litres of
    // 40 °C water since local midnight (or since its start, when it started
    // later that day). Unknown while the boiler readings are old or missing.
    // The larger draws of the day are the attributes.
    ...haSensor({
      name: 'boilerHotWaterUsedToday',
      feature: 'boiler_hot_water_used_today',
      type: 'water',
      config: {
        name: 'Топла вода днес',
        device: devices.boiler,
        object_id: 'boiler_hot_water_used_today',
        unique_id: 'homy_boiler_hot_water_used_today',
        icon: 'mdi:water-thermometer',
        unit_of_measurement: 'L',
        state_class: 'total_increasing',
        state_topic: `homy/automation/boiler_controller/status`,
        value_template: "{{ value_json.get('usedTodayLitres') if value_json.get('usedTodayLitres') is number else None }}",
        json_attributes_topic: `homy/automation/boiler_controller/status`,
        json_attributes_template: '{{ {"usedSince": value_json.get("usedSince"), "drawsToday": value_json.get("drawsToday", [])} | tojson }}'
      },
    }),

    // "Бани довечера" (#1985): the baths of this evening, set by hand. It
    // replaces the learned need of the boiler controller's evening plan for
    // this evening only; the controller clears it at midnight.
    ...haNumber({
      name: 'boilerEveningBaths',
      feature_type: 'number',
      feature: 'boiler_evening_baths',
      config: {
        name: 'Бани довечера',
        device: devices.boiler,
        object_id: 'boiler_evening_baths',
        icon: 'mdi:shower',
        min: 0,
        max: 10,
        step: 0.5,
        mode: 'box',
        unit_of_measurement: 'бани',
      }
    }),

    // The result of the last mode command as a short Bulgarian sentence, so
    // a refused boost or a manual_on that cannot heat yet says why (#1975).
    // The fields of lastCommand are the attributes.
    ...haSensor({
      name: 'boilerControllerLastCommand',
      feature: 'boiler_controller_last_command',
      type: null,
      config: {
        name: 'Последна команда',
        device: devices.boiler,
        object_id: 'boiler_controller_last_command',
        unique_id: 'homy_boiler_controller_last_command',
        icon: 'mdi:message-reply-text',
        state_topic: `${featuresPrefix}/control_mode/boiler_controller/status`,
        value_template: [
          '{%- set c = value_json.lastCommand -%}',
          "{%- set modes = {'automatic': 'автоматичен режим', 'boost': 'загряване на целия бойлер', 'manual_on': 'ръчно включен', 'manual_off': 'ръчно изключен', 'vacation_3d': 'отпуска 3 дни', 'vacation_5d': 'отпуска 5 дни', 'vacation_7d': 'отпуска 7 дни', 'vacation_10d': 'отпуска 10 дни', 'vacation_14d': 'отпуска 14 дни', 'vacation_until': 'отпуска до дата'} -%}",
          "{%- if not c -%}Още няма команда.",
          "{%- elif c.result == 'refused' and c.reason == 'top_at_limit' -%}Загряването не започна: горе е {{ c.top }} °C, границата е {{ c.limit }} °C.",
          "{%- elif c.result == 'refused' and c.reason == 'bottom_at_target' -%}Загряването не започна: долу е {{ c.bottom }} °C, целта е {{ c.bottomTarget }} °C.",
          "{%- elif c.result == 'refused' and c.reason == 'invalid_until' -%}Отпуската не започна: няма валиден час за край.",
          "{%- elif c.result == 'refused' and c.reason == 'unknown_mode' -%}Командата не е приета: непознат режим.",
          "{%- elif c.result == 'refused' -%}Командата не е приета.",
          "{%- elif c.reason == 'top_at_limit' -%}Ръчно включен, но горе е {{ c.top }} °C, границата е {{ c.limit }} °C. Ще грее, когато горе падне с 3 °C под границата.",
          "{%- elif c.reason == 'bottom_at_target' -%}Ръчно включен, но долу е {{ c.bottom }} °C, целта е {{ c.bottomTarget }} °C. Ще грее, когато долу падне с 3 °C под целта.",
          "{%- else -%}Прието: {{ modes.get(c.mode, c.mode) }}.",
          '{%- endif -%}'
        ].join(''),
        json_attributes_topic: `${featuresPrefix}/control_mode/boiler_controller/status`,
        json_attributes_template: '{{ (value_json.lastCommand or {}) | tojson }}'
      },
    }),

    // Automation control switches
    ...haAutomationSwitch({
      name: 'boilerControllerAutomation',
      bot_name: 'boilerController',
      config: {
        name: 'Автоматизация',
        device: devices.boiler,
        object_id: 'automation_boiler_controller',
        icon: 'mdi:robot',
      }
    }),

    ...haAutomationSwitch({
      name: 'irrigationFlowerGroundAutomation',
      bot_name: 'irrigationFlowerGroundSchedule',
      config: {
        name: 'Автоматизация растения',
        device: devices.irrigation,
        object_id: 'automation_irrigation_flower_ground',
        icon: 'mdi:robot',
      }
    }),

    ...haAutomationSwitch({
      name: 'irrigationFlowerPotsAutomation',
      bot_name: 'irrigationFlowerPotsSchedule',
      config: {
        name: 'Автоматизация саксии',
        device: devices.irrigation,
        object_id: 'automation_irrigation_flower_pots',
        icon: 'mdi:robot',
      }
    }),

    ...haAutomationSwitch({
      name: 'irrigationGrassPergolaAutomation',
      bot_name: 'irrigationGrassPergolaSchedule',
      config: {
        name: 'Автоматизация трева пергола',
        device: devices.irrigation,
        object_id: 'automation_irrigation_grass_pergola',
        icon: 'mdi:robot',
      }
    }),

    ...haAutomationSwitch({
      name: 'irrigationGrassNorthWestAutomation',
      bot_name: 'irrigationGrassNorthWestSchedule',
      config: {
        name: 'Автоматизация трева северозапад',
        device: devices.irrigation,
        object_id: 'automation_irrigation_grass_north_west',
        icon: 'mdi:robot',
      }
    }),

    ...haAutomationSwitch({
      name: 'leavingHomeCheckAutomation',
      bot_name: 'leavingHomeCheck',
      config: {
        name: 'Автоматизация',
        device: { identifiers: 'leaving_home_check', name: 'Проверка при тръгване' },
        object_id: 'automation_leaving_home_check',
        icon: 'mdi:home-export-outline',
      }
    }),

    ...haAutomationSwitch({
      name: 'irrigationGrassWestCenterAutomation',
      bot_name: 'irrigationGrassWestCenterSchedule',
      config: {
        name: 'Автоматизация трева запад-център',
        device: devices.irrigation,
        object_id: 'automation_irrigation_grass_west_center',
        icon: 'mdi:robot',
      }
    }),

    ...haButton({
      name: 'tvLivingVolumeUp',
      feature: 'tv_living_volume_up',
      config: {
        name: 'Усили звука',
        device: devices.livingroom,
        object_id: 'tv_living_volume_up',
        icon: 'mdi:volume-plus',
      }
    }),

    ...haButton({
      name: 'tvLivingVolumeDown',
      feature: 'tv_living_volume_down',
      config: {
        name: 'Намали звука',
        device: devices.livingroom,
        object_id: 'tv_living_volume_down',
        icon: 'mdi:volume-minus',
      }
    }),

    // Level of the media computer that drives the living-room speakers; its
    // agent retains this state, homy only reads it
    ...haSensor({
      name: 'livingVolume',
      feature: 'living_volume',
      type: null,
      config: {
        name: 'Ниво на звука',
        device: devices.livingroom,
        object_id: 'living_volume',
        unique_id: 'homy_living_volume',
        state_topic: 'homy/media/living/volume/state',
        value_template: '{{ value_json.volume }}',
        json_attributes_topic: 'homy/media/living/volume/state',
        unit_of_measurement: '%',
        icon: 'mdi:volume-high',
      },
    }),

    ...haButton({
      name: 'tvLivingPower',
      feature: 'tv_living_power',
      config: {
        name: 'Телевизор',
        device: devices.livingroom,
        object_id: 'tv_living_power',
        icon: 'mdi:power',
      }
    }),

    // The safety siren (#1770): stop it, test it, and a maintenance mute
    // that the safetySiren bot turns off by itself after 2 h.
    ...haButton({
      name: 'safetySirenStop',
      feature: 'safety_siren_stop',
      config: {
        name: 'Спри сирената',
        device: devices.corridor1,
        object_id: 'safety_siren_stop',
        icon: 'mdi:alarm-light-off',
      }
    }),
    ...haButton({
      name: 'safetySirenTest',
      feature: 'safety_siren_test',
      config: {
        name: 'Тест на сирената',
        device: devices.corridor1,
        object_id: 'safety_siren_test',
        icon: 'mdi:bullhorn',
      }
    }),
    ...haSwitch({
      name: 'safetySirenMute',
      feature_type: 'switch',
      feature: 'safety_siren_mute',
      config: {
        name: 'Сирената без звук',
        device: devices.corridor1,
        object_id: 'safety_siren_mute',
        icon: 'mdi:bell-off',
      }
    }),
    // Read by the night light bots in config.js; it turns itself off at sunrise
    ...haSwitch({
      name: 'darkSkyTonight',
      feature_type: 'switch',
      feature: 'dark_sky_tonight',
      config: {
        name: 'Тъмно небе тази нощ',
        device: devices.external,
        object_id: 'dark_sky_tonight',
        icon: 'mdi:weather-night',
      }
    }),

    // The mower's rain sensor (#1841); sunseeker-monitoring retains this
    // state, homy only reads it. No expire_after: the mower may go quiet when
    // dry, and the last retained state is still right.
    ...haBinarySensor({
      name: 'mowerRainSensorWet',
      feature: 'mower_rain_sensor_wet',
      type: 'moisture',
      config: {
        name: 'Дъждовен сензор',
        device: devices.mower,
        object_id: 'mower_rain_sensor_wet',
        unique_id: 'homy_mower_rain_sensor_wet',
        state_topic: 'homy/mower/rain',
        value_template: "{{ 'ON' if value_json.wet else 'OFF' }}",
      },
    }),

    // Away mode (#1756): the `away-mode` bot in config.js owns both entities
    ...haSwitch({
      name: 'awayMode',
      feature_type: 'switch',
      feature: 'away_mode',
      config: {
        name: 'Отсъствие',
        device: devices.antre,
        object_id: 'away_mode',
        icon: 'mdi:airplane',
      }
    }),
    // Local date of the return, YYYY-MM-DD, or empty for no date
    ...haText({
      name: 'awayReturnDate',
      feature_type: 'text',
      feature: 'away_return_date',
      config: {
        name: 'Дата на връщане',
        device: devices.antre,
        object_id: 'away_return_date',
        icon: 'mdi:calendar-arrow-right',
        min: 0,
        max: 10,
        pattern: '^(\\d{4}-\\d{2}-\\d{2})?$',
      }
    }),
  },
  gates: {
    mqtt: {
      url: process.env.BROKER,
      clientId: process.env.MQTT_CLIENT_ID,
    },
  }
}

module.exports = config
