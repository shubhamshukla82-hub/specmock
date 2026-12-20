// Shown when a /mock/ URL is opened before the service worker controls the page.
(function () {
  var msg = document.getElementById('msg');
  if (!('serviceWorker' in navigator)) {
    msg.textContent = 'This browser cannot run the in-browser mock server. Open Specmock and use the Try it console instead.';
    return;
  }
  var tries = +(sessionStorage.getItem('specmock.boot') || 0);
  if (tries >= 2) {
    sessionStorage.removeItem('specmock.boot');
    msg.textContent = 'The mock server could not start here. Private windows and some browser settings block it. The Try it console in Specmock still works.';
    return;
  }
  navigator.serviceWorker.register('/sw.js').then(function () { return navigator.serviceWorker.ready; }).then(function () {
    sessionStorage.setItem('specmock.boot', String(tries + 1));
    location.reload();
  }).catch(function () {
    msg.textContent = 'The mock server could not start in this browser. Open Specmock and use the Try it console instead.';
  });
})();
