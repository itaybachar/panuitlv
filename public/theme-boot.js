/* Applied before first paint so the page never flashes the wrong theme.
 * A separate file rather than an inline <script> because the CSP allows
 * 'self' but no inline script. Keep it tiny and synchronous.
 *
 * Two attributes on <html>:
 *   data-theme-pref  what the user chose: auto | light | dark | tlv
 *   data-theme       what that resolves to right now: light | dark | tlv
 * Only data-theme is styled; app.js keeps them in step and re-resolves
 * "auto" when the OS flips.
 */
(function () {
  var root = document.documentElement;
  var pref = 'auto';
  try {
    pref = localStorage.getItem('theme') || 'auto';
  } catch (e) {
    // private mode / storage disabled — fall through to auto
  }
  if (pref !== 'light' && pref !== 'dark' && pref !== 'tlv') pref = 'auto';

  var dark = false;
  try {
    dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch (e) { /* ancient browser: treat as light */ }

  root.dataset.themePref = pref;
  root.dataset.theme = pref === 'auto' ? (dark ? 'dark' : 'light') : pref;
})();
