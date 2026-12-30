'use strict';

(function () {
  var root = document.getElementById('wo-unified-root');
  if (!root) return;
  if (window.WOHydraulicApp && typeof window.WOHydraulicApp.mountUnified === 'function') {
    window.WOHydraulicApp.mountUnified(root);
  } else {
    root.textContent = 'WorkshopOne shell unavailable. Build hydraulic-frontend first.';
  }
})();
