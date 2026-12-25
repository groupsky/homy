module.exports = {
  modbus: {
    port: '/dev/serial/by-path/pci-0000:00:1a.0-usb-0:1.6:1.0-port0',
    portConfig: {
      baudRate: 9600,
      parity: 'even',
    },
  },
  devices: [
    {
      name: 'heat_pump',
      address: 0x01,
      type: 'dds024mr',
    },
  ],
  integrations: {
    console: {},
    mqtt: {
      url: process.env.BROKER,
      publishTopic: process.env.TOPIC,
    },
    ndjson: {
      root: process.env.RAW_DIR,
      stream: process.env.COLLECTION,
      service: process.env.SERVICE_NAME,
    },
  },
}
