const {describe, expect, it, jest} = require('@jest/globals')
const {read} = require('./aspar-mod-16ro')

// A client that answers every read with zeros of the asked length.
const zeros = (_, length) => Promise.resolve({data: new Array(length).fill(0)})
const client = () => ({readHoldingRegisters: jest.fn(zeros), readInputRegisters: jest.fn(zeros)})
const timeout = () => Object.assign(new Error('Timed out'), {name: 'TransactionTimedOutError'})

describe('read', () => {
  const config = {options: {maxMsBetweenReports: 60000}}

  it('skips the read while the last report is recent', async () => {
    const state = {}
    expect(await read(client(), config, state)).toBeDefined()

    const second = client()
    expect(await read(second, config, state)).toBeUndefined()
    expect(second.readHoldingRegisters).not.toHaveBeenCalled()
  })

  it('waits for the next report after a failed read, so a dead module is not read on every poll', async () => {
    const state = {}
    const failing = client()
    failing.readInputRegisters.mockRejectedValueOnce(timeout())
    await expect(read(failing, config, state)).rejects.toThrow('Timed out')

    expect(await read(client(), config, state)).toBeUndefined()
  })

  it('reads at once with force, which the retry after a failed read uses', async () => {
    const state = {}
    const failing = client()
    failing.readInputRegisters.mockRejectedValueOnce(timeout())
    await expect(read(failing, config, state)).rejects.toThrow('Timed out')

    expect(await read(client(), config, state, true)).toMatchObject({outputs: 0})
  })
})

/**
 * Output restore after a board restart (#2008). A fake MOD-16RO: its
 * received-packets counter (input registers 0x20-0x21) counts every request,
 * register 0x33 holds the outputs, register 0x0C the power-up state (def*).
 * A restart sets the counter near 0 and the outputs to the power-up state.
 */
describe('restore after a board restart', () => {
  const {afterEach, beforeEach} = require('@jest/globals')
  const {write} = require('./aspar-mod-16ro')
  const T0 = Date.UTC(2026, 10, 25, 18, 0, 0)
  const MIN = 60 * 1000

  function fakeBoard ({counter = 50000, outputs = 0, defaults = 0} = {}) {
    const board = {counter, outputs, defaults, up: true, requests: [], writes: []}
    const answer = (request) => {
      board.requests.push(request)
      if (!board.up) throw timeout()
      board.counter = (board.counter + 1) >>> 0
    }
    const inputRegister = (r) => {
      if (r === 0x0C) return board.defaults
      if (r === 0x20) return board.counter & 0xFFFF
      if (r === 0x21) return board.counter >>> 16
      if (r === 0x33) return board.outputs
      return 0
    }
    board.client = {
      readHoldingRegisters: jest.fn(async (addr, len) => {
        answer(['holding', addr, len])
        return {data: new Array(len).fill(0)}
      }),
      readInputRegisters: jest.fn(async (addr, len) => {
        answer(['input', addr, len])
        return {data: Array.from({length: len}, (_, i) => inputRegister(addr + i))}
      }),
      writeCoil: jest.fn(async (addr, value) => {
        answer(['coil', addr, value])
        board.writes.push([addr, value])
        const bit = addr & 0x0F
        const word = (addr & 0xFF0) === 0x330 ? 'outputs' : 'defaults'
        board[word] = value ? board[word] | (1 << bit) : board[word] & ~(1 << bit)
      }),
    }
    board.restart = () => {
      board.counter = 3
      board.outputs = board.defaults
    }
    return board
  }

  // relays00-15 as in config/modbus-serial/dry-switches.js, with one override
  const restoreConfig = (restore = {}) => ({
    name: 'relays00-15',
    options: {
      maxMsBetweenReports: 7 * MIN,
      restore: {
        restoreWithinMs: 15 * MIN,
        defaultState: false,
        outputs: {out8: {}, out9: {}, out10: {}, out11: {}, out13: {}, out14: {}, out15: {}},
        ...restore,
      },
    },
  })

  // Calls read() the way the poll loop does, every `step` ms, and keeps what
  // it returns (what index.js publishes).
  async function poll (board, config, state, ms, step = 20) {
    const reports = []
    for (let t = 0; t < ms; t += step) {
      const report = await read(board.client, config, state)
      if (report) reports.push({at: Date.now() - T0, ...report})
      await jest.advanceTimersByTimeAsync(step)
    }
    return reports
  }

  let logs
  beforeEach(() => {
    jest.useFakeTimers({now: T0})
    logs = []
    jest.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')))
    jest.spyOn(console, 'error').mockImplementation((...args) => logs.push(args.join(' ')))
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  const outputWrites = (board) => board.writes.filter(([addr]) => addr >= 0x330)
    .map(([addr, value]) => `out${addr - 0x330}=${value}`)

  it('notices a restart within about 1 s and writes back the wanted outputs, then reports', async () => {
    // out9, out13 (lights) and out14 (boiler contactor) on; out3 has no config
    const board = fakeBoard({outputs: (1 << 9) | (1 << 13) | (1 << 14) | (1 << 3)})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 5000)
    board.restart()
    const restartAt = Date.now() - T0
    const reports = await poll(board, config, state, 3000)

    expect(reports).toHaveLength(1)
    expect(reports[0].at - restartAt).toBeLessThanOrEqual(1100)
    expect(reports[0].outputs).toBe((1 << 9) | (1 << 13) | (1 << 14))
    expect(outputWrites(board)).toEqual(['out9=true', 'out13=true', 'out14=true'])
    const restoreLog = logs.filter((l) => l.includes('restart'))
    expect(restoreLog).toHaveLength(1)
    expect(restoreLog[0]).toMatch(/^relays00-15 restarted/)
    expect(restoreLog[0]).toContain('out9=true')
    expect(restoreLog[0]).toContain('out14=true')
  })

  it('reads 0x33 and writes all outputs in one call, and the report follows at once', async () => {
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.restart()
    board.requests.length = 0
    await jest.advanceTimersByTimeAsync(1000)
    const report = await read(board.client, config, state)
    expect(report.outputs).toBe(1 << 9)
    expect(board.requests.slice(0, 3)).toEqual([
      ['input', 0x20, 2],
      ['input', 0x33, 1],
      ['coil', 0x339, true],
    ])
  })

  it('writes defaultState when the board was gone longer than restoreWithinMs, and never an output with no config', async () => {
    // out9 and out14 on; out3 and out12 have no config, out13 is set to come
    // up on at power-up, so it differs from its defaultState too
    const board = fakeBoard({outputs: (1 << 9) | (1 << 14) | (1 << 3) | (1 << 12)})
    const config = restoreConfig({outputs: {out9: {}, out13: {}, out14: {}, out15: {defaultState: true}}})
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    await poll(board, config, state, 20 * MIN, 200)
    board.defaults = (1 << 3) | (1 << 13)
    board.restart()
    board.up = true
    const reports = await poll(board, config, state, 61 * 1000, 200)

    expect(outputWrites(board).sort()).toEqual(['out13=false', 'out15=true'])
    expect(reports[0].outputs).toBe((1 << 3) | (1 << 15))
    expect(logs.find((l) => l.includes('restarted'))).toMatch(/gone longer than 900000 ms/)
  })

  it('leaves an output as the board came up when it was gone too long and has no defaultState', async () => {
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig({defaultState: undefined})
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    await poll(board, config, state, 16 * MIN, 500)
    board.restart()
    board.up = true
    await poll(board, config, state, 61 * 1000, 200)
    expect(outputWrites(board)).toEqual([])
  })

  it('restores a command whose write failed, not the older report', async () => {
    const board = fakeBoard({outputs: (1 << 13) | (1 << 9) | (1 << 14)})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    await poll(board, config, state, 3000)
    await expect(write(board.client, {out14: false}, config, state)).rejects.toThrow('Timed out')
    await expect(write(board.client, {out11: true}, config, state)).rejects.toThrow('Timed out')
    board.defaults = 0xFFFF
    board.restart()
    board.up = true
    const reports = await poll(board, config, state, 61 * 1000, 100)

    // out14 is off (failed command, the report said on), out11 is on (failed
    // command), out9 and out13 keep their reported value
    expect(outputWrites(board).sort()).toEqual(['out10=false', 'out14=false', 'out15=false', 'out8=false'])
    expect(reports[0].outputs & 0xFF00).toBe((1 << 9) | (1 << 11) | (1 << 12) | (1 << 13))
  })

  it('restores the last command, also when a later one failed', async () => {
    const board = fakeBoard({outputs: 0})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    await write(board.client, {out11: true}, config, state)
    board.up = false
    await poll(board, config, state, 1000)
    await expect(write(board.client, {out11: false}, config, state)).rejects.toThrow('Timed out')
    board.restart()
    board.up = true
    await poll(board, config, state, 61 * 1000, 100)
    expect(outputWrites(board).filter((w) => w.startsWith('out11='))).toEqual(['out11=true'])
    expect(board.outputs & (1 << 11)).toBe(0)
  })

  it('a command before the last report does not count: the report wins', async () => {
    const board = fakeBoard({outputs: 0})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    await write(board.client, {out9: true}, config, state)
    await poll(board, config, state, 100)
    // someone turned out9 off by hand, seen in the next full report
    board.outputs = 0
    await jest.advanceTimersByTimeAsync(7 * MIN)
    await poll(board, config, state, 100)
    board.restart()
    board.outputs = 1 << 9
    await poll(board, config, state, 2000)
    expect(outputWrites(board)).toEqual(['out9=true', 'out9=false'])
  })

  it('backs off a board that does not answer: 1, 2, 4 ... 60 s, and does not throw', async () => {
    const board = fakeBoard()
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    board.requests.length = 0
    const tries = []
    board.client.readInputRegisters.mockImplementation(async () => {
      tries.push(Date.now() - T0)
      throw timeout()
    })
    await poll(board, config, state, 5 * MIN, 50)
    const gaps = tries.slice(1).map((t, i) => Math.round((t - tries[i]) / 1000))
    expect(gaps.slice(0, 7)).toEqual([1, 2, 4, 8, 16, 32, 60])
    expect(new Set(gaps.slice(6))).toEqual(new Set([60]))
  })

  it('the 1 s counter read publishes nothing and reads only 2 registers when there is no restart', async () => {
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 100)
    board.requests.length = 0
    const reports = await poll(board, config, state, 60 * 1000)
    expect(reports).toEqual([])
    expect(board.requests.length).toBeGreaterThanOrEqual(59)
    expect(board.requests.length).toBeLessThanOrEqual(61)
    expect(new Set(board.requests.map((r) => r.join()))).toEqual(new Set(['input,32,2']))
    expect(board.writes).toEqual([])
  })

  it('a counter overflow with matching outputs writes nothing', async () => {
    const board = fakeBoard({counter: 0xFFFFFFF0, outputs: 1 << 9})
    const config = restoreConfig()
    const state = {}
    const reports = await poll(board, config, state, 30 * 1000)
    expect(board.counter).toBeLessThan(100)
    expect(board.writes).toEqual([])
    expect(reports.map((r) => r.outputs)).toEqual([1 << 9, 1 << 9])
    expect(logs.find((l) => l.includes('restarted'))).toMatch(/nothing to write/)
  })

  it('at start writes only the def* coils that differ from the config', async () => {
    // def9 and def13 on; def3 on but out3 has no config; out15 should be on
    const board = fakeBoard({defaults: (1 << 9) | (1 << 13) | (1 << 3)})
    const config = restoreConfig({outputs: {out9: {}, out13: {defaultState: true}, out14: {}, out15: {defaultState: true}}})
    const state = {}
    const reports = await poll(board, config, state, 8 * MIN, 1000)
    expect(board.writes.map(([addr, value]) => `def${addr - 0x0C0}=${value}`).sort()).toEqual(['def15=true', 'def9=false'])
    expect(reports[0].defaultOutputState).toBe((1 << 3) | (1 << 13) | (1 << 15))
    expect(logs.filter((l) => l.includes('power-up state'))).toHaveLength(2)
    expect(reports).toHaveLength(2)
  })

  it('at start writes no def* coil when they match the config', async () => {
    const board = fakeBoard({defaults: 0})
    const state = {}
    await poll(board, restoreConfig(), state, 8 * MIN, 1000)
    expect(board.writes).toEqual([])
  })

  it('sends the report after a restore even when its first read fails', async () => {
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.restart()
    const holding = board.client.readHoldingRegisters
    holding.mockImplementationOnce(async () => { throw timeout() })
    const reports = await poll(board, config, state, 5000)
    expect(outputWrites(board)).toEqual(['out9=true'])
    expect(reports).toHaveLength(1)
    expect(reports[0].outputs).toBe(1 << 9)
  })

  it('a failed def* write does not stop the report and is not tried again while running', async () => {
    const board = fakeBoard({defaults: 1 << 9})
    const config = restoreConfig()
    const state = {}
    board.client.writeCoil.mockImplementationOnce(async () => { throw timeout() })
    const reports = await poll(board, config, state, 30 * MIN, 1000)
    expect(reports.length).toBeGreaterThanOrEqual(4)
    expect(reports.every((r) => r.defaultOutputState === 1 << 9)).toBe(true)
    // one try only, never a def* write in a later report
    expect(board.client.writeCoil).toHaveBeenCalledTimes(1)
    expect(board.writes).toEqual([])
    expect(logs.some((l) => l.startsWith('relays00-15 could not set the power-up state'))).toBe(true)
  })

  it('a restart between the counter read and the output read of a report does not save the power-up outputs', async () => {
    const board = fakeBoard({outputs: (1 << 9) | (1 << 13)})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    // the next report: the board restarts just before its outputs are read
    const original = board.client.readInputRegisters.getMockImplementation()
    board.client.readInputRegisters.mockImplementation(async (addr, len) => {
      if (addr === 0x33) {
        board.client.readInputRegisters.mockImplementation(original)
        board.restart()
      }
      return original(addr, len)
    })
    state.reportPending = true
    const reports = await poll(board, config, state, 5000)
    expect(reports[0].outputs).toBe((1 << 9) | (1 << 13))
    expect(reports.filter((r) => r.outputs === 0)).toEqual([])
    expect(state.reported).toBe((1 << 9) | (1 << 13))
    expect(outputWrites(board)).toEqual(['out9=true', 'out13=true'])
  })

  it('records every output of a command as wanted before the first write', async () => {
    const board = fakeBoard({outputs: 0})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    await expect(write(board.client, {out9: true, out13: true}, config, state)).rejects.toThrow('Timed out')
    expect(state.commands).toEqual({out9: true, out13: true})
    board.restart()
    board.up = true
    await poll(board, config, state, 5000, 100)
    expect(outputWrites(board)).toEqual(['out9=true', 'out13=true'])
  })

  it('maxMsBetweenReports 0 means no periodic full report, also with restore', async () => {
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig()
    config.options.maxMsBetweenReports = 0
    const state = {}
    const reports = await poll(board, config, state, 60 * 1000)
    expect(reports).toHaveLength(1)
    // after the first report only the 1 s counter reads
    const counterReads = board.requests.filter((r) => r.join() === 'input,32,2')
    expect(board.requests.length - counterReads.length).toBe(4)
    expect(counterReads.length).toBeLessThanOrEqual(1 + 4 + 60)
  })

  it('a counter that answers while the full report keeps failing does not reset the back-off', async () => {
    const board = fakeBoard()
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    const tries = []
    board.client.readHoldingRegisters.mockImplementation(async () => {
      tries.push(Date.now() - T0)
      throw timeout()
    })
    state.reportPending = true
    await poll(board, config, state, 5 * MIN, 50)
    const gaps = tries.slice(1).map((t, i) => Math.round((t - tries[i]) / 1000))
    expect(gaps.slice(0, 7)).toEqual([1, 2, 4, 8, 16, 32, 60])
  })

  it('notices a second restart during the report after a restore', async () => {
    const board = fakeBoard({outputs: (1 << 9) | (1 << 13)})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.restart()
    // the board restarts again on the first read of the report
    board.client.readHoldingRegisters.mockImplementationOnce(async () => {
      board.restart()
      throw timeout()
    })
    const reports = await poll(board, config, state, 5000)
    expect(outputWrites(board)).toEqual(['out9=true', 'out13=true', 'out9=true', 'out13=true'])
    expect(reports.at(-1).outputs).toBe((1 << 9) | (1 << 13))
  })

  it('a successful write ends the back-off, so a restart is found at the next poll', async () => {
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    await poll(board, config, state, 40 * 1000, 100)
    board.restart()
    board.up = true
    await write(board.client, {out14: true}, config, state)
    const reports = await poll(board, config, state, 200)
    expect(outputWrites(board)).toEqual(['out14=true', 'out9=true'])
    expect(reports[0].outputs).toBe((1 << 9) | (1 << 14))
  })

  it('a second restart right after the restore writes is found and the wanted state is kept', async () => {
    const board = fakeBoard({outputs: (1 << 9) | (1 << 13)})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.restart()
    // the board restarts again after the restore writes, before the report
    board.client.readHoldingRegisters.mockImplementationOnce(async (addr, len) => {
      board.restart()
      return {data: new Array(len).fill(0)}
    })
    const reports = await poll(board, config, state, 5000)
    expect(reports.every((r) => r.outputs === ((1 << 9) | (1 << 13)))).toBe(true)
    expect(reports).toHaveLength(1)
    expect(outputWrites(board)).toEqual(['out9=true', 'out13=true', 'out9=true', 'out13=true'])
    expect(state.reported).toBe((1 << 9) | (1 << 13))
  })

  it('a write that was acknowledged counts as contact for the length of an outage', async () => {
    const board = fakeBoard({outputs: 1 << 14})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    await jest.advanceTimersByTimeAsync(14 * MIN + 59 * 1000)
    board.up = true
    await write(board.client, {out14: true}, config, state)
    board.up = false
    await jest.advanceTimersByTimeAsync(30 * 1000)
    board.restart()
    board.up = true
    await poll(board, config, state, 61 * 1000, 200)
    // gone 30 s from the write, not 15 min 59 s from the read before it
    expect(logs.find((l) => l.includes('restarted'))).toMatch(/gone \d+ ms/)
    expect(outputWrites(board)).toEqual(['out14=true', 'out14=true'])
  })

  it('tries every differing power-up coil once, even after one times out, and publishes the board value', async () => {
    const board = fakeBoard({outputs: 0, defaults: (1 << 8) | (1 << 9) | (1 << 10)})
    const config = restoreConfig()
    const state = {}
    board.client.writeCoil.mockImplementation(async (addr, value) => {
      if (addr === 0x0C9) throw timeout()
      board.requests.push(['coil', addr, value])
      board.counter += 1
      board.writes.push([addr, value])
      const bit = addr & 0x0F
      board.defaults = value ? board.defaults | (1 << bit) : board.defaults & ~(1 << bit)
    })
    const reports = await poll(board, config, state, 2000)
    const defWrites = board.writes.filter(([addr]) => addr < 0x330).map(([addr]) => addr)
    expect(defWrites).toEqual([0x0C8, 0x0CA])
    expect(reports[0].defaultOutputState).toBe(1 << 9)
    expect(logs.some((l) => l.includes('could not set the power-up state def9'))).toBe(true)
    // no retry while running
    board.client.writeCoil.mockClear()
    await poll(board, config, state, 8 * MIN, 1000)
    expect(board.client.writeCoil).not.toHaveBeenCalled()
  })

  it('a counter reset sent by the driver is not a restart', async () => {
    const board = fakeBoard({outputs: 1 << 14})
    board.client.writeRegisters = jest.fn(async (addr, values) => {
      board.counter = values[0] + (values[1] << 16)
    })
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    await write(board.client, {receivedPackets: 0}, config, state)
    await poll(board, config, state, 3000)
    expect(outputWrites(board)).toEqual([])
    expect(logs.some((l) => l.includes('restarted'))).toBe(false)
  })

  it('logs every output the restore changed, also those of an earlier try', async () => {
    const board = fakeBoard({outputs: (1 << 8) | (1 << 9)})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.restart()
    const original = board.client.writeCoil.getMockImplementation()
    board.client.writeCoil.mockImplementation(async (addr, value) => {
      if (addr === 0x339) {
        board.client.writeCoil.mockImplementation(original)
        throw timeout()
      }
      return original(addr, value)
    })
    await poll(board, config, state, 5000, 100)
    const restoreLog = logs.filter((l) => l.includes('restarted'))
    expect(restoreLog).toHaveLength(1)
    expect(restoreLog[0]).toContain('out8=true')
    expect(restoreLog[0]).toContain('out9=true')
  })

  // Runs `effect` once, instead of the answer or right after it.
  const once = (fn, match, effect) => {
    const original = fn.getMockImplementation()
    fn.mockImplementation(async (addr, value) => {
      if (!match(addr)) return original(addr, value)
      fn.mockImplementation(original)
      return effect(() => original(addr, value))
    })
  }

  it('two restarts in a row after a long outage: the output keeps its default when the first report fails (#2070)', async () => {
    const board = fakeBoard({outputs: 1 << 14})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    await poll(board, config, state, 20 * MIN, 500)
    // back with the boiler contactor on: the restore turns it off
    board.restart()
    board.outputs = 1 << 14
    board.up = true
    once(board.client.readHoldingRegisters, () => true, async () => {
      board.restart()
      throw timeout()
    })
    const reports = await poll(board, config, state, 90 * 1000, 100)
    expect(outputWrites(board)).toEqual(['out14=false'])
    expect(logs.filter((l) => l.includes('restarted'))).toHaveLength(2)
    expect(reports.length).toBeGreaterThan(0)
    expect(reports.every((r) => r.outputs === 0)).toBe(true)
  })

  it('a second restart while the restore after a long outage is not finished keeps the default (#2070)', async () => {
    const board = fakeBoard({outputs: (1 << 9) | (1 << 14)})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    await poll(board, config, state, 20 * MIN, 500)
    board.restart()
    board.outputs = 1 << 9
    board.up = true
    once(board.client.writeCoil, () => true, async () => {
      board.restart()
      throw timeout()
    })
    await poll(board, config, state, 90 * 1000, 100)
    expect(outputWrites(board)).toEqual([])
    expect(board.outputs).toBe(0)
  })

  it('a restore that waits through a long silence uses the default, not the old value', async () => {
    const board = fakeBoard({outputs: 1 << 14})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.restart()
    // the restart is noticed, then the board does not answer for 20 minutes
    once(board.client.readInputRegisters, (addr) => addr === 0x33, async () => {
      board.up = false
      throw timeout()
    })
    await poll(board, config, state, 20 * MIN, 500)
    board.up = true
    await poll(board, config, state, 61 * 1000, 100)
    expect(outputWrites(board)).toEqual([])
    expect(logs.find((l) => l.includes('restarted'))).toMatch(/gone 12\d{5} ms/)
  })

  it('a board that does not count some requests still sends its reports', async () => {
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig()
    const state = {}
    const holding = board.client.readHoldingRegisters.getMockImplementation()
    board.client.readHoldingRegisters.mockImplementation(async (addr, len) => {
      const result = await holding(addr, len)
      board.counter -= 1
      return result
    })
    const reports = await poll(board, config, state, 8 * MIN, 500)
    expect(reports).toHaveLength(2)
    expect(logs.filter((l) => l.includes('restarted'))).toEqual([])
    // also after a real restart, once the counter is no longer low
    board.restart()
    expect((await poll(board, config, state, 60 * 1000)).map((r) => r.outputs)).toEqual([1 << 9])
  })

  it.each([10, 100])('a board that does not count some requests does not look restarted when the reader starts at a low counter (%s)', async (counter) => {
    const board = fakeBoard({counter, outputs: (1 << 9) | (1 << 14)})
    const config = restoreConfig()
    const state = {}
    const holding = board.client.readHoldingRegisters.getMockImplementation()
    board.client.readHoldingRegisters.mockImplementation(async (addr, len) => {
      const result = await holding(addr, len)
      board.counter -= 1
      return result
    })
    const reports = await poll(board, config, state, 8 * MIN, 500)
    expect(logs.filter((l) => l.includes('restarted'))).toEqual([])
    expect(outputWrites(board)).toEqual([])
    expect(reports.map((r) => r.outputs)).toEqual([(1 << 9) | (1 << 14), (1 << 9) | (1 << 14)])
    // a real restart is still noticed, once, and restored
    board.restart()
    await poll(board, config, state, 60 * 1000)
    expect(logs.filter((l) => l.includes('restarted'))).toHaveLength(1)
    expect(board.outputs).toBe((1 << 9) | (1 << 14))
  })

  it('a restart right after the last restore write is noticed, also when the reads after it bring the counter back (#2070)', async () => {
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.restart()
    once(board.client.writeCoil, () => true, async (answer) => {
      await answer()
      board.restart()
      board.counter = 4
    })
    const reports = await poll(board, config, state, 5000)
    expect(outputWrites(board)).toEqual(['out9=true', 'out9=true'])
    expect(reports.map((r) => r.outputs)).toEqual([1 << 9])
    expect(board.outputs).toBe(1 << 9)
  })

  it.each([false, true])('an on command as the first contact after a long outage wins over the default (counter read after it fails: %s) (#2070)', async (counterFails) => {
    // out9 was on before the outage: it still gets its default
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    board.up = false
    await poll(board, config, state, 20 * MIN, 500)
    board.restart()
    board.outputs = 1 << 9
    board.up = true
    if (counterFails) once(board.client.readInputRegisters, () => true, async () => { throw timeout() })
    await write(board.client, {out14: true}, config, state)
    const reports = await poll(board, config, state, 5000)
    expect(outputWrites(board)).toEqual(['out14=true', 'out9=false'])
    expect(board.outputs).toBe(1 << 14)
    expect(reports.at(-1).outputs).toBe(1 << 14)
  })

  it('a command acknowledged before a long outage does not win over the default', async () => {
    const board = fakeBoard()
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    await write(board.client, {out14: true}, config, state)
    board.up = false // before the report that follows the write
    await poll(board, config, state, 20 * MIN, 500)
    board.restart()
    board.outputs = 1 << 14
    board.up = true
    await poll(board, config, state, 61 * 1000, 100)
    expect(outputWrites(board)).toEqual(['out14=true', 'out14=false'])
  })

  // The board is silent, acknowledges a write, does not answer the counter read
  // after it, is silent again and comes back restarted.
  const silentWriteSilent = async (firstMs, secondMs) => {
    const board = fakeBoard({outputs: 1 << 9})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    await jest.advanceTimersByTimeAsync(firstMs)
    once(board.client.readInputRegisters, () => true, async () => { throw timeout() })
    await write(board.client, {out14: true}, config, state)
    await jest.advanceTimersByTimeAsync(secondMs)
    board.restart()
    await poll(board, config, state, 5000)
    return board
  }

  it('an acknowledged write counts as contact also when the counter read after it fails (#2070)', async () => {
    const board = await silentWriteSilent(10 * MIN, 10 * MIN)
    expect(board.outputs).toBe((1 << 9) | (1 << 14))
  })

  it('an acknowledged write does not hide a long silence before it, in which the board may have restarted', async () => {
    const board = await silentWriteSilent(20 * MIN, MIN)
    expect(board.outputs).toBe(1 << 14)
  })

  it('does the power-up check again when the port closed during it, and writes only what still differs (#2070)', async () => {
    const board = fakeBoard({defaults: (1 << 8) | (1 << 9)})
    const config = restoreConfig()
    const state = {}
    once(board.client.writeCoil, (addr) => addr === 0x0C9, async () => {
      throw Object.assign(new Error('Port Not Open'), {name: 'PortNotOpenError'})
    })
    await expect(read(board.client, config, state)).rejects.toThrow('Port Not Open')
    await jest.advanceTimersByTimeAsync(5000)
    const reports = await poll(board, config, state, 8 * MIN, 1000)
    expect(board.writes).toEqual([[0x0C8, false], [0x0C9, false]])
    expect(reports[0].defaultOutputState).toBe(0)
  })

  it('restores a command that never got the bus, and a newer command wins over it (#2070)', async () => {
    const {missed} = require('./aspar-mod-16ro')
    const board = fakeBoard({outputs: (1 << 9) | (1 << 14)})
    const config = restoreConfig()
    const state = {}
    await poll(board, config, state, 2000)
    missed({out14: false, out11: true}, config, state)
    missed({out11: false}, config, state)
    board.restart()
    await poll(board, config, state, 2000)
    expect(outputWrites(board)).toEqual(['out9=true'])
    // a board with no restore config, and a message that is not an object
    const plain = {}
    missed({out14: true}, {options: {}}, plain)
    expect(plain).toEqual({})
    missed(null, config, state)
    expect(await poll(board, config, state, 2000)).toEqual([])
  })

  it('a board with no restore config gets no extra reads', async () => {
    const board = fakeBoard()
    const state = {}
    await poll(board, {options: {maxMsBetweenReports: 7 * MIN}}, state, 60 * 1000)
    // one full report: 1 holding and 3 input register reads
    expect(board.requests).toHaveLength(4)
  })

  it('rejects an unknown output name in the config', async () => {
    const board = fakeBoard()
    await expect(read(board.client, restoreConfig({outputs: {out16: {}}}), {})).rejects.toThrow(/out16/)
  })
})

describe('writeStopBits', () => {
  const {writeStopBits} = require('./aspar-mod-16ro')

  it('puts the stop-bit count in the low byte and keeps the data bits', () => {
    expect(writeStopBits(1, 0x0800)).toBe(0x0801)
    expect(writeStopBits(2, 0x0800)).toBe(0x0802)
  })
})
