// Shared by the per-page images and the general fallback. Load the same assets as
// the rail without scraping the site's HTML or depending on the animation clock.
export const arc = `<img class="arc-frame" src="/css/arc-3.svg" alt="">
<span class="lk"><img src="/variational.svg" width="369" height="260" alt="">
<span class="vm-name"><span>Variational</span> <span>Monitor</span></span></span>`;

export const style = `<link rel="stylesheet" href="/css/base.css">
<style>
  html body { background: var(--glow), var(--bg); }
  .arc-frame { position: fixed; top: 0; left: 0; width: 1200px; height: 112px; opacity: .55; }
  .lk { font-size: 30px; gap: .44em; }
  .lk img { height: .984em; }
</style>`;
