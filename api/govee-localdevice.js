'use strict';

const { Device } = require('homey');
const GoveeSharedDevice = require('./govee-shared-device');
const { LIGHT_CAPABILITIES, planLightCommands } = require('../lib/light-command-planner');

//How long Homey collects capability changes before the light listener runs once for all of them
const LIGHT_DEBOUNCE_MS = 300;
//Pause between LAN commands to one light. 250 ms is the gap the colour command used to have
//behind power and brightness (Homey's default debounce) before the listeners were combined.
const LAN_COMMAND_GAP_MS = 250;
//Colour temperature range used for LAN devices
const LAN_KELVIN_MIN = 2000;
const LAN_KELVIN_MAX = 9000;

class GoveeLocalDevice extends Device {
  /**
   * onInit is called when the device is initialized.
   */
  async setupDevice() {
    this.sharedDevice = new GoveeSharedDevice.SharedDevice();
    this.cloudEnhance=await this.getSetting('cloud_enhance');
    //Enable the cloud api if we will use it
    if(this.cloudEnhance) {
      this.log('Device is cloud enhanced, lets setup the cloud api');
      await this.driver.cloudInit();
    }
    //Now lets do our device setup
    this.data = await this.getDeviceData(this.cloudEnhance);

    await this.setupCapabilities();
    this.log('Now (de)register the cloud capabilitities');
    await this.sharedDevice.createDynamicCapabilities(this.data.model,this.data.id,this.data.cloudcapabilitieslist,this);
    this.log('govee.device.'+this.data.model+': '+this.data.id+' of type '+this.goveedevicetype+' has been setup');

    // Register stored IP as a control fallback so commands work even when
    // the device cannot be discovered (e.g. on a different VLAN). Mirrors
    // whatever IP was last auto-detected or manually set in device settings.
    const storedIP = this.getStoreValue('lastKnownIP');
    if (storedIP && this.homey.app.localApiClient) {
      this.homey.app.localApiClient.registerDeviceIP(this.data.id, storedIP);
    }

    // Cross-VLAN mode: skip the "wait until discovered" gate and mark the
    // device available immediately. Discovery polling still runs so we get
    // bonus state-sync if the network ever does allow it through.
    this._crossVlanMode = await this.getSetting('cross_vlan_mode');
    if (this._crossVlanMode) {
      if (!storedIP) {
        this.log('Cross-VLAN mode is on but no Last known IP is set — control will fail until you set one in settings.');
        this.setWarning('Cross-VLAN mode: set Last known IP in settings to enable control.').catch(err => this.error('setWarning failed:', err.message));
      } else {
        this.log('Cross-VLAN mode is on, marking device available without waiting for discovery.');
        this.setWarning(null).catch(err => this.error('setWarning failed:', err.message));
      }
      this.setAvailable().catch(err => this.error('setAvailable failed:', err.message));
    } else {
      this.setWarning('Discovering the device....').catch(err => this.error('setWarning failed:', err.message));
      this.setUnavailable('Discovering the device....').catch(err => this.error('setUnavailable failed:', err.message));
    }

    // Ensure alarm_connectivity capability exists (for existing devices that don't have it yet)
    if (!this.hasCapability('alarm_connectivity')) {
      await this.addCapability('alarm_connectivity');
      this.log('Added alarm_connectivity capability to existing device');
    }
    // Set initial connectivity state to disconnected (alarm_connectivity = true means disconnected)
    this.setCapabilityValue('alarm_connectivity', true).catch(this.error);

    // Register for connectivity events from the local API client
    this.registerConnectivityListener();

    //Register the update event
    //We need to wait for this device to be discovered
    this.start_update_loop();
  }

  registerConnectivityListener() {
    // Listen for device online/offline events from the eventBus
    this._connectivityHandler = (isOnline) => {
      this.log(`Connectivity event received for ${this.data.id}: ${isOnline ? 'online' : 'offline'}`);
      if (this.hasCapability('alarm_connectivity')) {
        // alarm_connectivity = true means disconnected, false means connected
        this.setCapabilityValue('alarm_connectivity', !isOnline).catch(this.error);
      }
    };

    this.homey.app.eventBus.on(`local_device_online_${this.data.id}`, this._connectivityHandler);
  }

  unregisterConnectivityListener() {
    try {
      if (this._connectivityHandler && this.data) {
        this.homey.app.eventBus.removeListener(`local_device_online_${this.data.id}`, this._connectivityHandler);
      }
    } catch (err) {
      // App instance may already be destroyed during shutdown, ignore
    }
    this._connectivityHandler = null;
  }

  updateHandler = (state, stateChanged) => {
    // Late events can fire after onUninit if onUninit's listener cleanup
    // missed (e.g. localApiClient.getDeviceById returned null). Drop them.
    if (!this.data) return;
    if (stateChanged.length > 0) {
      this.log("Received an update for device [" + this.data.id + "]");
      this.refreshState(state, stateChanged);
    }
  }

  registerUpdateEvent(apidevice) {
    // Bind this to the updateHandler to ensure it has the correct context 
    const boundUpdateHandler = this.updateHandler.bind(this); 
    apidevice.on('updatedStatus', boundUpdateHandler); 
    // Store the bound handler to remove it later 
    this.boundUpdateHandler = boundUpdateHandler;
  }

  unregisterUpdateEvent(apidevice) {
    if (this.boundUpdateHandler) { 
      apidevice.removeListener('updatedStatus', this.boundUpdateHandler);
  }}

  async onUninit() {
    this.log('Device uninit, clean up references');
    //Clear any listeners
    if (this._timer) {
      this.homey.clearInterval(this._timer);
      this._timer = null;
    }
    // Wrap in try-catch because onUninit can be called after the app instance is destroyed
    try {
      // Unregister connectivity listener
      this.unregisterConnectivityListener();
      // Check if localApiClient exists before trying to use it
      if (this.homey.app.localApiClient && this.data) {
        var discoveredDevice = this.homey.app.localApiClient.getDeviceById(this.data.id);
        if (discoveredDevice != null) {
          this.unregisterUpdateEvent(discoveredDevice);
        }
      }
    } catch (err) {
      // App instance may already be destroyed during shutdown, ignore
    }
  }

  start_update_loop() {
    this._discoveryAttempts = 0;
    this._hasTimedOut = false;
    const INITIAL_TIMEOUT_ATTEMPTS = 120; // 2 minutes for initial discovery
    const RETRY_INTERVAL = 30000; // Check every 30 seconds after timeout

    // On startup, send a targeted scan to the last known IP for faster discovery
    this._sendTargetedScan();

    this._timer = this.homey.setInterval(() => {
      this._discoveryAttempts++;

      // Check if localApiClient is available
      if (!this.homey.app.localApiClient) {
        this.log('Local API client not available, waiting...');
        if (this._discoveryAttempts >= INITIAL_TIMEOUT_ATTEMPTS && !this._hasTimedOut) {
          this.setWarning('Local API unavailable - UDP port may be in use').catch(err => this.error('setWarning failed:', err.message));
          this._hasTimedOut = true;
          this._switchToSlowPolling(RETRY_INTERVAL);
        }
        return;
      }

      // Check if client has initialization error
      const initError = this.homey.app.localApiClient.getInitError();
      if (initError) {
        this.setWarning('Local API error: ' + initError.message).catch(err => this.error('setWarning failed:', err.message));
        if (!this._hasTimedOut) {
          this._hasTimedOut = true;
          this._switchToSlowPolling(RETRY_INTERVAL);
        }
        return;
      }

      // Periodically send targeted scans to last known IP during initial discovery
      if (!this._hasTimedOut && this._discoveryAttempts % 10 === 0) {
        this._sendTargetedScan();
      }

      var discoveredDevice = this.homey.app.localApiClient.getDeviceById(this.data.id);
      if (discoveredDevice != null) {
        this.setWarning(null).catch(err => this.error('setWarning failed:', err.message));
        this.setAvailable().catch(err => this.error('setAvailable failed:', err.message));
        // Set connectivity to connected (alarm_connectivity = false means connected)
        if (this.hasCapability('alarm_connectivity')) {
          this.setCapabilityValue('alarm_connectivity', false).catch(this.error);
        }
        // Store the device's current IP for faster rediscovery after restart
        this._storeDeviceIP(discoveredDevice.ip);
        this.registerUpdateEvent(discoveredDevice);
        this.refreshState(discoveredDevice.state, ["onOff", "brightness", "color"]);
        this.homey.clearInterval(this._timer);
        this._timer = null;
        this._hasTimedOut = false;
        this.log('Device discovered and connected: ' + this.data.id);
      } else if (this._discoveryAttempts >= INITIAL_TIMEOUT_ATTEMPTS && !this._hasTimedOut) {
        // In cross-VLAN mode the device is already marked available via the
        // fallback IP; skip the misleading "not found" warning.
        if (!this._crossVlanMode) {
          this.setWarning('Device not found after 2 minutes - will keep trying').catch(err => this.error('setWarning failed:', err.message));
        }
        this.log('Device discovery timed out for: ' + this.data.id + ' - switching to slow polling');
        this._hasTimedOut = true;
        this._switchToSlowPolling(RETRY_INTERVAL);
      } else if (!this._hasTimedOut && this._discoveryAttempts % 30 === 0) {
        // Log progress every 30 seconds during initial discovery
        this.log('Still searching for device: ' + this.data.id + ' (attempt ' + this._discoveryAttempts + ')');
      }
    }, 1000);
  }

  _storeDeviceIP(ip) {
    if (ip) {
      this.setStoreValue('lastKnownIP', ip).catch(err => {
        this.error('Failed to store device IP:', err.message);
      });
      this.setSettings({ lastKnownIP: ip }).catch(err => {
        this.error('Failed to update IP in settings:', err.message);
      });
      if (this.homey.app.localApiClient && this.data) {
        this.homey.app.localApiClient.registerDeviceIP(this.data.id, ip);
      }
    }
  }

  _sendTargetedScan() {
    const lastIP = this.getStoreValue('lastKnownIP');
    const client = this.homey.app.localApiClient;
    // Guard on isClientReady() as well: at cold start every local device
    // calls this from setupDevice before the shared UDP socket has bound,
    // which otherwise produces ~1 "Cannot scan by IP - UDP socket not
    // available" error per device × per scan attempt for the first ~800ms.
    if (lastIP && client && client.isClientReady()) {
      this.log('Sending targeted scan to last known IP: ' + lastIP + ' for device ' + this.data.id);
      client.scanByIP(lastIP);
    }
  }

  _switchToSlowPolling(interval) {
    // Clear the fast 1-second timer and switch to slower polling
    if (this._timer) {
      this.homey.clearInterval(this._timer);
    }

    this._slowPollAttempts = 0;

    this._timer = this.homey.setInterval(() => {
      this._slowPollAttempts++;

      // Check if localApiClient is available
      if (!this.homey.app.localApiClient || this.homey.app.localApiClient.getInitError()) {
        return;
      }

      // Send a targeted scan to last known IP every cycle to improve rediscovery
      this._sendTargetedScan();

      var discoveredDevice = this.homey.app.localApiClient.getDeviceById(this.data.id);
      if (discoveredDevice != null) {
        this.setWarning(null).catch(err => this.error('setWarning failed:', err.message));
        this.setAvailable().catch(err => this.error('setAvailable failed:', err.message));
        // Set connectivity to connected (alarm_connectivity = false means connected)
        if (this.hasCapability('alarm_connectivity')) {
          this.setCapabilityValue('alarm_connectivity', false).catch(this.error);
        }
        // Store the device's current IP for faster rediscovery after restart
        this._storeDeviceIP(discoveredDevice.ip);
        this.registerUpdateEvent(discoveredDevice);
        this.refreshState(discoveredDevice.state, ["onOff", "brightness", "color"]);
        this.homey.clearInterval(this._timer);
        this._timer = null;
        this._hasTimedOut = false;
        this.log('Device discovered and connected (after slow poll): ' + this.data.id);
      }
    }, interval);
  }

  async getDeviceData(enhanced)
  {
    //Lets get the device data object
    let deviceData = this.getData();
    //Lets see if we want to cloud enhance this device
    if(enhanced) {
      deviceData.mac = deviceData.id;
      let deviceVersion = await this.getStoreValue('deviceVersion');
      //See if we already retrieved its capabilities earlier
      if(deviceVersion==='v2'){
        deviceData.cloudcapabilitieslist=await this.getStoreValue('capabilityList');
        //Update our settings based on current values in the device
        await this.setSettings({
          // only provide keys for the settings you want to change
          devicemodel: deviceData.model,
          devicecapabilities: JSON.stringify(deviceData.cloudcapabilitieslist)
        });
        this.setSettings
        return deviceData;
      }
      //Lets retrive the v2 capabilities of this device from the API
      try {
        var devicelist = await this.driver.coudapi.deviceList();
        if(!devicelist || !devicelist.data) {
          this.error('Cloud API returned empty or invalid response');
          deviceData.cloudcapabilitieslist=[];
          return deviceData;
        }
        var thisdevice = devicelist.data.find(function(e) { return e.device === deviceData.mac })
        if(thisdevice!=null){
          this.log('Device '+deviceData.mac+' needs to be upgraded, retrieved its capabilities');
          this.log(JSON.stringify(thisdevice.capabilities));
          //Now make sure we store these, so we can consider the device upgraded
          this.setStoreValue('capabilityList',thisdevice.capabilities).catch(err => this.error('Failed to store capabilityList:', err.message));
          this.setStoreValue('deviceVersion','v2').catch(err => this.error('Failed to store deviceVersion:', err.message));
          deviceData.cloudcapabilitieslist=thisdevice.capabilities;
          //Update our settings based on current values in the device
          await this.setSettings({
            // only provide keys for the settings you want to change
            devicemodel: deviceData.model,
            devicecapabilities: JSON.stringify(deviceData.cloudcapabilitieslist)
          });
          this.setSettings
          return deviceData;
        }
      } catch (error) {
        this.error('Failed to fetch device capabilities from cloud API:', error.message);
        deviceData.cloudcapabilitieslist=[];
        return deviceData;
      }
    } else {
      deviceData.cloudcapabilitieslist=[];
      await this.setSettings({
        // only provide keys for the settings you want to change
        devicemodel: deviceData.model,
        devicecapabilities: JSON.stringify(deviceData.capabilitieslist)
      });
      this.setSettings
      return deviceData;
    }
  }

  async refreshState(newState,stateChanged)
  {
    this.log('govee.device.'+this.data.model+': '+this.data.id+' device state to be updated');
    this.log('Received new state info ['+JSON.stringify(newState)+']');
    //Now update the capabilities with the actual state
    if (this.hasCapability('onoff') && stateChanged.includes('onOff'))
    {
      this.log('New power state is ('+JSON.stringify(newState.isOn)+'): '+(newState.isOn==1));
      this.setCapabilityValue('onoff', (newState.isOn==1));
    }
    if (this.hasCapability('dim') && stateChanged.includes('brightness'))
    {
      var brightness = newState.brightness;
      this.log('New brightness is '+brightness);
      if (brightness > 100)
        this.setCapabilityValue('dim', (brightness/255)); //Seems to be a mismatch in documentation. It should be a range between 0 and 100
      else
        this.setCapabilityValue('dim', (brightness/100));
    }
    if(stateChanged.includes('color') || stateChanged.includes('colorKelvin'))
    {
      var colorRGB = newState.color;
      this.log(colorRGB)
      if((colorRGB.r==255 && colorRGB.g==255 && colorRGB.b==255) ||
      (colorRGB.r==0 && colorRGB.g==0 && colorRGB.b==0)) //Is the color black or white
      {
        this.log('its white, set in colorTemp mode');
        //Determine colorTemp based on the Kelvin value
        var colorTem = newState.colorKelvin;
        let rangeMin = 2000;
        let rangeMax = 9000;
        let rangeTotal = rangeMax-rangeMin;
        this.log('colorTem: '+colorTem+' - range[max:'+rangeMax+', min: '+rangeMin+', range: '+rangeTotal+']');
        var rangePerc = (colorTem-rangeMin)/rangeTotal;
        if (rangePerc>1) rangePerc = 1; //Seems that sometimes this math ends up in a higher than 1 result, strange but without more data hard to locate.
        this.setCapabilityValue('light_temperature', rangePerc);
        this.setCapabilityValue('light_mode', 'temperature');
      } else {
        var colorHSV=this.driver.colorCommandGetParser(colorRGB);
        this.log('Set in color mode'+JSON.stringify(colorHSV));
        this.setCapabilityValue('light_saturation', colorHSV.s);
        this.setCapabilityValue('light_hue', (colorHSV.h/360));
        this.setCapabilityValue('light_mode', 'color'); //Tell homey we are not in colorTemp mode
      }
    }
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   * That is a good moment to map the device capabilities of Govee with the Homey capabilities
   */
  async onAdded() {
    this.log('govee.device.'+this.data.model+': '+this.data.id+' has been added');
    //Now create the capabilities based on the device
    if(!this.hasCapability('onoff'))
      await this.addCapability('onoff');    
    if(!this.hasCapability('dim'))
      await this.addCapability('dim');    
    if(!this.hasCapability('light_saturation'))
      await this.addCapability('light_saturation');    
    if(!this.hasCapability('light_hue'))
      await this.addCapability('light_hue');    
    if(!this.hasCapability('light_temperature'))
      await this.addCapability('light_temperature');
    if(!this.hasCapability('light_mode'))
      await this.addCapability('light_mode');
    this.setupCapabilities();
  }

  /**
   * Ensure we setup the listeners of the registered capabities.
   * Since we add capbilities based on the govee API this should create a full dynamic device
   */
  setupCapabilities()
  {
    //One debounced listener for power, brightness and colour, so a mood or Flow that sets
    //several of them results in one ordered set of commands (see lib/light-command-planner.js)
    const lightCapabilities = LIGHT_CAPABILITIES.filter(capability => this.hasCapability(capability));
    if (lightCapabilities.length > 0)
      this.registerMultipleCapabilityListener(lightCapabilities, this.onLightCapabilities.bind(this), LIGHT_DEBOUNCE_MS);
    //Cloud enhanced capabilities
    //Do we need to unregister if we loose them?
    if (this.hasCapability('lightScenes.'+this.goveedevicetype))
      this.registerCapabilityListener('lightScenes.'+this.goveedevicetype, this.onCapabilityLightScenes.bind(this));
    if (this.hasCapability('lightDiyScenes.'+this.goveedevicetype))
      this.registerCapabilityListener('lightDiyScenes.'+this.goveedevicetype, this.onCapabilityDIYLightScenes.bind(this));
    // Note: dreamViewToggle is handled in govee-shared-device.js (not available for local devices)
    if (this.hasCapability('lackWater.'+this.goveedevicetype))
      this.registerCapabilityListener('lackWater.'+this.goveedevicetype, this.onLackWaterOnoff.bind(this));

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
    if(changedKeys.includes('cloud_enhance'))
    {
      this.homey.setTimeout(this.enableCloudEnhancement.bind(this, newSettings), 1000);
    }
    if (changedKeys.includes('lastKnownIP')) {
      const newIP = (newSettings.lastKnownIP || '').trim();
      if (newIP && !/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(newIP)) {
        throw new Error('Last known IP must be a valid IPv4 address (e.g. 192.168.1.42).');
      }
      await this.setStoreValue('lastKnownIP', newIP || null).catch(err => {
        this.error('Failed to update stored IP:', err.message);
      });
      if (this.homey.app.localApiClient) {
        if (newIP) {
          this.homey.app.localApiClient.registerDeviceIP(this.data.id, newIP);
          // Try a targeted scan in case the device IS reachable for discovery —
          // gives us the regular state-feedback path when possible.
          this.homey.app.localApiClient.scanByIP(newIP);
        } else {
          this.homey.app.localApiClient.unregisterDeviceIP(this.data.id);
        }
      }
    }
    return true;
  }

  async enableCloudEnhancement(newSettings)
  {
    try {
      if(newSettings.cloud_enhance) {
        await this.driver.cloudInit();
      }
      //Rebuild the device
      this.cloudEnhance=newSettings.cloud_enhance;
      this.data = await this.getDeviceData(newSettings.cloud_enhance);
      this.log('Now (de)register the cloud capabilitities with data ['+JSON.stringify(this.data.cloudcapabilitieslist)+']');
      await this.sharedDevice.createDynamicCapabilities(this.data.model,this.data.id,this.data.cloudcapabilitieslist,this);
    } catch (error) {
      this.error('Failed to enable cloud enhancement:', error.message);
    }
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
    if (this._timer) {
      clearInterval(this._timer)
    }
    if (this.homey.app.localApiClient && this.data) {
      this.homey.app.localApiClient.unregisterDeviceIP(this.data.id);
    }
  }

  /**
   * Handles all light capabilities Homey changes in one go (onoff, dim, colour, temperature, light_mode).
   * @param {object} changes The changed capability values, keyed by capability id
   */
  async onLightCapabilities( changes ) {
    const state = {};
    for (const capability of LIGHT_CAPABILITIES)
      state[capability] = this.hasCapability(capability) ? this.getCapabilityValue(capability) : undefined;
    const plan = planLightCommands(changes, state, this._pendingLightColor || null);
    this.log('Light change '+JSON.stringify(changes)+' -> commands '+JSON.stringify(plan.commands)+(plan.pendingColor ? ', colour kept until the light turns on' : ''));
    for (let i = 0; i < plan.commands.length; i++) {
      //A Govee light can miss a LAN command that follows another too closely, and UDP gives no acknowledgement
      if (i > 0)
        await new Promise(resolve => this.homey.setTimeout(resolve, LAN_COMMAND_GAP_MS));
      await this.sendLightCommand(plan.commands[i]);
    }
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
        return this.driver.turn(command.on, this.data.id);
      case 'brightness':
        //Govee's brightness range starts at 1%
        return this.driver.brightness(Math.max(command.dim, 0.01), this.data.id);
      case 'color':
        return this.driver.color(command.hue, command.saturation, 1, this.data.id);
      case 'temperature':
        //The LAN API does not report a range; Homey: 0 is the coldest, 1 the warmest
        return this.driver.colorTemp(Math.round(LAN_KELVIN_MAX-((LAN_KELVIN_MAX-LAN_KELVIN_MIN)*command.temperature)), this.data.id);
    }
  }

  async onLackWaterOnoff( value, opts ) {
    this.setIfHasCapability('alarm_tank_empty', value);
  }

  setIfHasCapability(cap, value) {
    if (this.hasCapability(cap)) {
        return this.setCapabilityValue(cap, value).catch(this.error)
    } 
    // else {
    //     this.log('Attempt to set cap ['+cap+'] on device '+this.data.model+':'+this.data.name+' but it is not available');
    // }
  }

  /**
   * Special cloud enhanced capabilities
   */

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

  async onCapabilityGradient( value, opts ) {
    if(value){
      await this.driver.toggle(1, 'gradientToggle', this.data.model, this.data.mac, this.goveedevicetype);
    } else {
      await this.driver.toggle(0, 'gradientToggle', this.data.model, this.data.mac, this.goveedevicetype);
    }
    this.setIfHasCapability('gradientToggle.'+this.goveedevicetype, value);
  }

  async onCapabilityDreamview( value, opts ) {
    if(value){
      await this.driver.toggle(1, 'dreamViewToggle', this.data.model, this.data.mac, this.goveedevicetype);
    } else {
      await this.driver.toggle(0, 'dreamViewToggle', this.data.model, this.data.mac, this.goveedevicetype);
    }
    this.setIfHasCapability('dreamViewToggle.'+this.goveedevicetype, value);
  }

}

module.exports = GoveeLocalDevice;
