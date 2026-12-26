const fs = require('fs').promises
const path = require('path')
const { reactive, watch } = require('@vue/reactivity')
const stringify = require('fast-json-stable-stringify')

const MAX_CLEANUP_FLUSHES = 10

function handleStateMigration(botName, cachedData, version, defaultState, migrate) {
  if (cachedData === null) {
    return structuredClone(defaultState)
  }

  const { version: cachedVersion = 1, default: cachedDefault = {}, state: cachedState = {} } = cachedData
  const needsMigration = cachedVersion !== version ||
                        stringify(cachedDefault) !== stringify(defaultState)

  if (!needsMigration) {
    return structuredClone(cachedState || {})
  }

  if (!migrate) {
    console.warn(`[StateManager] Bot ${botName} version/default changed but no migrate function provided, discarding saved state`)
    return structuredClone(defaultState)
  }

  try {
    const migratedState = migrate({ version, defaultState, state: structuredClone(cachedState || {}) })
    return structuredClone(migratedState)
  } catch (error) {
    console.warn(`[StateManager] Migration failed for bot ${botName}, using default state:`, error)
    return structuredClone(defaultState)
  }
}

class StateManager {
  constructor({stateDir = process.env.STATE_DIR || '/app/state', debounceMs = 100, enabled = true} = {}) {
    this.stateDir = stateDir
    this.cache = new Map()
    this.reactiveStates = new Map()
    this.writeTimeouts = new Map()
    // Saves of one bot run one after another, because they share one temp file.
    // botName -> promise of the save that writes now
    this.runningSaves = new Map()
    // botName -> { state, promise } of the one save that starts after it
    this.waitingSaves = new Map()
    this.debounceMs = debounceMs
    this.enabled = enabled
  }

  async _ensureStateDir() {
    try {
      await fs.access(this.stateDir)
    } catch (error) {
      if (error.code === 'ENOENT') {
        await fs.mkdir(this.stateDir, { recursive: true })
      } else {
        throw error
      }
    }
  }

  _getStatePath(botName) {
    return path.join(this.stateDir, `${botName}.json`)
  }

  // `brokenData` replaces a file that is not valid JSON. Without it the bot
  // starts with its default state.
  async _loadFromDisk(botName, brokenData = null, onBroken = () => {}) {
    if (!this.enabled) {
      return null
    }
    const statePath = this._getStatePath(botName)
    let data
    try {
      data = await fs.readFile(statePath, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') {
        return null
      }
      throw error
    }
    try {
      return JSON.parse(data)
    } catch (error) {
      // One broken file must not stop the service, and with it all other bots.
      await this._setAsideCorrupt(botName, statePath, error, brokenData)
      onBroken()
      return brokenData
    }
  }

  // Keeps the broken file for a look. An older .corrupt file is replaced.
  async _setAsideCorrupt(botName, statePath, parseError, brokenData) {
    const corruptPath = `${statePath}.corrupt`
    const used = brokenData ? `state ${stringify(brokenData.state)}` : 'default state'
    console.error(`[StateManager] State file ${statePath} of bot ${botName} is not valid JSON, using ${used} and keeping the file as ${corruptPath}:`, parseError)
    try {
      if (!brokenData) {
        await fs.rename(statePath, corruptPath)
        return
      }
      await fs.copyFile(statePath, corruptPath)
    } catch (error) {
      console.error(`[StateManager] Failed to keep ${statePath} as ${corruptPath}:`, error)
    }
    if (!brokenData) {
      return
    }
    // The replacement must be on disk, or the next start uses the default
    // state. It overwrites the broken file in one step, so a stop before that
    // leaves the broken file to be found again.
    try {
      await this._saveToDisk(botName, brokenData)
    } catch (error) {
      console.error(`[StateManager] Failed to save state for bot ${botName}:`, error)
    }
  }

  // Resolves when this state, or a newer one that replaced it while it waited,
  // is on disk.
  async _saveToDisk(botName, state) {
    if (!this.enabled) {
      return
    }
    const waiting = this.waitingSaves.get(botName)
    if (waiting) {
      waiting.state = state
      return waiting.promise
    }
    const running = this.runningSaves.get(botName)
    if (!running) {
      return this._startSave(botName, state)
    }

    const next = { state }
    const startNext = () => {
      this.waitingSaves.delete(botName)
      return this._startSave(botName, next.state)
    }
    // The caller of the running save handles its error; this save starts anyway.
    next.promise = running.then(startNext, startNext)
    this.waitingSaves.set(botName, next)
    return next.promise
  }

  _startSave(botName, state) {
    const save = this._writeToDisk(botName, state).finally(() => {
      // A waiting save takes over the entry, so there is no gap between the two.
      if (!this.waitingSaves.has(botName)) {
        this.runningSaves.delete(botName)
      }
    })
    this.runningSaves.set(botName, save)
    return save
  }

  async _writeToDisk(botName, state) {
    await this._ensureStateDir()
    const statePath = this._getStatePath(botName)
    const tempPath = `${statePath}.tmp`

    try {
      await fs.writeFile(tempPath, stringify(state, { space: 2 }), 'utf8')
      await fs.rename(tempPath, statePath)
    } catch (error) {
      try {
        await fs.unlink(tempPath)
      } catch (unlinkError) {
      }
      throw error
    }
  }

  _debouncedSave(botName, state) {
    if (!this.enabled) {
      return
    }
    if (this.writeTimeouts.has(botName)) {
      clearTimeout(this.writeTimeouts.get(botName))
    }

    const timeoutId = setTimeout(async () => {
      // Before the save: a change during the save sets a new timer, which must stay.
      this.writeTimeouts.delete(botName)
      try {
        await this._saveToDisk(botName, state)
      } catch (error) {
        console.error(`[StateManager] Failed to save state for bot ${botName}:`, error)
        // Leave a mark without a timer, so flushAll tries again. Not needed when
        // a newer state is about to be saved.
        if (!this.writeTimeouts.has(botName) && !this.runningSaves.has(botName)) {
          this.writeTimeouts.set(botName, null)
        }
      }
    }, this.debounceMs)

    this.writeTimeouts.set(botName, timeoutId)
  }

  async _ensureCached(botName, brokenData, onBroken) {
    if (!this.cache.has(botName)) {
      const diskState = await this._loadFromDisk(botName, brokenData, onBroken)
      this.cache.set(botName, diskState)
    }
  }

  // `brokenState` is used and saved instead of the default state when the state
  // file is not valid JSON. `onBroken` is called then.
  async createBotState(botName, defaultState = {}, version = 1, migrate = null, { brokenState, onBroken } = {}) {
    const cacheKey = `${botName}-${version}-${stringify(defaultState)}`

    if (this.reactiveStates.has(cacheKey)) {
      return this.reactiveStates.get(cacheKey)
    }

    await this._ensureCached(botName, brokenState && { version, default: defaultState, state: brokenState }, onBroken)
    const cachedData = this.cache.get(botName)
    const userState = handleStateMigration(botName, cachedData, version, defaultState, migrate)

    const reactiveState = reactive(userState)

    watch(
      () => reactiveState,
      (newState) => {
        const plainState = JSON.parse(stringify(newState))
        const dataWithMetadata = { version, default: defaultState, state: plainState }
        this.cache.set(botName, structuredClone(dataWithMetadata))
        this._debouncedSave(botName, structuredClone(dataWithMetadata))
      },
      { deep: true, flush: 'sync' }
    )

    this.reactiveStates.set(cacheKey, reactiveState)
    return reactiveState
  }


  async flushAll() {
    const flushPromises = []
    // A bot with a running save is written once more after it, in case that
    // save fails or has an older state.
    const botNames = new Set([...this.writeTimeouts.keys(), ...this.runningSaves.keys()])

    for (const botName of botNames) {
      clearTimeout(this.writeTimeouts.get(botName))
      const state = this.cache.get(botName)
      if (state !== null && state !== undefined) {
        flushPromises.push(this._saveToDisk(botName, state))
      }
    }

    this.writeTimeouts.clear()
    // Wait for all bots, also when the save of one fails.
    const results = await Promise.allSettled(flushPromises)
    const failed = results.find(({ status }) => status === 'rejected')
    if (failed) {
      throw failed.reason
    }
  }

  // Used at shutdown, so a failed save is logged and does not stop the rest.
  async cleanup() {
    // Bots still run here: a change during a flush needs one more. The limit
    // is for a bot that never stops changing its state.
    for (let round = 0; round < MAX_CLEANUP_FLUSHES; round++) {
      try {
        await this.flushAll()
      } catch (error) {
        console.error('[StateManager] Failed to save state during cleanup:', error)
      }
      if (this.writeTimeouts.size === 0 && this.runningSaves.size === 0) {
        break
      }
    }
    this.cache.clear()
    this.reactiveStates.clear()
  }
}

module.exports = StateManager
