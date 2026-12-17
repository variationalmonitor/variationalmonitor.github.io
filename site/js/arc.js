// The header starts with the centre frame in CSS. Only the two adjacent
// reflections are visible during each part of the 24-second cycle.
const sheet = document.querySelector('.arc-sheet');
const motion = window.matchMedia('(prefers-reduced-motion: reduce)');

function startArc() {
  let visible = false, loading = false, failed = false, animations = [];

  function sync() {
    const playing = visible && !document.hidden && !motion.matches;
    if (playing && !animations.length && !loading && !failed) load();
    sheet.classList.toggle('prepared', animations.length > 0 && !motion.matches);
    for (const a of animations) {
      if (playing && a.playState !== 'running') a.play();
      if (!playing && a.playState !== 'paused') a.pause();
    }
  }

  async function load() {
    loading = true;
    try {
      const images = await Promise.all(Array.from({ length: 7 }, async (_, i) => {
        const image = new Image();
        image.src = '/css/arc-' + i + '.svg';
        await image.decode();
        return image;
      }));
      // Include the exact crossings of each frame, so the weights always sum to one.
      const offsets = new Set(Array.from({ length: 145 }, (_, i) => i / 144));
      for (let i = 0; i < images.length; i++) {
        const t = Math.asin((3 - i) / 3) / (2 * Math.PI);
        offsets.add(t < 0 ? t + 1 : t);
        offsets.add(0.5 - t);
      }
      const times = [...offsets].sort((a, b) => a - b);
      images.forEach((image, i) => {
        const layer = document.createElement('span');
        layer.className = 'reflection';
        layer.style.backgroundImage = 'url("' + image.src + '")';
        sheet.append(layer);
        const frames = times.map(offset => ({
          offset, opacity: Math.max(0, 1 - Math.abs(i - 3 + 3 * Math.sin(offset * 2 * Math.PI))),
        }));
        const a = layer.animate(frames, { duration: 24000, iterations: Infinity, easing: 'linear' });
        a.pause();
        a.currentTime = 0;
        animations.push(a);
      });
    } catch {
      failed = true;
      for (const a of animations) a.cancel();
      animations = [];
      sheet.replaceChildren();
    }
    loading = false;
    sync();
  }

  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); }).observe(sheet);
  motion.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
}

if (sheet && sheet.animate && 'IntersectionObserver' in window && motion.addEventListener &&
    CSS.supports('mix-blend-mode', 'plus-lighter')) startArc();
