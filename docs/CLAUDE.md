# Documentation Index

This directory contains technical documentation for the home automation system.

## System Specifications

### Infrastructure Systems
- **[Water System](water_system_spec.md)** - Complete specification of multi-circuit water system including ground source, hot water heating, solar thermal, and heat pump integration
  - **[Water System Diagram](water_system_diagram.mermaid)** - Visual flow diagram of water circuits and components
  - **IMPORTANT**: Always keep the specification and diagram synchronized when making changes

### Vehicle Telemetry
- **[MQTT logins](mqtt-car-user.md)** - The broker listeners: anonymous 1883, login-only 1884 (car app) and 1885 (server clients); the clients and their ACLs, the password files the deploy provides and how to add users
- **[Kitchen oven](oven.md)** - The Home Connect oven: MQTT topics of the hcpy bridge, the `oven` InfluxDB measurement, and the parents-only oven card (it only hides the card)
- **[Ioniq EV Monitoring & Alerting](ioniq-monitoring-alerting-spec.md)** - Monitoring and alerting specification for the Hyundai Ioniq Electric (battery / 12 V / tires / DTC alerts, Grafana rules, and automations bots over the OBD-logger telemetry)

### Component Documentation

#### HVAC and Climate Control
- **[Heat Pump](heat-pump/)** - Technical manuals and specifications for water-to-water heat pump system
- **[Air Conditioning](air-conditioning/)** - BAC-1000 Modbus controller documentation

#### Infrastructure
- **[Wiring](wiring/)** - Electrical load diagrams and wiring specifications

#### Serial Hardware
- **[Serial Hardware Overview](serial-hardware/README.md)** - Overview of all serial communication hardware
- **[Exar XR17V35X](serial-hardware/exar-xr17v35x.md)** - 8-port PCIe serial card RS-232/RS-422/RS-485 configuration and GPIO mode control
- **[Routy USB Serial](serial-hardware/routy-usb-serial.md)** - CH341 USB-to-serial adapters via motherboard USB header and PCI bracket

## Data Infrastructure

### InfluxDB Schema
- **[Complete InfluxDB Schema](influxdb-schema.md)** - Comprehensive documentation of time-series database measurements, fields, and data sources

### Raw Readings and MongoDB Retirement
- **[Raw readings](../docker/modbus-serial/CLAUDE.md#ndjson-integration-raw-readings)** - MongoDB is being retired (#1622): raw readings go only to daily NDJSON files, which a host-side job turns into Parquet. MongoDB holds the readings from before the cut-over; nothing writes to it, and nothing may delete from it before its history is exported
- **[mqtt-ndjson](../docker/mqtt-ndjson/CLAUDE.md)** - writes MQTT topics (today `ioniq/#`) to daily NDJSON files; the file layout and write rules shared with `modbus-serial`'s `ndjson` integration

### Outdoor Weather
- **[weather](../docker/weather/CLAUDE.md)** - outdoor weather from Open-Meteo (current, forecast, history), and the rules for automations that read it

### Modbus Buses on ya-modbus
- **[ya-modbus](ya-modbus.md)** - buses read by the ya-modbus bridge (today `tetriary`, `main` and `secondary`), the adapter that keeps the old reader's outputs, and how to move a bus there and back

## Device Integration

### Wireless Device Integration
- **[Zigbee2MQTT Service](../docker/zigbee2mqtt/CLAUDE.md)** - Zigbee wireless device integration, multi-instance setup, network coordinator configuration, and Home Assistant discovery

### Home Assistant Provisioning
- **[ha-provision](../scripts/ha-provision/README.md)** - Applies the dashboard rows and assistant exposure that Home Assistant keeps only in `.storage`, from `config/home-assistant/provision.json`

### Batteries
- **[Batteries](batteries.md)** - The Grafana table of every battery (level, 14-day trend, days to 25 %), and what the "Battery under 25 %" alert means

### Home Assistant Energy Dashboard
- **[Energy dashboard](energy-dashboard.md)** - Grid import split into the day/night tariff, the device counters, where the prices live and how to change them each July
- **[energy-report](../docker/energy-report/CLAUDE.md)** - The monthly energy report from the meter counters: the Grafana dashboard "Energy by month", the `energy_monthly` measurement and the Telegram message on the 1st; the Ioniq charges: `ioniq_charges`, the MQTT summary `homy/ioniq/charges` and the Grafana dashboard "Ioniq EV – Зареждания"

## Quick Reference

### Monitoring Topics
- Water pump energy: `/modbus/secondary/water_pump/reading`
- Boiler temperatures: `homy/features/sensor/temperature_boiler_*/status`
- Solar panel temperature: `homy/features/sensor/temperature_solar_panel/status`
- Heat pump energy: `/modbus/tetriary/heat_pump/reading`

### Control Topics
- Boiler heater: `homy/features/relay/service_boiler_contactor/set`
- Solar circulation: `homy/features/relay/solar_heater_circulation/status`

### Dashboard Access
- Heat pump monitoring: `grafana/heatpump.json`
- System overview available in Home Assistant