// Builds apps/web/public/branding/sign-in-starfield.svg: the animated deep-space background for the
// os.elettro.com sign-in page (Amazon Cognito managed login, asset PAGE_BACKGROUND).
// Cognito allows no JavaScript and no <animate>/<use>, only <animateTransform> (and a <style> block), so the
// "flying through stars" depth comes from layers of stars that zoom out from the centre on a loop, staggered
// so one layer is always arriving. Seeded, so re-running gives the same file.
// Run: node scripts/sign-in-starfield.mjs
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const W = 1920, H = 1080, CX = W / 2, CY = H / 2;
let seed = 20261211;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const pick = (list) => list[Math.floor(rand() * list.length)];
const f = (n) => Number(n.toFixed(2));

// Warp layers: a star at distance r sits at r*s on screen. s doubles 5 times per cycle (0.1 -> 3.2).
// r is spread between 360 and 1200 so a star starts inside the dark centre and ends off screen, never popping in view.
const CYCLE = 16, LAYERS = 4, PER_LAYER = 230, S0 = 0.1, STEPS = 5;
const scales = Array.from({ length: STEPS + 1 }, (_, k) => f(S0 * 2 ** k)).join(";");
const keyTimes = Array.from({ length: STEPS + 1 }, (_, k) => f(k / STEPS)).join(";");
const warmish = ["#ffffff", "#ffffff", "#dee5ff", "#c9d8ff", "#81ecff", "#9db8ff"];

function warpLayer(index) {
  const parts = [];
  for (let i = 0; i < PER_LAYER; i++) {
    const r = 360 * (1200 / 360) ** rand();           // log-uniform: even density through the tunnel
    const a = rand() * Math.PI * 2;
    const x = Math.cos(a) * r, y = Math.sin(a) * r * 0.75; // a little flatter, to suit wide screens
    const colour = pick(warmish);
    if (rand() < 0.28) {
      // streak: a short line pointing away from the centre, it stretches as it speeds up
      const len = r * (0.025 + rand() * 0.03);
      const x2 = x + Math.cos(a) * len, y2 = y + Math.sin(a) * len * 0.75;
      parts.push(`<line x1="${f(x)}" y1="${f(y)}" x2="${f(x2)}" y2="${f(y2)}" stroke="${colour}" stroke-width="${f(0.35 + rand() * 0.4)}" stroke-linecap="round" stroke-opacity="${f(0.55 + rand() * 0.45)}"/>`);
    } else {
      parts.push(`<circle cx="${f(x)}" cy="${f(y)}" r="${f(0.35 + rand() * 0.6)}" fill="${colour}" fill-opacity="${f(0.6 + rand() * 0.4)}"/>`);
    }
  }
  const begin = -((CYCLE / LAYERS) * index);
  return `<g transform="translate(${CX} ${CY})"><g>` +
    `<animateTransform attributeName="transform" attributeType="XML" type="scale" values="${scales}" keyTimes="${keyTimes}" dur="${CYCLE}s" begin="${begin}s" repeatCount="indefinite"/>` +
    parts.join("") + `</g></g>`;
}

// Far stars: tiny, still, turning very slowly, some twinkle (CSS; harmless if Cognito strips it).
function farStars() {
  const parts = [];
  for (let i = 0; i < 420; i++) {
    const x = (rand() - 0.5) * 2400, y = (rand() - 0.5) * 2400;
    const tw = rand() < 0.35 ? ` class="tw tw${1 + Math.floor(rand() * 3)}"` : "";
    parts.push(`<circle cx="${f(x)}" cy="${f(y)}" r="${f(0.4 + rand() * 0.9)}" fill="${pick(warmish)}" fill-opacity="${f(0.25 + rand() * 0.55)}"${tw}/>`);
  }
  return `<g transform="translate(${CX} ${CY})"><g>` +
    `<animateTransform attributeName="transform" attributeType="XML" type="rotate" values="0;360" dur="900s" repeatCount="indefinite"/>` +
    parts.join("") + `</g></g>`;
}

function nebula() {
  return `<g transform="translate(${CX} ${CY})"><g>` +
    `<animateTransform attributeName="transform" attributeType="XML" type="rotate" values="0;-360" dur="420s" repeatCount="indefinite"/>` +
    `<ellipse cx="-520" cy="-260" rx="760" ry="430" fill="url(#neb-blue)"/>` +
    `<ellipse cx="560" cy="300" rx="720" ry="420" fill="url(#neb-violet)"/>` +
    `<ellipse cx="420" cy="-380" rx="520" ry="300" fill="url(#neb-cyan)"/>` +
    `<ellipse cx="-380" cy="420" rx="560" ry="320" fill="url(#neb-cyan)"/>` +
    `</g></g>`;
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice">
<title>Elettro OS sign-in starfield</title>
<style>
.tw{animation:tw 5s ease-in-out infinite}.tw2{animation-duration:7s;animation-delay:-2s}.tw3{animation-duration:9s;animation-delay:-5s}
@keyframes tw{0%,100%{opacity:1}50%{opacity:.25}}
</style>
<defs>
<radialGradient id="space" cx="50%" cy="50%" r="75%"><stop offset="0" stop-color="#0b1d47"/><stop offset="0.45" stop-color="#060e20"/><stop offset="1" stop-color="#01030a"/></radialGradient>
<radialGradient id="neb-blue"><stop offset="0" stop-color="#1f4fd6" stop-opacity="0.38"/><stop offset="1" stop-color="#1f4fd6" stop-opacity="0"/></radialGradient>
<radialGradient id="neb-violet"><stop offset="0" stop-color="#4b2fb8" stop-opacity="0.30"/><stop offset="1" stop-color="#4b2fb8" stop-opacity="0"/></radialGradient>
<radialGradient id="neb-cyan"><stop offset="0" stop-color="#81ecff" stop-opacity="0.10"/><stop offset="1" stop-color="#81ecff" stop-opacity="0"/></radialGradient>
<radialGradient id="core" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#060e20" stop-opacity="0.92"/><stop offset="0.22" stop-color="#060e20" stop-opacity="0.6"/><stop offset="0.5" stop-color="#060e20" stop-opacity="0"/></radialGradient>
<radialGradient id="glow" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#3a7bff" stop-opacity="0.22"/><stop offset="1" stop-color="#3a7bff" stop-opacity="0"/></radialGradient>
<radialGradient id="vignette" cx="50%" cy="50%" r="72%"><stop offset="0.6" stop-color="#01030a" stop-opacity="0"/><stop offset="1" stop-color="#01030a" stop-opacity="0.85"/></radialGradient>
</defs>
<rect width="${W}" height="${H}" fill="url(#space)"/>
${nebula()}
${farStars()}
${Array.from({ length: LAYERS }, (_, i) => warpLayer(i)).join("\n")}
<ellipse cx="${CX}" cy="${CY}" rx="620" ry="420" fill="url(#core)"/>
<ellipse cx="${CX}" cy="${CY}" rx="520" ry="360" fill="url(#glow)"/>
<rect width="${W}" height="${H}" fill="url(#vignette)"/>
</svg>
`;

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "web", "public", "branding", "sign-in-starfield.svg");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, svg);
console.log(out, Math.round(svg.length / 1024) + " KB");
