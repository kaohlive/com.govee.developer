'use strict';

// Govee's virtual devices: groups made in the Govee app. They have no `type`,
// /device/state reports nothing for them, and Govee moves them between these
// SKUs over time (late 2026 many BaseGroup and DreamViewScenic entries became
// GeneralGroup, keeping their id), so code must not rely on the SKU a group
// had when a Flow or widget was set up.
const GROUP_SKUS = ['GeneralGroup', 'BaseGroup', 'SameModeGroup', 'DreamViewScenic'];

function isGroupSku(sku) {
  return GROUP_SKUS.includes(sku);
}

module.exports = {
  GROUP_SKUS,
  isGroupSku,
};
