import { jest } from '@jest/globals';
import * as client from '@influxdata/influxdb-client';

// The client's real write API on a fake clock, with a transport that stands in
// for the HTTP requests. A long InfluxDB outage takes no real time this way.
let send;
jest.unstable_mockModule('@influxdata/influxdb-client', () => ({
  ...client,
  InfluxDB: class extends client.InfluxDB {
    constructor(options) {
      super({ ...options, transport: { send: (path, body, opts, callbacks) => send(body, callbacks) } });
    }
  }
}));
const { SunseekerMqttInfluxService } = await import('./mqtt-influx-service.js');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const TOPIC = '/device/TEST_DEVICE_0000000000000/update';

describe('an InfluxDB outage', () => {
  let written;
  let previousLogger;

  const up = (body, callbacks) => {
    written.push(...body.split('\n'));
    callbacks.responseStarted({}, 204);
    callbacks.complete();
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    // The client logs every failed attempt.
    previousLogger = client.setLogger({ error: () => {}, warn: () => {} });
    written = [];
    send = up;
  });

  afterEach(() => {
    client.setLogger(previousLogger);
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    ['refuses connections', (body, callbacks) => callbacks.error(new Error('connect ECONNREFUSED'))],
    ['answers 503', (body, callbacks) => callbacks.error(new client.HttpError(503, 'Service Unavailable', '', '1'))]
  ])('of 10 minutes that %s loses no point', async (name, away) => {
    const service = new SunseekerMqttInfluxService({
      mqtt: { url: 'mqtt://mqtt-broker.test', username: 'u', password: 'p', deviceId: 'TEST_DEVICE_0000000000000', appId: 'app' },
      influx: { url: 'http://influxdb.test', token: 'test-token', org: '', bucket: 'test' }
    });
    await service._connectInfluxDB();

    let messages = 0;
    const run = async (duration) => {
      for (let t = 0; t < duration; t += 10 * SECOND) {
        messages++;
        await service._handleMessage(TOPIC, Buffer.from('{"cmd":505,"rain_status":1}'));
        await jest.advanceTimersByTimeAsync(10 * SECOND);
      }
    };
    await run(MINUTE);
    const perMessage = written.length / messages;
    expect(perMessage).toBeGreaterThan(0);
    send = away;
    await run(10 * MINUTE);
    send = up;
    await run(5 * MINUTE);
    await service.writeApi.flush(true);

    expect(written).toHaveLength(messages * perMessage);
    service.writeApi.dispose();
  });
});
