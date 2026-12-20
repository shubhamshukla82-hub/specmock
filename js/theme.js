// Applies the saved or system theme before first paint to avoid a flash.
(function () {
  try {
    var saved = localStorage.getItem('specmock.theme');
    var dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  } catch (e) { /* storage blocked */ }
})();
