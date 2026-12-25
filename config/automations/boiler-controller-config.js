const featuresPrefix = process.env.FEATURES_TOPIC_PREFIX || 'homy/features'

module.exports = {
  bots: {
    boilerController: {
      type: 'boiler-controller',
      temperatureTopTopic: `${featuresPrefix}/sensor/temperature_boiler_high/status`,
      temperatureBottomTopic: `${featuresPrefix}/sensor/temperature_boiler_low/status`,
      solarTemperatureTopic: `${featuresPrefix}/sensor/temperature_solar_panel/status`,
      ambientTemperatureTopic: `${featuresPrefix}/sensor/temperature_room_service/status`,
      solarCirculationTopic: `${featuresPrefix}/relay/solar_heater_circulation/status`,
      boilerRelayTopic: `${featuresPrefix}/relay/service_boiler_contactor/set`,
      controlModeTopic: `${featuresPrefix}/control_mode/boiler_controller/set`,
      controlModeStatusTopic: `${featuresPrefix}/control_mode/boiler_controller/status`,
      automationStatusTopic: 'homy/automation/boiler_controller/status',
      manualOverrideExpiry: 24 * 60 * 60 * 1000, // 24 hours
      // Temperature thresholds based on analysis
      comfortMin: 47,
      emergencyMin: 30,
      maxSafe: 85,
      solarAdvantageMin: 5,
      solarDisadvantageMax: -100,
      hysteresis: 3,
      // EVN night tariff zone on the local wall clock. The zone hours change on
      // 1 April and 1 November, not on the clock-change days. The element does
      // not run from `holdBeforeMinutes` before the zone starts until
      // `marginMinutes` after it, unless the tank top is under `floor` °C; then
      // it heats to `floor` + `hysteresis`. The margin covers drift of the meter
      // clock and also staggers the night load: the car charger starts at the
      // zone start and the element 15 minutes later.
      // See docker/automations/docs/boiler-controller.md.
      nightTariff: {
        timeZone: 'Europe/Sofia',
        zones: [
          { months: [11, 12, 1, 2, 3], start: '22:00', end: '06:00' },
          { months: [4, 5, 6, 7, 8, 9, 10], start: '23:00', end: '07:00' }
        ],
        holdBeforeMinutes: 60,
        marginMinutes: 15,
        floor: 40
      },
      // 55 °C is the limit at the top while there is no mixing valve (#1473):
      // no automatic rule heats the top above `hotWaterLimit`, whatever its
      // own target says, except the cold-bottom emergency rule, which can go
      // up to `automaticTopStop`. A draw in the hold also starts the element (#1976).
      hotWaterLimit: 55,
      // The evening plan (#1985) heats only the hot water the coming evening
      // is missing. It replaces the fixed day top-up and night boost of #1911.
      // See docker/automations/docs/boiler-controller.md, "Evening plan".
      eveningPlan: {
        // The plan = the need of the evening + this many baths.
        marginBaths: 1,
        // The time the evening baths are expected to start (default, change
        // to fit your home). The day-price heating is done by then.
        eveningStart: '19:30',
        // The day-price heating starts this many minutes earlier than the
        // model says, for a model that is a little slow.
        startMarginMinutes: 15,
        // Night limit: in the night zone (from the end of the hold to the end
        // of the zone) the element heats the top up to this, at night price.
        nightLimit: 55,
        // Day limit: the day-price heating before the evening heats the top up
        // to this. Both limits are capped by hotWaterLimit.
        dayLimit: 55,
        // A stopped element starts for the plan only when this many baths or
        // more are missing (so it does not start for a few litres).
        startBaths: 0.25,
        // The evening use is measured from measureFrom to midnight with an
        // energy balance on the tank model; standbyW is the tank's heat loss.
        measureFrom: '18:00',
        standbyW: 40,
        // The element energy of the balance: the `tot` (kWh) counter of the
        // boiler meter. Without fresh readings the model's element power
        // is used.
        boilerMeterTopic: '/modbus/secondary/boiler/reading',
        // The need = the mean of the last `sameWeekdays` stored evenings of the
        // same weekday, however old they are; with fewer, the season table
        // below. historyDays limits only what is kept: evenings older than
        // historyDays + 14 days are dropped, but the newest sameWeekdays + 2
        // of each weekday always stay. An evening value over maxBaths is
        // taken as a broken measurement.
        sameWeekdays: 4,
        historyDays: 56,
        maxBaths: 15,
        // Baths per evening by season, Monday first, used until enough
        // evenings are stored (default, change to fit your home).
        bathsBySeason: [
          { months: [11, 12, 1, 2, 3], baths: [2.4, 2.5, 2.6, 2.5, 1.8, 1.5, 2.8] }, // winter
          { months: [4, 5, 9, 10], baths: [2.8, 2.8, 2.8, 2.8, 2.0, 2.1, 3.5] }, // spring, autumn
          { months: [6, 7, 8], baths: [2.1, 2.0, 2.2, 1.9, 1.3, 1.7, 2.2] } // summer
        ],
        // The Home Assistant number "Бани довечера": a value replaces the need
        // of this evening; it clears itself at midnight.
        overrideSetTopic: `${featuresPrefix}/number/boiler_evening_baths/set`,
        overrideStatusTopic: `${featuresPrefix}/number/boiler_evening_baths/status`,
        overrideMaxBaths: 10
      },
      // Start the element when the bottom reading falls 3 K within 10 min,
      // without waiting for it to go under emergencyMin. From 2026-10-20 to
      // 2026-11-05 every such fall with the element off was a real draw (the
      // bottom then fell to 39 °C or lower), and on the evenings the tank
      // emptied it came 2-51 min (mostly 15-20 min) before the old start.
      drawDropK: 3,
      drawWindowMinutes: 10,
      // Load gate (#1987): the element (on phase A) does not START while phase
      // A's recent mean current plus the element's current is at or over the
      // phase limit. A running element is never stopped by it, and without the
      // topic the gate is off.
      mainMeterTopic: '/modbus/main/main/reading', // field `ac` (A), phase A current
      phaseLimitA: 32, // the 3-pole 32 A breaker in front of the house
      elementCurrentA: 12.5, // the element's own current
      phaseMeanMs: 5 * 60 * 1000, // window of the mean
      maxLoadInputAgeMs: 10 * 60 * 1000, // newer reading than this or the input is ignored
      loadWaitLogMs: 120 * 60 * 1000, // one log line when a start has waited longer than this; no time limit (#2071)
      // Contactor feedback (#1912): the real state of the element. An ON the
      // controller did not send is kept until the top reaches the stop target
      // in force (50 °C, 55 °C in the plan windows), for at most
      // 2 h; only maxSafe, hotWaterLimit and old readings stop it earlier. After
      // an OFF it did not send, the controller waits 30 min before it starts
      // the element again.
      contactorStatusTopic: `${featuresPrefix}/relay/service_boiler_contactor/status`,
      externalOnMaxMs: 2 * 60 * 60 * 1000,
      externalOffHoldMs: 30 * 60 * 1000,
      // The `boost` mode (the Home Assistant button "Загрей целия бойлер") and
      // `manual_on` heat the whole tank (#1976, #2074). `boost` heats until
      // the bottom reaches `boostBottomTarget` (60 °C); it runs at most 2 h,
      // then goes back to automatic. `manual_on` (up to 24 h) heats while the
      // bottom is under `manualOnBottomTarget` (55 °C), and starts again when
      // the bottom is `hysteresis` under it. Both stop when the top reaches
      // `modeTopGuard` (70 °C): it protects the taps (no mixing valve, #1473)
      // if the bottom reading is wrong. The top may get hotter than the 55 °C
      // of the automatic rules, so only a person starts these modes. The
      // bottom sensor sits in the solar coil: while the solar pump runs it
      // reads the coil, so a boost may end early then. The tank's own
      // thermostat cuts the element at about 60-65 °C; then a boost runs on
      // until its 2 h end.
      boostBottomTarget: 60,
      manualOnBottomTarget: 55,
      modeTopGuard: 70,
      // No automatic rule heats a top at or over this, also after a boost.
      automaticTopStop: 60,
      boostDurationMs: 2 * 60 * 60 * 1000,
      // Baths ready (#1984): the status says how many baths the tank holds
      // now and the minutes to one more. Only computed and published; no
      // heating rule uses it. A bath is one shower: 65 L of 40 °C water at
      // the tap (single draws: middle half 45-95 L).
      bathLitres: 65,
      bathTempC: 40,
      // Cold water °C by month, January first: the lowest bottom reading in
      // that month over three years (2023-11 to 2026-11). The real cold water
      // may be a little colder.
      coldWaterByMonth: [11.6, 9.8, 13.3, 12.9, 17.2, 19.9, 23.0, 23.9, 19.1, 17.1, 14.6, 13.1],
      // The element's mean power while the controller asks for heat, by the
      // water temperature at the element (it cuts out and cycles by itself
      // as the water warms). The first row with the temperature under
      // `belowC` counts; the last row has no limit.
      elementPowerByTempKw: [
        { belowC: 30, kw: 2.6 },
        { belowC: 35, kw: 2.1 },
        { belowC: 40, kw: 1.55 },
        { belowC: 45, kw: 1.05 },
        { kw: 0.75 }
      ],
      // The tank model: 184 L in 16 layers of 11.5 L over 1157 mm of water.
      // Outlet in layer 14, element in layer 1 (layer 0 is the bottom),
      // sensors 371 mm and 915 mm above the inside bottom. The cold inlet
      // water mixes into the lowest layers (share of layer j:
      // exp(-j / inletMixLayers)). maxTopC ends the heating simulation.
      tankModel: {
        litres: 184,
        layers: 16,
        heightMm: 1157,
        outletLayer: 14,
        elementLayer: 1,
        bottomSensorMm: 371,
        topSensorMm: 915,
        inletMixLayers: 1.07,
        maxTopC: 75
      },
      // Hot water used today (#2034): an estimate of the litres of 40 °C
      // water drawn since local midnight, from an energy balance on the tank
      // model. Only computed and published; no heating rule uses it. The
      // element energy is the `tot` (kWh) counter of the boiler meter; while
      // it is old or missing, the model's element power while the element is
      // on. The steps while the solar pump runs and solarSettleMinutes after
      // it are not counted (the bottom sensor then reads the solar coil).
      hotWaterUse: {
        boilerMeterTopic: '/modbus/secondary/boiler/reading',
        standbyW: 40, // the tank's standing loss (30-50 W measured)
        minStepKwh: 0.04, // a minute counts as a draw when the stored heat fell this much more than the loss (about 1 L)
        maxCreditKwh: 0.2, // heat that shows up with no source pays back later draws, at most this much
        maxLagKwh: 1, // element heat the sensors can be late to show; it takes their later rise first, more is a draw
        lagMinutes: 20, // the lag is forgotten this long after the element stops
        heatingWindowMinutes: 5, // while heating, a draw needs the stored heat to fall over this window
        joinMinutes: 3, // draw minutes this close are one draw
        listMinLitres: 10, // drawsToday lists the draws of this many litres or more
        maxDraws: 20,
        solarSettleMinutes: 10
      },
      timeZone: 'Europe/Sofia', // the month of coldWaterByMonth
      boostButtonName: 'Загрей целия бойлер', // the button below, in the sentence
      verbose: true
    }
  },
  gates: {
    mqtt: {
      url: process.env.BROKER,
      clientId: process.env.MQTT_CLIENT_ID || 'homy-boiler-controller',
    },
    state: {
      enabled: true,
      dir: process.env.STATE_DIR || '/app/state',
    }
  }
}