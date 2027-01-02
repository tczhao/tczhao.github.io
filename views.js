/*
 * Page views, for every page on the site except archive/.
 *
 * Records the visit with GoatCounter, then writes the page's total into its
 * [data-page-views] element. That element ships hidden and stays hidden until
 * there is a number, so a new page, a blocked request or an offline copy shows
 * nothing at all. GoatCounter caches the total for up to four hours, and does
 * not count localhost.
 *
 * To leave your own browser out, open any page with #toggle-goatcounter.
 */
(function () {
  var SITE = 'https://tianchuzhao.goatcounter.com';

  // One total per page: count.js would otherwise file /x/?a=1 apart from /x/.
  var path = location.pathname.replace(/index\.html$/, '');

  // A page that moved keeps counting under its first path, so its total carries on.
  var moved = {
    '/article/openwrt-home-network-isolation/': '/article/a-doorman-for-the-wifi/',
    '/article/fixing-old-cars-on-a-timer/': '/article/an-hour-on-paper/'
  };
  path = moved[path] || path;

  window.goatcounter = { path: path };
  var script = document.createElement('script');
  script.async = true;
  script.src = 'https://gc.zgo.at/count.js';
  script.dataset.goatcounter = SITE + '/count';
  document.head.appendChild(script);

  var el = document.querySelector('[data-page-views]');
  if (!el) return;
  fetch(SITE + '/counter/' + encodeURIComponent(path) + '.json')
    .then(function (res) { return res.ok ? res.json() : null; })   // 404 until the first visit
    .then(function (data) {
      if (!data || data.count === '0') return;
      // Escaped because the daily sites declare no charset for this file to inherit.
      var zh = /^zh\b/.test(document.documentElement.lang);
      el.textContent = data.count + (zh ? ' \u6b21\u6d4f\u89c8' : data.count === '1' ? ' view' : ' views');
      el.hidden = false;
    })
    .catch(function () {});
})();
