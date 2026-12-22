'use strict';

const { Device } = require('homey');
const GoveeSharedDevice = require('./govee-shared-device');
const { LIGHT_CAPABILITIES, planLightCommands } = require('../lib/light-command-planner');

//How long Homey collects capability changes before the light listener runs once for all of them
const LIGHT_DEBOUNCE_MS = 300;

const MIN_POLL_INTERVAL = 60000;
// Govee allows 10,000 cloud API calls per account per day. State polling may
// use this many of them; the rest stays free for control commands and pairing.
const DAILY_POLL_BUDGET = 8000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Milliseconds until the next midnight in the given time zone (plus a second of margin).
 */
function msUntilMidnight(timeZone) {
  let elapsed;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(new Date());
    const get = (type) => Number(parts.find(p => p.type === type).value);
    elapsed = ((get('hour') % 24) * 3600 + get('minute') * 60 + get('second')) * 1000;
  } catch (err) {
    //Unknown time zone or no ICU time zone data: fall back to the process clock
    const now = new Date();
    elapsed = (now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()) * 1000;
  }
  return DAY_MS - elapsed + 1000;
}

/**
 * A sensor reading as a number, or undefined when Govee sent none (e.g. "" while the device is offline).
 */
function toNumber(value) {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

//Lights report their colour temperature as "colorTemperatureK"; Govee's GeneralGroup reports it as "colorTemperature"
const COLOR_TEMPERATURE_INSTANCES = ['colorTemperatureK', 'colorTemperature'];
function findColorTemperature(capabilitieslist) {
  return (capabilitieslist || []).find(function(e) { return COLOR_TEMPERATURE_INSTANCES.includes(e.instance) });
}

//Groups accept commands, but /device/state reports nothing for them
const { GROUP_SKUS } = require('../lib/govee-groups');

class GoveeDevice extends Device {
  /**
   * onInit is called when the device is initialized.
   */
  async setupDevice() {
    try {
      this.sharedDevice = new GoveeSharedDevice.SharedDevice();
      this.data = await this.getDeviceData();
      //Check if the device is fully setup
      await this.addRemoveStandardCapabilities();
      //Lets create any missing capability based on the capabilitiesList
      await this.sharedDevice.createDynamicCapabilities(this.data.model,this.data.mac,this.data.capabilitieslist,this);
      await this.cleanOldCapabilities();
      //Now lets hook those capabilities to events
      await this.setupCapabilities();
      this.log('govee.device.'+this.data.model+': '+this.data.name+' of type '+this.goveedevicetype+' has been setup');
      //Give the device its correct state
      this.refreshState();
      //Lets connect the update sequence to keep track of the state
      this.start_update_loop();
    } catch (err) {
      this.error('Failed to setup device:', err.message);
      // Still try to start the update loop so the device can recover
      this.start_update_loop();
    }
  }

  async onUninit() {
    //Clear any listeners
    this.homey.clearTimeout(this._timer);
    this.homey.clearTimeout(this._rateLimitResetTimer);
    // Unregister MQTT event listener
    if (this.sharedDevice) {
      this.sharedDevice.unregisterMqttEventListener(this);
    }
  }

  async getDeviceData()
  {
    //Lets get the device data object
    let deviceData = this.getData();
    //Lets check what version of the device we are working with
    let deviceVersion = await this.getStoreValue('deviceVersion');
    if(deviceVersion==='v2'){
      deviceData.capabilitieslist=await this.getStoreValue('capabilityList');
      //Update our settings based on current values in the device
      await this.setSettings({
        // only provide keys for the settings you want to change
        devicemodel: deviceData.model,
        devicecapabilities: JSON.stringify(deviceData.capabilitieslist)
      });
      this.setSettings
      return deviceData;
    }
    //Then its the old device, we need to map the capabilities
    //Lets retrieve the v2 capabilities of this device from the API
    var devicelist = await this.driver.api.deviceList();
    var thisdevice = devicelist.data.find(function(e) { return e.device === deviceData.mac })
    if(thisdevice!=null){
      this.log('Device '+deviceData.mac+' needs to be upgraded, retrieved its capabilities');
      console.log(JSON.stringify(thisdevice.capabilities));
      //Now make sure we store these, so we can consider the device upgraded
      this.setStoreValue('capabilityList',thisdevice.capabilities).catch(err => this.error('Failed to store capabilityList:', err.message));
      this.setStoreValue('deviceVersion','v2').catch(err => this.error('Failed to store deviceVersion:', err.message));
      deviceData.capabilitieslist=thisdevice.capabilities;
      //Update our settings based on current values in the device
      await this.setSettings({
        // only provide keys for the settings you want to change
        devicemodel: deviceData.model,
        devicecapabilities: JSON.stringify(deviceData.capabilitieslist)
      });
      this.setSettings
      return deviceData;
    }
    // Device not found in API list — return with empty capabilities so the update loop doesn't crash
    this.error('Device ' + deviceData.mac + ' not found in cloud API device list');
    deviceData.capabilitieslist = [];
    return deviceData;
  }

  /**
   * The configured poll interval, stretched when needed so that polling all
   * cloud devices together stays within the daily Govee API budget.
   */
  pollInterval() {
    let interval = Number(this.homey.settings.get('poll_interval')) || 0;
    if (interval < MIN_POLL_INTERVAL)
      interval = MIN_POLL_INTERVAL;
    let cloudDevices = 0;
    for (const driver of Object.values(this.homey.drivers.getDrivers()))
      cloudDevices += driver.getDevices().filter(d => d instanceof GoveeDevice && !(d.data && GROUP_SKUS.includes(d.data.model))).length;
    const budgetInterval = Math.ceil(cloudDevices * DAY_MS / DAILY_POLL_BUDGET);
    if (budgetInterval > interval) {
      if (this._pollInterval !== budgetInterval)
        this.log('Poll interval raised to '+Math.round(budgetInterval/1000)+'s to keep '+cloudDevices+' cloud devices within the daily Govee API limit');
      interval = budgetInterval;
    }
    return interval;
  }

  start_update_loop() {
    //A self-rescheduling timeout instead of an interval, so the interval follows the current device count and settings
    this.homey.clearTimeout(this._timer);
    this._pollInterval = this.pollInterval();
    this._timer = this.homey.setTimeout(() => {
      this.refreshState();
      this.start_update_loop();
    }, this._pollInterval);
  }

  setRateLimitWarning() {
    this.setWarning('Govee daily API limit reached until midnight (polling every '+Math.round(this._pollInterval/1000)+'s)')
      .catch(err => this.error('setWarning failed:', err.message));
    if (!this._rateLimitResetTimer) {
      this._rateLimitResetTimer = this.homey.setTimeout(() => this.clearRateLimitWarning(), msUntilMidnight(this.homey.clock.getTimezone()));
    }
  }

  clearRateLimitWarning() {
    if (!this._rateLimitResetTimer)
      return;
    this.homey.clearTimeout(this._rateLimitResetTimer);
    this._rateLimitResetTimer = null;
    this.unsetWarning().catch(err => this.error('unsetWarning failed:', err.message));
  }

  async refreshState()
  {
    if (!this.data) {
      //Setup failed before the device data was loaded (e.g. a network error); retry it instead of staying dead until an app restart
      this.error('Cannot refresh state: device data not initialized, retrying device setup');
      this.setupDevice();
      return;
    }
    if (GROUP_SKUS.includes(this.data.model)) {
      //Polling would only cost API calls: the values Homey shows are the last ones it sent to the group
      if (!this._groupStateLogged) {
        this._groupStateLogged = true;
        this.log('Govee reports no state for a group, so it is not polled');
      }
      return;
    }
    this.log('govee.'+this.goveedevicetype+'.'+this.data.model+': '+this.data.name+' device state to be retrieved');
    this.driver.deviceState(this.data.model, this.data.mac, this.data.type).then(currentState => {
      console.log(JSON.stringify(currentState.capabilitieslist));
      this.clearRateLimitWarning();

      //Lets refresh our dynamic capabilities
      this.sharedDevice.refreshDynamicCapabilities(currentState, this);

      //Now update the capabilities with the actual state
      if(this.hasCapability('alarm_online.'+this.goveedevicetype))
        {
          this.log('Processing the online state');
          var online = currentState.capabilitieslist.find(function(e) {return e.instance == "online" })
          this.setCapabilityValue('alarm_online.'+this.goveedevicetype,!online.state.value).catch( reason => this.log('Error while updating capability: '+reason) );
        }
        if(this.hasCapability('alarm_connectivity'))
          {
            this.log('Processing the online state');
            var online = currentState.capabilitieslist.find(function(e) {return e.instance == "online" })
            this.setCapabilityValue('alarm_connectivity',!online.state.value).catch( reason => this.log('Error while updating capability: '+reason) );
          }
      if (this.hasCapability('onoff'))
      {
        this.log('Processing the on off toggle state');
        var powerstate = currentState.capabilitieslist.find(function(e) { return e.instance == "powerSwitch" })
        if(powerstate.state.value) //should be a boolean value
          this.setCapabilityValue('onoff', true).catch( reason => this.log('Error while updating capability: '+reason) );
        else
          this.setCapabilityValue('onoff', false).catch( reason => this.log('Error while updating capability: '+reason) );
      }
      if (this.hasCapability('oscillating'))
      {
        this.log('Processing the Oscillating state');
        var options = currentState.capabilitieslist.find(function(e) { return e.instance == "oscillationToggle" })
        this.setCapabilityValue('oscillating', (options.state.value==1)).catch( reason => this.log('Error while updating capability: '+reason) );
      }
      if (this.hasCapability('dim'))
      {
        this.log('Processing the dim level state');
        var brightness = currentState.capabilitieslist.find(function(e) { return e.instance == "brightness" })
        if (brightness.state.value > 100)
          this.setCapabilityValue('dim', (brightness.state.value/255)).catch( reason => this.log('Error while updating capability: '+reason) );
        //Seems to be a mismatch in documentation. It should be a range between 0 and 100
        else
          this.setCapabilityValue('dim', (brightness.state.value/100)).catch( reason => this.log('Error while updating capability: '+reason) );
      }
      if (this.hasCapability('light_temperature'))
      {
        this.log('Processing the colorTemp state');
        var colorTempState = findColorTemperature(currentState.capabilitieslist)

        if(colorTempState.state.value!=0)
        {
          var colorTempOptions = findColorTemperature(this.data.capabilitieslist);
          let rangeMin = colorTempOptions.parameters.range.min;
          let rangeMax = colorTempOptions.parameters.range.max;
          let rangeTotal = rangeMax-rangeMin;
          this.log('colorTem: '+colorTempState.state.value+' - range[max:'+rangeMax+', min: '+rangeMin+', range: '+rangeTotal+']');
          var rangePerc = 1 - ((colorTempState.state.value-rangeMin)/rangeTotal);
          this.log('colorTem: '+colorTempState.state.value+' - range[max:'+rangeMax+', min: '+rangeMin+', range: '+rangeTotal+'] so perc is: '+rangePerc);
          if (rangePerc>1) rangePerc = 1; //Seems that sometimes this math ends up in a higher than 1 result, strange but without more data hard to locate.
          if(this.hasCapability('light_mode'))
            this.setCapabilityValue('light_mode', 'temperature').catch( reason => this.log('Error while updating capability: '+reason) ); 
            //Tell homey we are in colorTemp mode
          this.setCapabilityValue('light_temperature', rangePerc).catch( reason => this.log('Error while updating capability: '+reason) );
        } else {
          this.log('no color temp known');
          if(this.hasCapability('light_mode'))
            this.setCapabilityValue('light_mode', 'color').catch( reason => this.log('Error while updating capability: '+reason) ); 
            //Tell homey we are not in colorTemp mode
          this.setCapabilityValue('light_temperature', null).catch( reason => this.log('Error while updating capability: '+reason) );
        }
      }
      if(this.hasCapability('light_hue'))
      {
        this.log('Processing the colorRGB state');
        var colorRGB = currentState.capabilitieslist.find(function(e) { return e.instance == "colorRgb" })
        var colorTempOptions = findColorTemperature(currentState.capabilitieslist)
        if(colorTempOptions.state.value==0)
        {
          var colorHSV=this.driver.colorCommandGetParser(colorRGB.state.value);
          this.log(JSON.stringify(colorHSV))
          if(this.hasCapability('light_mode'))
            this.setCapabilityValue('light_mode', 'color').catch( reason => this.log('Error while updating capability: '+reason) );
            //Tell homey we are in color mode
          this.setCapabilityValue('light_saturation', colorHSV.s).catch( reason => this.log('Error while updating capability: '+reason) );
          this.setCapabilityValue('light_hue', (colorHSV.h/360)).catch( reason => this.log('Error while updating capability: '+reason) );
        }
        else {
          this.log('no color rgb known');
          if(this.hasCapability('light_mode'))
            this.setCapabilityValue('light_mode', 'temperature').catch( reason => this.log('Error while updating capability: '+reason) );
            //Tell homey we are not in color mode
          this.setCapabilityValue('light_hue', null).catch( reason => this.log('Error while updating capability: '+reason) );
          this.setCapabilityValue('light_saturation', null).catch( reason => this.log('Error while updating capability: '+reason) );
        }
      }

      //The following are more appliance like capabilities
      if(this.hasCapability('mode'))
      {
        this.log('Processing the light mode state');
        var mode = currentState.capabilitieslist.find(function(e) {return e.instance == "lightScene" })
        if(mode!=null && mode!=undefined)
        {
          //How to read modes?
          //this.setCapabilityValue('mode', this.data.properties.mode);
        }
        else {
          //How to read modes?
          this.setCapabilityValue('mode', null).catch( reason => this.log('Error while updating capability: '+reason) );
        }
      }
      if(this.hasCapability('target_temperature'))
      {
        this.log('Processing the target temperature state');
        var temp = currentState.capabilitieslist.find(function(e) {return e.instance == "targetTemperature" })
          || currentState.capabilitieslist.find(function(e) {return e.instance == "sliderTemperature" });
        if(temp && temp.state && temp.state.value) {
          var celc;
          if(temp.state.value.unit=='Fahrenheit')
            celc = (temp.state.value.temperature - 32) / 1.8;
          else
            celc = temp.state.value.temperature
          this.setCapabilityValue('target_temperature',celc).catch( reason => this.log('Error while updating capability: '+reason) );
        }
      }
      if(this.hasCapability('measure_temperature'))
      {
        this.log('Processing the temp sensor state');
        var temp = currentState.capabilitieslist.find(function(e) {return e.instance == "sensorTemperature" })
        //An offline sensor reports "" here; converting that would show a made-up -17.8 °C, so keep the last known value
        var fahrenheit = toNumber(temp && temp.state ? temp.state.value : undefined);
        if (fahrenheit !== undefined)
          this.setCapabilityValue('measure_temperature',(fahrenheit - 32) / 1.8).catch( reason => this.log('Error while updating capability: '+reason) );
        else
          this.log('No temperature reading in the state (device offline?): '+JSON.stringify(temp && temp.state));
      }
      if(this.hasCapability('measure_humidity'))
        {
          this.log('Processing the humidity sensor state');
          var hum = currentState.capabilitieslist.find(function(e) {return e.instance == "sensorHumidity" })
          var humValue = hum && hum.state ? hum.state.value : undefined;
          if (humValue !== null && typeof humValue === 'object')
            humValue = humValue.currentHumidity;
          humValue = toNumber(humValue);
          if (humValue !== undefined)
            this.setCapabilityValue('measure_humidity',humValue).catch( reason => this.log('Error while updating capability: '+reason) );
          else
            this.log('No humidity reading in the state (device offline?): '+JSON.stringify(hum && hum.state));
        }
      if(this.hasCapability('measure_aqi'))
      {
        //airQuality is a coarse air quality index (observed values 1-2), not PM2.5 in µg/m³; Govee's cloud has no real PM2.5 reading
        var aq = currentState.capabilitieslist.find(function(e) {return e.instance == "airQuality" })
        this.log('Processing the air quality state: '+JSON.stringify(aq && aq.state));
        var aqi = aq && aq.state ? aq.state.value : undefined;
        if (typeof aqi === 'number')
          this.setCapabilityValue('measure_aqi',aqi).catch( reason => this.log('Error while updating capability: '+reason) );
        else
          this.log('airQuality value was not a number in the state: '+JSON.stringify(aq && aq.state));
      }
      if(this.hasCapability('measure_hepa_filter'))
      {
        var filter = currentState.capabilitieslist.find(function(e) {return e.instance == "filterLifeTime" || e.instance == "filterLifetime" })
        var filterLife = toNumber(filter && filter.state ? filter.state.value : undefined);
        if (filterLife !== undefined)
          this.setCapabilityValue('measure_hepa_filter',filterLife).catch( reason => this.log('Error while updating capability: '+reason) );
        else
          this.log('No filter life reading in the state: '+JSON.stringify(filter && filter.state));
      }
      if(this.hasCapability('measure_co2'))
      {
        var co2 = currentState.capabilitieslist.find(function(e) {return e.instance == "carbonDioxideConcentration" })
        var ppm = toNumber(co2 && co2.state ? co2.state.value : undefined);
        if (ppm !== undefined)
          this.setCapabilityValue('measure_co2',ppm).catch( reason => this.log('Error while updating capability: '+reason) );
        else
          this.log('No CO2 reading in the state (device offline?): '+JSON.stringify(co2 && co2.state));
      }

    }).catch((err) => {
      //Also catches errors thrown while processing the state above; the stack tells those apart from API failures
      const detail = err && (err.status !== undefined || err.network) ? err.message : (err && err.stack ? err.stack : err);
      this.log('Error calling the state endpoint: '+detail);
      if (err && err.rateLimited)
        this.setRateLimitWarning();
    });
  }

  async addRemoveStandardCapabilities()
  {
    //Now create/update the capabilities based on the device
    //Govee reports no online state for a group, so it gets no connectivity alarms
    if (this.goveedevicetype != 'group') {
      try {
        if(!this.hasCapability('alarm_online.'+this.goveedevicetype))
          await this.addCapability('alarm_online.'+this.goveedevicetype);
      } catch (err) {
        this.error('Failed to add alarm_online capability:', err.message);
      }
      try {
        if(!this.hasCapability('alarm_connectivity'))
          await this.addCapability('alarm_connectivity');
      } catch (err) {
        this.error('Failed to add alarm_connectivity capability:', err.message);
      }
    }
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "powerSwitch" })) {
      if(!this.hasCapability('onoff'))
        await this.addCapability('onoff');
    } else if(this.hasCapability('onoff'))
      await this.removeCapability('onoff');  
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "brightness" })) {
      if(!this.hasCapability('dim'))
        await this.addCapability('dim'); 
    } else if(this.hasCapability('dim'))
      await this.removeCapability('dim');    
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "colorRgb" })) {
      if(!this.hasCapability('light_saturation'))
        await this.addCapability('light_saturation');    
      if(!this.hasCapability('light_hue'))
        await this.addCapability('light_hue');    
    } else {
      if(this.hasCapability('light_saturation'))
        await this.removeCapability('light_saturation');
      if(this.hasCapability('light_hue'))
        await this.removeCapability('light_hue');
    } 
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "bodyAppearedEvent" })) {
      if(!this.hasCapability('alarm_presence'))
        await this.addCapability('alarm_presence');        
    } else {
      if(this.hasCapability('alarm_presence'))
        await this.removeCapability('alarm_presence');
    }

    if(findColorTemperature(this.data.capabilitieslist)) {
      if(!this.hasCapability('light_temperature'))
        await this.addCapability('light_temperature');
    } else if(this.hasCapability('light_temperature'))
      await this.removeCapability('light_temperature');  
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "colorRgb" }) && findColorTemperature(this.data.capabilitieslist)) {
      if(!this.hasCapability('light_mode'))
        await this.addCapability('light_mode');
    } else if(this.hasCapability('light_mode'))
      await this.removeCapability('light_mode');
    
    //These are more likely to be appliance capabilities
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "sensorTemperature" })) {
      if(!this.hasCapability('measure_temperature'))
        await this.addCapability('measure_temperature'); 
    } else if(this.hasCapability('measure_temperature'))
      await this.removeCapability('measure_temperature');
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "sensorHumidity" })) {
      if(!this.hasCapability('measure_humidity'))
        await this.addCapability('measure_humidity'); 
    } else if(this.hasCapability('measure_humidity'))
      await this.removeCapability('measure_humidity');
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "airQuality" })) {
      if(!this.hasCapability('measure_aqi'))
        await this.addCapability('measure_aqi');
    } else if(this.hasCapability('measure_aqi'))
      await this.removeCapability('measure_aqi');
    //Remaining filter life in % (air purifiers); Govee spells the instance both ways
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "filterLifeTime" || e.instance == "filterLifetime" })) {
      if(!this.hasCapability('measure_hepa_filter'))
        await this.addCapability('measure_hepa_filter');
    } else if(this.hasCapability('measure_hepa_filter'))
      await this.removeCapability('measure_hepa_filter');
    //CO2 in ppm (e.g. H5140)
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "carbonDioxideConcentration" })) {
      if(!this.hasCapability('measure_co2'))
        await this.addCapability('measure_co2');
    } else if(this.hasCapability('measure_co2'))
      await this.removeCapability('measure_co2');
    //humidity target
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "humidity" })) {
      this.log('Located the Target humidity capabilities')
      if(!this.hasCapability('target_humidity')) 
        await this.addCapability('target_humidity');
    } else if(this.hasCapability('target_humidity'))
      await this.removeCapability('target_humidity');
    //oscillationToggle
    if(this.data.capabilitieslist.find(function(e) { return e.instance == "oscillationToggle" })) {
      this.log('Located the oscillation capabilities')
      if(!this.hasCapability('oscillating')) 
        await this.addCapability('oscillating');
    } else if(this.hasCapability('oscillating'))
      await this.removeCapability('oscillating');
    //Thermostat support (targetTemperature or sliderTemperature)
    let tempInstance = this.data.capabilitieslist.find(function(e) {return e.instance == "targetTemperature"})
      || this.data.capabilitieslist.find(function(e) {return e.instance == "sliderTemperature"});
    if(tempInstance)
    {
      this.log('Located the '+tempInstance.instance+' capabilities')
      this.temperatureInstance = tempInstance.instance;
      if(!this.hasCapability('target_temperature')) {
        await this.addCapability('target_temperature');
      }
      let tempRange = tempInstance.parameters.fields.find(function(e) {return e.fieldName == "temperature" }).range;
      const thermostatOptions = {
        "min": tempRange.min,
        "max": tempRange.max,
        "step": tempRange.step
      }
      await this.setCapabilityOptions('target_temperature', thermostatOptions);
    } else if(this.hasCapability('target_temperature'))
      await this.removeCapability('target_temperature');
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   * That is a good moment to map the static device capabilities of Govee with the Homey capabilities
   */
  async onAdded() {
    this.log('govee.device.'+this.data.model+': '+this.data.name+' has been added');
    this.log('Lets connect capabilities:'+JSON.stringify(this.data.capabilitieslist));
    //Lets make the capabilities list more flexible, lets store it in the storevalues
    this.setStoreValue('capabilityList',this.data.capabilitieslist).catch(err => this.error('Failed to store capabilityList:', err.message));
    this.setStoreValue('deviceVersion','v2').catch(err => this.error('Failed to store deviceVersion:', err.message));
    //Lets create all its capabilities
    await this.addRemoveStandardCapabilities();
    //Now we need to link our capbilities with the ones we left or added
    await this.setupCapabilities();
  }

  async cleanOldCapabilities()
  {
    //v2.19.0 mapped airQuality to measure_pm25, but it is an index, not PM2.5; now measure_aqi
    if(this.hasCapability('measure_pm25'))
      await this.removeCapability('measure_pm25');
    if(this.hasCapability('segmentControlColor'))
      await this.removeCapability('segmentControlColor');
    if(this.hasCapability('segmentControlBrightness'))
      await this.removeCapability('segmentControlBrightness');
    if(this.hasCapability('dreamViewToggle'))
      await this.removeCapability('dreamViewToggle');
    if(this.hasCapability('lightScenes'))
      await this.removeCapability('lightScenes');
    if(this.hasCapability('lightDiyScenes'))
      await this.removeCapability('lightDiyScenes');
    if(this.hasCapability('snapshots'))
      await this.removeCapability('snapshots');
    if(this.hasCapability('musicMode'))
      await this.removeCapability('musicMode');
    if(this.hasCapability('setHumidity.'+this.goveedevicetype))
      await this.removeCapability('setHumidity.'+this.goveedevicetype);
  }

  /**
   * Ensure we setup the listeners of the registered capabities.
   * Since we add capbilities based on the govee API this should create a full dynamic device
   */
  async setupCapabilities()
  {
    this.log('Now link capabilities with listeners');
    //Lights get one combined listener for power, brightness and colour (see lib/light-command-planner.js).
    //On other device types onoff is the appliance and colour its nightlight, so those keep separate listeners.
    const isLight = this.goveedevicetype == 'light' || this.goveedevicetype == 'group';
    if (isLight)
      this.registerLightListener();
    if (!isLight && this.hasCapability('onoff'))
      this.registerCapabilityListener('onoff', this.onCapabilityOnoff.bind(this));
    if (this.hasCapability('dreamViewToggle.'+this.goveedevicetype))
      this.registerCapabilityListener('dreamViewToggle.'+this.goveedevicetype, this.onCapabilityDreamview.bind(this));
    if (this.hasCapability('nightlightToggle.'+this.goveedevicetype))
      this.registerCapabilityListener('nightlightToggle.'+this.goveedevicetype, this.onCapabilityNightlight.bind(this));
    if (this.hasCapability('gradientToggle.'+this.goveedevicetype))
      this.registerCapabilityListener('gradientToggle.'+this.goveedevicetype, this.onCapabilityGradient.bind(this));
    if (!isLight) {
      if (this.hasCapability('dim'))
        this.registerCapabilityListener('dim', this.onCapabilityDim.bind(this));
      if (this.hasCapability('light_temperature'))
        this.registerCapabilityListener('light_temperature', this.onCapabilityLightTemperature.bind(this));
      if(this.hasCapability('light_hue') && this.hasCapability('light_saturation'))
      {
        this.registerMultipleCapabilityListener(['light_saturation', 'light_hue'], this.onCapabilityHueSaturation.bind(this))
      } else {
        if (this.hasCapability('light_saturation'))
          this.registerCapabilityListener('light_saturation', this.onCapabilitySaturation.bind(this));
        if (this.hasCapability('light_hue'))
          this.registerCapabilityListener('light_hue', this.onCapabilityHue.bind(this));
      }
      if (this.hasCapability('light_mode'))
        this.registerCapabilityListener('light_mode', this.onCapabilityLightMode.bind(this));
    }
    if (this.hasCapability('target_humidity'))
      this.registerCapabilityListener('target_humidity', this.onCapabilityTargetHumidity.bind(this));
    if (this.hasCapability('lightScenes.'+this.goveedevicetype))
      this.registerCapabilityListener('lightScenes.'+this.goveedevicetype, this.onCapabilityLightScenes.bind(this));
    if (this.hasCapability('lightDiyScenes.'+this.goveedevicetype))
      this.registerCapabilityListener('lightDiyScenes.'+this.goveedevicetype, this.onCapabilityDIYLightScenes.bind(this));
    if (this.hasCapability('nightlightScenes.'+this.goveedevicetype))
      this.registerCapabilityListener('nightlightScenes.'+this.goveedevicetype, this.onCapabilityNightlightScenes.bind(this));
    if (this.hasCapability('oscillating'))
      this.registerCapabilityListener('oscillating', this.onCapabilityOscillating.bind(this));
    if (this.hasCapability('lackWater.'+this.goveedevicetype))
      this.registerCapabilityListener('lackWater.'+this.goveedevicetype, this.onLackWaterOnoff.bind(this));
    if (this.hasCapability('target_temperature'))
      this.registerCapabilityListener('target_temperature', this.onCapabilityTargetTemperature.bind(this));

  }

  /**
   * onSettings is called when the user updates the device's settings.
   * @param {object} event the onSettings event data
   * @param {object} event.oldSettings The old settings object
   * @param {object} event.newSettings The new settings object
   * @param {string[]} event.changedKeys An array of keys changed since the previous version
   * @returns {Promise<string|void>} return a custom message that will be displayed
   */
  async onSettings({ oldSettings, newSettings, changedKeys }) {
    this.log('govee.device.'+this.data.model+': '+this.data.name+' settings where changed');
  }

  /**
   * onRenamed is called when the user updates the device's name.
   * This method can be used this to synchronise the name to the device.
   * @param {string} name The new name
   */
  async onRenamed(name) {
    this.log('govee.device.'+this.data.model+': '+this.data.name+' was renamed to '+name);
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  async onDeleted() {
    this.log('govee.device.'+this.data.model+': '+this.data.name+' has been deleted');
    this.homey.clearTimeout(this._timer);
    this.homey.clearTimeout(this._rateLimitResetTimer);
    // Unregister MQTT event listener
    if (this.sharedDevice) {
      this.sharedDevice.unregisterMqttEventListener(this);
    }
  }

  async onLackWaterOnoff( value, opts ) {
    this.setIfHasCapability('alarm_tank_empty', value);
  }

    /**
   * Sets the target temperature of thermostat devices
   * @param {string} value the target temp value of the temperature within its defined range
   * @param {*} opts 
   */
  async onCapabilityTargetTemperature( value, opts ) {
    const instance = this.temperatureInstance || 'targetTemperature';
    await this.driver.setTargetTemperature(value, instance, this.data.model, this.data.mac, this.goveedevicetype);
    this.setIfHasCapability('target_temperature', value);
  }

  /**
   * One debounced listener for all light capabilities, so a mood or Flow that
   * sets several of them results in one ordered set of commands.
   */
  registerLightListener() {
    const capabilities = LIGHT_CAPABILITIES.filter(capability => this.hasCapability(capability));
    if (capabilities.length > 0)
      this.registerMultipleCapabilityListener(capabilities, this.onLightCapabilities.bind(this), LIGHT_DEBOUNCE_MS);
  }

  async onLightCapabilities( changes ) {
    const state = {};
    for (const capability of LIGHT_CAPABILITIES)
      state[capability] = this.hasCapability(capability) ? this.getCapabilityValue(capability) : undefined;
    const plan = planLightCommands(changes, state, this._pendingLightColor || null);
    this.log('Light change '+JSON.stringify(changes)+' -> commands '+JSON.stringify(plan.commands)+(plan.pendingColor ? ', colour kept until the light turns on' : ''));
    for (const command of plan.commands)
      await this.sendLightCommand(command);
    this._pendingLightColor = plan.pendingColor;
    //Homey stores the values it set itself; these are the ones that changed as a consequence
    if (changes.onoff === undefined && plan.onoff !== state.onoff)
      this.setIfHasCapability('onoff', plan.onoff);
    if (plan.lightMode && changes.light_mode === undefined && plan.lightMode !== state.light_mode)
      this.setIfHasCapability('light_mode', plan.lightMode);
    for (const command of plan.commands) {
      //A plain colour or colour temperature replaces whatever scene the light was showing
      if (command.type == 'temperature' || command.type == 'color')
        this.sharedDevice.setActiveScene(this, null);
      if (command.type == 'temperature' && changes.light_temperature === undefined)
        this.setIfHasCapability('light_temperature', command.temperature);
      if (command.type == 'color' && changes.light_hue === undefined)
        this.setIfHasCapability('light_hue', command.hue);
      if (command.type == 'color' && changes.light_saturation === undefined)
        this.setIfHasCapability('light_saturation', command.saturation);
    }
  }

  async sendLightCommand( command ) {
    switch (command.type) {
      case 'power':
        return this.driver.turn(command.on ? 1 : 0, this.data.model, this.data.mac, this.goveedevicetype);
      case 'brightness':
        //Govee's brightness range starts at 1%
        return this.driver.brightness(Math.max(command.dim, 0.01), this.data.model, this.data.mac);
      case 'color':
        return this.driver.color(command.hue, command.saturation, 1, this.data.model, this.data.mac);
      case 'temperature': {
        const colorTemperature = findColorTemperature(this.data.capabilitieslist);
        const range = colorTemperature.parameters.range;
        //Homey: 0 is the coldest, 1 the warmest
        return this.driver.colorTemp(Math.round(range.max-((range.max-range.min)*command.temperature)), this.data.model, this.data.mac, colorTemperature.instance);
      }
    }
  }

  /**
   * Turns the device on or off based on the passed value
   * @param {string} value the 'on' or 'off' value of the device state
   * @param {*} opts
   */
  async onCapabilityOnoff( value, opts ) {
    if(value){
      await this.driver.turn(1,this.data.model, this.data.mac, this.goveedevicetype);
    } else {
      await this.driver.turn(0,this.data.model, this.data.mac, this.goveedevicetype);
    }
    this.setIfHasCapability('onoff', value);
  }

  async onCapabilityDreamview( value, opts ) {
    if(value){
      await this.driver.toggle(1, 'dreamViewToggle', this.data.model, this.data.mac, this.goveedevicetype);
    } else {
      await this.driver.toggle(0, 'dreamViewToggle', this.data.model,this.data.mac, this.goveedevicetype);
    }
    this.setIfHasCapability('dreamViewToggle', value);
  }

  async onCapabilityOscillating( value, opts ) {
    if(value){
      await this.driver.toggle(1, 'oscillationToggle', this.data.model, this.data.mac, this.goveedevicetype);
    } else {
      await this.driver.toggle(0, 'oscillationToggle', this.data.model,this.data.mac, this.goveedevicetype);
    }
    this.setIfHasCapability('oscillating', value);
  }

  async onCapabilityNightlight( value, opts ) {
    if(value){
      await this.driver.toggle(1, 'nightlightToggle', this.data.model, this.data.mac, this.goveedevicetype);
    } else {
      await this.driver.toggle(0, 'nightlightToggle', this.data.model,this.data.mac, this.goveedevicetype);
    }
    this.setIfHasCapability('nightlightToggle', value);
  }

  async onCapabilityGradient( value, opts ) {
    if(value){
      await this.driver.toggle(1, 'gradientToggle', this.data.model, this.data.mac, this.goveedevicetype);
    } else {
      await this.driver.toggle(0, 'gradientToggle', this.data.model, this.data.mac, this.goveedevicetype);
    }
    this.setIfHasCapability('gradientToggle.'+this.goveedevicetype, value);
  }

  /**
   * Switches the device to a different light scene
   * @param {string} value the scene value of the device
   * @param {*} opts 
   */
    async onCapabilityLightScenes( value, opts ) {
      //We need to check if this device uses dynamic light scenes
      this.setWarning('Will switch to scene '+this.lightScenes.options[value].name);
      this.log('Mode switched to item '+value+' that results in scene '+JSON.stringify(this.lightScenes.options[value]));
      await this.driver.setLightScene(this.lightScenes.options[value].value, "lightScene", this.data.model, this.data.mac, this.goveedevicetype);
      //The device tile must record the active scene the same way the Flow cards do
      this.sharedDevice.setActiveScene(this, 'lightScenes', value);
      this.unsetWarning();
    }

  /**
   * Switches the device to a new target humidity
   * @param {string} value the humidity target
   * @param {*} opts 
   */
  async onCapabilityTargetHumidity( value, opts ) {
    let perc_value = value*100;
    await this.driver.range('humidity',perc_value,this.data.model, this.data.mac);
    this.setIfHasCapability('target_humidity', value);
  }
  
  /**
   * Switches the device to a different DIY light scene
   * @param {string} value the scene value of the device
   * @param {*} opts 
   */
      async onCapabilityDIYLightScenes( value, opts ) {
        this.setWarning('Will switch to diy scene '+this.diyScenes.options[value].name);
        this.log('Mode switched to item '+value+' that results in diy scene '+JSON.stringify(this.diyScenes.options[value]));
        await this.driver.setLightScene(this.diyScenes.options[value].value, "diyScene", this.data.model, this.data.mac, this.goveedevicetype);
        //The device tile must record the active scene the same way the Flow cards do
        this.sharedDevice.setActiveScene(this, 'lightDiyScenes', value);
        this.unsetWarning();
      }

  /**
   * Switches the device to a different nightlight scene
   * @param {string} value the scene value of the device
   * @param {*} opts 
   */
        async onCapabilityNightlightScenes( value, opts ) {
          this.setWarning('Will switch to nightlight scene '+this.nightlightScenes.options[value].name);
          this.log('Mode switched to item '+value+' that results in diy scene '+JSON.stringify(this.nightlightScenes.options[value]));
          await this.driver.setMode(this.nightlightScenes.options[value].value, "nightlightScene", this.data.model, this.data.mac, this.goveedevicetype);
          //The device tile must record the active scene the same way the Flow cards do
          this.sharedDevice.setActiveScene(this, 'nightlightScenes', value);
          this.unsetWarning();
        }
  

  /**
   * Sets the device to the desired brightness level
   * @param {number} value a value between 0 and 100 to indicate the desired brightness level of the device
   * @param {*} opts 
   */
  async onCapabilityDim( value, opts ) {
    await this.driver.brightness(value,this.data.model, this.data.mac);
    this.setIfHasCapability('dim', value);
  }

  /**
   * Sets the saturation value of the color
   * @param {number} value The percentage of the color saturation
   * @param {*} opts 
   */
  async onCapabilitySaturation( value, opts ) {
    //Since we need full RGB values for Govee, Lets retrieve the hue value
    var hue = this.getState().light_hue;
    var light = 1;
    this.log("Capability trigger: Saturation");
    await this.driver.color(hue,value,light,this.data.model, this.data.mac);
    this.setIfHasCapability('light_saturation', value);
  }

  /**
   * Sets the Hue of the color
   * @param {number} value The color in gradient value based on the color wheel of Homey
   * @param {*} opts 
   */
  async onCapabilityHue( value, opts ) {
    //Since we need full RGB values for Govee, lets retrieve the saturation
    var saturation = this.getState().light_saturation;
    var light = 1;
    this.log("Capability trigger: Hue");
    await this.driver.color(value,saturation,light,this.data.model, this.data.mac);
    this.setIfHasCapability('light_hue', value);
  }

  /**
   * Sets the Hue and Saturation of the color
   * @param {number} value The color in gradient value based on the color wheel of Homey
   * @param {*} opts 
   */
  async onCapabilityHueSaturation( newValues, opts ) {
    var light = 1;
    this.log("Capability trigger: Hue & Saturation [hue:"+newValues.light_hue+" - saturation: "+newValues.light_saturation);
    let sat = newValues.light_saturation;
    let hue = newValues.light_hue;
    //Sometimes we do not get both values, in case of a set random color for example.
    if (sat==undefined) 
      return this.onCapabilityHue(hue);
    if(hue==undefined)
      return this.onCapabilitySaturation(sat);
    //Else we got both
    await this.driver.color(hue,sat,light,this.data.model, this.data.mac);
    this.setIfHasCapability('light_hue', hue);
    this.setIfHasCapability('light_saturation', sat);
  }

  /**
   * Sets the color temperature of the device
   * @param {number} value The color temperature in percentage of the range of the device
   * @param {*} opts 
   */
  async onCapabilityLightTemperature( value, opts ) {
    //If the capability colorTem is available, these properties should be also
    this.log("Capability trigger: Temperature: "+value);
    var colorTempOptions = findColorTemperature(this.data.capabilitieslist);
    let rangeMin = colorTempOptions.parameters.range.min;
    let rangeMax = colorTempOptions.parameters.range.max;
    var relativeColorTemp = rangeMax-((rangeMax-rangeMin)*value);
    if(value>=0)
    {
      await this.driver.colorTemp(relativeColorTemp,this.data.model, this.data.mac, colorTempOptions.instance);
      this.setIfHasCapability('light_temperature', value);
    }
  }

  /**
   * Sets the Light mode for color or temperature
   * @param {string} value The light mode from the enum color,temperature
   * @param {*} opts 
   */
  async onCapabilityLightMode( value, opts ) {
    this.log("Capability trigger: Switch light modes");
    this.setIfHasCapability('light_mode', value);
    // if(value=='temperature'){
    //   var colorTemp = this.getCapabilityValue('light_temperature');
    //   await this.onCapabilityLightTemperature(colorTemp);
    // } else if (value=='color'){
    //   var hue = this.getState().light_hue;  
    //   await this.onCapabilityHue(hue);
    // }
  }

  setIfHasCapability(cap, value) {
    if (this.hasCapability(cap)) {
      return this.setCapabilityValue(cap, value).catch(this.error)
    } 
    // else {
    //   this.log('Attempt to set cap ['+cap+'] on device '+this.data.model+':'+this.data.name+' but it is not available');
    // }
  }

}

module.exports = GoveeDevice;
