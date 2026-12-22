'use strict';

const GoveeDriver = require('../../api/govee-driver-v2');

class goveeGroupDriver extends GoveeDriver {

  async onInit() {
    //Setup the matching filter during pairing
    await super.onInit();
    this.goveedrivertype='group';
  }

}
module.exports = goveeGroupDriver;
