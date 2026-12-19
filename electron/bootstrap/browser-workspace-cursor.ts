import type { WebContents } from 'electron'

// Runs only in the workspace's isolated world. Canvas keeps the badge out of
// page text, and the isolated handle never reuses a site-owned element by ID.
export const cursorScript = `
  try {
    if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) {
      let cue = globalThis.__csepPointer;
      if (!cue?.node.isConnected) {
        const node = document.createElement('div');
        node.setAttribute('aria-hidden', 'true');
        node.style.cssText = 'all:initial!important;position:fixed!important;pointer-events:none!important;' +
          'left:0!important;top:0!important;width:64px!important;height:60px!important;z-index:2147483647!important';
        const root = node.attachShadow({mode:'closed'});
        const ring = document.createElement('div');
        ring.style.cssText = 'position:absolute;left:2px;top:2px;width:36px;height:36px;border:2px solid #1864dc;border-radius:50%;opacity:0';
        const canvas = document.createElement('canvas');
        canvas.width = 128;
        canvas.height = 120;
        canvas.style.cssText = 'position:absolute;width:64px;height:60px';
        root.append(ring, canvas);
        const ctx = canvas.getContext('2d');
        ctx.scale(2, 2);
        ctx.translate(22, 22);
        ctx.fillStyle = '#1864dc';
        ctx.strokeStyle = 'white';
        ctx.lineWidth = 1.7;
        ctx.lineJoin = 'round';
        ctx.shadowColor = '#10244670';
        ctx.shadowBlur = 5;
        ctx.shadowOffsetY = 2;
        const arrow = new Path2D('M0 0L4 21L9 15L13 23L18 20L13 13L21 12Z');
        ctx.stroke(arrow);
        ctx.fill(arrow);
        ctx.beginPath();
        ctx.roundRect(18, 18, 21, 15, 6);
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.fillStyle = 'white';
        ctx.font = 'bold 10px sans-serif';
        ctx.fillText('AI', 23, 29);
        document.documentElement.append(node);
        cue = globalThis.__csepPointer = { node, canvas, ring };
      }
      const { node } = cue;
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      const next = 'translate3d(' + (x - 22) + 'px,' + (y - 22) + 'px,0)';
      const from = cue.position || 'translate3d(' + (x - 33) + 'px,' + (y - 10) + 'px,0)';
      cue.position = next;
      cue.x = x;
      cue.y = y;
      cue.canvas.getAnimations().forEach(a => a.cancel());
      cue.ring.getAnimations().forEach(a => a.cancel());
      cue.canvas.style.transform = next;
      if (!reduced) {
        cue.canvas.animate([{ transform: from }, { transform: next }], { duration: 120, easing: 'ease-out' });
      }
      if (typeof pressed !== 'undefined' && pressed && !reduced) {
        cue.ring.animate([{ transform: next + ' scale(.2)', opacity: .9 }, { transform: next, opacity: 0 }],
          { duration: 430, easing: 'ease-out' });
      }
    }
  } catch { /* Decorative only. */ }
`

export async function updateCursor(contents: WebContents, point?: 'show' | { x: number; y: number; pressed: boolean }): Promise<void> {
  if (contents.isDestroyed()) return
  const code = point === 'show' ? `(() => {
    const old = globalThis.__csepPointer;
    const x = old?.x < innerWidth ? old.x : Math.max(0, innerWidth - 72);
    const y = old?.y < innerHeight ? old.y : Math.min(42, innerHeight / 2);
    ${cursorScript}
  })()`
    : point ? '(() => { const {x, y, pressed} = ' + JSON.stringify(point) + ';' + cursorScript + '})()'
    : 'globalThis.__csepPointer?.node.remove()'
  try { await contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]) }
  catch { /* Navigation can destroy the old document during a cue. */ }
}
