/**
 * The scene of the two update windows: a hammer strikes the logo's anvil, sparks fly. The same drawing
 * and rhythm in both, so that going from one (Windows' mshta, while the files are replaced) to the
 * other (Electron, once DevForge is back) looks like a single window.
 */

export const SCENE = { width: 300, height: 340, cycle: 1500 }

/** Turns around the end of its handle; 0° is the strike */
const PIVOT = '142 51'
const RAISED = 40
/** Where the hammer hits, and where each spark goes from there */
const HIT = { x: 78, y: 65 }
const SPARKS = [
  [-34, -20],
  [-26, -34],
  [-10, -30],
  [12, -36],
  [26, -26],
  [36, -14],
  [-42, -6],
  [44, -4]
]

const spark = ([dx, dy]: number[]) => {
  const long = Math.hypot(dx, dy)
  return `<line class="spark" x1="${HIT.x}" y1="${HIT.y}" x2="${(HIT.x + (dx / long) * 6).toFixed(1)}" y2="${(HIT.y + (dy / long) * 6).toFixed(1)}" stroke="#FFC46B" stroke-width="2" stroke-linecap="round" opacity="0"/>`
}

export const sceneSvg = `<svg id="scene" width="208" height="159" viewBox="0 -12 160 122" aria-hidden="true">
<defs><radialGradient id="heat"><stop offset="0" stop-color="#FF9A4D" stop-opacity=".9"/><stop offset="1" stop-color="#FF7A33" stop-opacity="0"/></radialGradient></defs>
<ellipse id="glow" cx="${HIT.x}" cy="${HIT.y}" rx="46" ry="26" fill="url(#heat)" opacity="0"/>
<g fill="#F97316"><polygon points="38.5,65.5 118,65.5 118,81 56.5,81"/><rect x="72" y="80.5" width="30.5" height="16"/><rect x="59" y="96" width="56.5" height="13"/></g>
<g id="sparks">${SPARKS.map(spark).join('')}</g>
<g id="hammer" transform="rotate(${RAISED} ${PIVOT})"><rect x="86" y="48.5" width="58" height="6" rx="3" fill="#7A6F66"/><rect x="68" y="38" width="20" height="27.5" rx="3" fill="#F2EEE9"/></g>
</svg>`

export const sceneStyle = `html,body{margin:0;height:100%;overflow:hidden;background:#121110;color:#F2EEE9;font-family:'Segoe UI',sans-serif;cursor:default}
.box{position:absolute;top:0;left:0;right:0;bottom:0;padding-top:52px;text-align:center}
svg{display:block;margin:0 auto}
p{margin:26px 24px 0;font-size:14px}
small{display:block;margin-top:8px;font-size:12px;color:#9E968D}`

/** The motion in CSS, for the page without any script (Electron) */
export const sceneMotionCss = `#hammer{transform-box:view-box;transform-origin:${PIVOT.split(' ')
  .map(n => `${n}px`)
  .join(' ')};animation:strike ${SCENE.cycle}ms infinite}
#glow{animation:glow ${SCENE.cycle}ms infinite}
.spark{animation:fly ${SCENE.cycle}ms infinite}
${SPARKS.map(([dx, dy], i) => `.spark:nth-child(${i + 1}){--x:${dx}px;--y:${dy}px}`).join('')}
@keyframes strike{0%{transform:rotate(0);animation-timing-function:ease-out}10%{transform:rotate(9deg);animation-timing-function:ease-in}18%{transform:rotate(0);animation-timing-function:ease-in-out}66%,84%{transform:rotate(${RAISED}deg);animation-timing-function:cubic-bezier(.6,0,1,.6)}100%{transform:rotate(0)}}
@keyframes glow{0%{opacity:.75}40%,100%{opacity:0}}
@keyframes fly{0%{opacity:1;transform:none;animation-timing-function:cubic-bezier(.1,.7,.4,1)}34%,100%{opacity:0;transform:translate(var(--x),var(--y))}}
@media (prefers-reduced-motion:reduce){#hammer,#glow,.spark{animation:none}}`

/**
 * The same motion in script, for mshta: the only engine mode where Windows gives a window without a
 * title bar (IE 9) has no CSS animation. Old syntax on purpose.
 */
export const sceneMotionScript = `var T0 = new Date().getTime(), C = ${SCENE.cycle}, FLY = ${JSON.stringify(SPARKS)};
function el(id) { return document.getElementById(id); }
function ease(t) { return t < .5 ? 2 * t * t : 1 - Math.pow(2 - 2 * t, 2) / 2; }
function angle(t) {
  if (t < .1) return 9 * (1 - Math.pow(1 - t / .1, 2));
  if (t < .18) return 9 * (1 - Math.pow((t - .1) / .08, 2));
  if (t < .66) return ${RAISED} * ease((t - .18) / .48);
  if (t < .84) return ${RAISED};
  return ${RAISED} * (1 - Math.pow((t - .84) / .16, 2.4));
}
function frame() {
  var t = ((new Date().getTime() - T0) % C) / C, k = Math.min(1, t / .34), far = 1 - Math.pow(1 - k, 3);
  el('hammer').setAttribute('transform', 'rotate(' + angle(t).toFixed(2) + ' ${PIVOT})');
  el('glow').setAttribute('opacity', Math.max(0, .75 * (1 - t / .4)).toFixed(3));
  var s = el('sparks').childNodes;
  for (var i = 0; i < s.length; i++) {
    s[i].setAttribute('transform', 'translate(' + (FLY[i][0] * far).toFixed(1) + ' ' + (FLY[i][1] * far).toFixed(1) + ')');
    s[i].setAttribute('opacity', (1 - k).toFixed(3));
  }
}`
