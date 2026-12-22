'use strict';

const { Driver } = require('homey');
const tinycolor = require('tinycolor2');
const gv = require('./govee-api-v2');
const fs = require('fs');
const path = require('path');
const { isGroupSku } = require('../lib/govee-groups');

class GoveeDriver extends Driver {
  /**
   * onInit is called when the driver is initialized.
   */
  async onInit() {
    this.api = new gv.GoveeClient({
      api_key: this.homey.settings.get('api_key')
    });
    this.coudapi = this.api;
  }

  async reInit() {
    this.api = new gv.GoveeClient({
      api_key: this.homey.settings.get('api_key')
    });
    this.coudapi = this.api;
    this.log('govee.driver has been re-initialized');
  }

  async onPair(session) {
    session.setHandler('showView', async (viewId)=>{
        //These actions send data to the custom views
        
        if(viewId === 'api_settings') {
            
            //Send the stored credentials to the 
            var apikey = this.homey.settings.get('api_key');
            session.emit('loadapikey', apikey);
            this.log('API settings of pairing is showing, send stored key');
        };
    });
    session.setHandler('storekey', async ( data ) => {
      this.log('Received new API key from user');
      //Store the provided credentials, but hash and salt it first
      this.homey.settings.set('api_key',data.apikey);
      return true;
    });
    session.setHandler('list_devices', async (data) => {
      this.log('Provide user list of discovered govee cloud devices to choose from of type '+this.goveedrivertype);
      return await this.ListDevices(this.goveedrivertype);
    });
  }

  /**
   * onPairListDevices is called when a user is adding a device and the 'list_devices' view is called.
   * This should return an array with the data of devices that are available for pairing.
   */
  async ListDevices(type) {
    this.log('Lets restart the API client to ensure we use the latest API key from the settings');
    await this.reInit();
    this.log('List available '+type);
    var devicelist = await this.api.deviceList();
    this.log(devicelist);

    //Convert to our Homey device info object
    var devices = await devicelist.data.map((device) => {
      let goveedevice = {
        id: device.device,
        icon: this.pairingIcon(device.sku),
        name: device.deviceName,
        data: {
          id: device.device,
          mac: device.device,
          name: device.deviceName,
          model: device.sku,
          type: device.type,
        },
        //Store the capabilities we already have, so the new device does not need a second device list call to set itself up
        store: {
          capabilityList: device.capabilities,
          deviceVersion: 'v2'
        }
      }
      this.log(type+' located: '+JSON.stringify(goveedevice));
      return goveedevice;
    });
    //Now we filter on types
    var filteredDevices=null;
    if (type=='group')
      //Groups made in the Govee app have no type; they get their own driver
      filteredDevices = devices.filter(n => isGroupSku(n.data.model));
    else if (type=='device' || type=='appliance')
      if(type=='device')
        filteredDevices = devices.filter(n => n.data.type === 'devices.types.light');
      else
        filteredDevices = devices.filter(n => n.data.type !== 'devices.types.light' && !isGroupSku(n.data.model));
    else
      filteredDevices = devices.filter(n => n.data.type === 'devices.types.'+type);
    this.log ('listed: '+filteredDevices.length+' govee '+type);
    return filteredDevices;
  }

  /**
   * The pairing list icon for a Govee SKU: the hexagon of the group widget for a group, the model's
   * own icon when we have one, otherwise none, so Homey shows the driver icon.
   */
  pairingIcon(sku) {
    const file = isGroupSku(sku) ? 'add_list_type_device_group.svg' : 'add_list_type_device_'+sku.substring(1)+'.svg';
    return fs.existsSync(path.join(__dirname, '..', 'assets', file)) ? '../../../assets/'+file : undefined;
  }

  async deviceState(model, device) {
    return this.api.state(model, device).then( device => {
      let deviceState = {
        id: device.device,
        model: device.sku,
        capabilitieslist:device.capabilities
      }
      return deviceState;
    });
  }

  async deviceLightModes(model, device) {
    return this.api.lightModes(model, device).then( device => {
      let deviceState = {
        id: device.device,
        model: device.sku,
        capabilitieslist:device.capabilities
      }
      return deviceState;
    });
  }

  async deviceDiyLightModes(model, device) {
    return this.api.diyLightModes(model, device).then( device => {
      let deviceState = {
        id: device.device,
        model: device.sku,
        capabilitieslist:device.capabilities
      }
      return deviceState;
    });
  }

  async setLightScene(scene, instance, model, device, type) {
		this.log('device light scene requested ['+scene+'] for intance '+instance);
    return this.api.setLightScene(scene, instance, model, device);
  }

  async setMode(scene, instance, model, device, type) {
		this.log('device mode requested ['+scene+'] for intance '+instance);
    return this.api.setMode(scene, instance, model, device);
  }

  async setMusicMode(musicMode, sensitivity, model, device) {
		this.log('device music mode requested ['+musicMode+'|'+sensitivity+']');
    return this.api.setMusicMode(musicMode, sensitivity, model, device);
  }

  async setWorkMode(workMode, modeValue, model, device) {
		this.log('device work mode requested ['+workMode.name+'|'+modeValue.value+']');
    return this.api.setWorkMode(workMode.value, modeValue.value, model, device);
  }

  async setTargetTemperature(temperature, instance, model, device) {
    this.log("thermostat target temperature change requested ["+temperature+"] for instance "+instance);
    return this.api.setTemperatureSettings(temperature, instance, model, device);
  }

  async setSegmentColor(segment, colorHex, model, device, type) {
    let colorParsed = this.colorHexCommandSetParser(colorHex);
    this.log('device segment change requested ['+segment+'] to color '+colorParsed);
    return this.api.setSegmentColor(segment, parseInt(colorParsed, 16), model, device);
  }

  async setSegmentBrightness(segment, brightness, model, device, type) {
    this.log('device segment change requested ['+segment+'] to brightness '+brightness);
    return this.api.setSegmentBrightness(segment, brightness, model, device);
  }

  async turn(mode, model, device, type) {
		this.log('device state change requested ['+mode+']');
    return this.api.devicesTurn(mode, model, device);
  }

  async toggle(mode, instance, model, device, type) {
		this.log('device toggle requested ['+mode+'] for intance '+instance);
    return this.api.devicesToggle(mode, instance, model, device);
  }

  async mode(mode, model, device, type) {
		this.log('device mode change requested ['+mode+']');
    return this.api.devicesMode(mode, model, device);
  }

  async brightness(dim, model, device) {
    //Correct dim level from percentage to the range 0-100
    var correctDimLevel = (dim*100);
		this.log('device brightness change requested ['+correctDimLevel+']');
    return this.api.brightness(correctDimLevel, model, device);
  }

  async range(instance, value, model, device) {
		this.log('device '+instance+' change requested ['+value+']');
    return this.api.range(instance, value, model, device);
  }

  async colorTemp(colortemp, model, device, instance) {
    //We need to correct the Homey color temp to what Govee expects
    var correctColorTemp = colortemp;
    this.log('device color temperature change requested ['+correctColorTemp+']');
    return this.api.colorTemp(correctColorTemp, model, device, instance);
  }

  async color(hue, sat, light, model, device) {
    //We need to correct the Homey color number to RGB values
    let colorHex = this.colorCommandSetParser(hue*360,sat*100,light*100);
		this.log('device color change requested ['+hue+','+sat+','+light+'] converted to color ['+JSON.stringify(colorHex)+']');
    return this.api.color(parseInt(colorHex, 16), model, device);
  }

  colorHexCommandSetParser( colorStr ) {
    var colorhex = tinycolor(colorStr);
    //this.log("attempt to convert "+colorStr+" mapped to "+colorhex.toHex());
    return colorhex.toHex();
  }

  colorCommandSetParser( hue, sat, light ) {
    var colorhex = tinycolor({
      h: hue,
      s: sat,
      v: light
    });
    return colorhex.toHex();
  }

  //API v2 uses a int value that we assume is the hex
  colorCommandGetParser(rgb)
  {
    var hsv = tinycolor(tinycolor(rgb.toString(16).padStart(6, '0'))).toHsv();
    return hsv;
  }
}

module.exports = GoveeDriver;