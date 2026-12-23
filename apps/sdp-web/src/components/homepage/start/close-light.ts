import type { LiveScene } from "@/lib/use-scene-active";

/*
 * The close's Solana mark as light: three bars drawn as the brand's soft violet light in WebGL,
 * where the glass mark stood, past the middle of the section (on a phone, over the headline). The
 * bars keep the mark's own proportions, never stretched; each page sets its own look (LOOKS). They
 * gather the first time the section is reached and breathe; a light follows the pointer over the
 * section and the footer, and wanders a small figure without one. The light parts behind the
 * headline, so the words stand on clean ground. Reduced motion draws one finished frame. Plain
 * WebGL 1, one full-screen triangle and one fragment shader.
 */

const VERTEX = "attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";

const FRAGMENT = `precision highp float;
uniform vec2 uRes;uniform vec2 uSize;uniform float uT;uniform vec2 uPtr;
uniform vec3 uAsm;uniform vec4 uGeo;uniform float uS;uniform vec4 uClr;uniform float uClrK;uniform float uFd;uniform float uGain;
uniform vec2 uBar;uniform float uRimRun;uniform vec3 uCol;uniform vec3 uRim;
float box(vec2 p,vec2 b,float r){vec2 q=abs(p)-b+r;return length(max(q,0.))+min(max(q.x,q.y),0.)-r;}
float hash(vec2 p){return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453);}
float bar(vec2 p,float i,float a,out float rim){
  float H=uGeo.z,G=uGeo.w,W=uSize.x;
  float sg=i==1.?-1.:1.;
  float cy=uGeo.y+(i-1.)*(H+G);
  float dx=(1.-a)*W*.42*sg+10.*sin(uT*.27+i*1.7)+(uPtr.x-W*.5)*.022*(i+1.);
  float x0=uGeo.x+dx;
  float u=p.x-(x0+sg*uS*(cy-p.y)/H);
  float k=H/sqrt(H*H+uS*uS);
  float L=H*uBar.x;
  vec2 q=vec2(u*k-L*k*.5,p.y-cy);
  float d=box(q,vec2(L*k*.5,H*.5),H*uBar.y);
  float b=H*.16*(1.+2.6*(1.-a));
  float body=1.-smoothstep(-b*.7,b,d);
  float haze=exp(-max(d,0.)/(b*2.4))*.38;
  rim=exp(-abs(d)/1.4)*(1.-smoothstep(0.,uRimRun,u));
  float shade=mix(1.,.62,clamp(q.y/H+.5,0.,1.));
  float fade=mix(.22,1.,exp(-max(u,0.)/uFd));
  float br=.84+.16*sin(uT*.8+i*2.09);
  return (body*.8*shade+haze)*fade*br*a;
}
void main(){
  vec2 p=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y)/uRes*uSize;
  vec2 S=uSize;
  float R=max(S.x*.17,200.);
  vec2 dp=p-uPtr;float lit=exp(-dot(dp,dp)/(R*R));
  float r0,r1,r2;
  float I=bar(p,0.,uAsm.x,r0)+bar(p,1.,uAsm.y,r1)+bar(p,2.,uAsm.z,r2);
  float rim=(r0*uAsm.x+r1*uAsm.y+r2*uAsm.z);
  I*=.68+1.25*lit;
  I+=lit*.12;rim*=.38+1.6*lit;
  vec2 c=(p-uClr.xy)/uClr.zw;float cl=exp(-dot(c,c)*1.6);
  float ck=uClrK*cl*(1.-.45*lit);I*=1.-ck;
  float vf=smoothstep(0.,min(S.y*.06,40.),p.y)*(1.-smoothstep(S.y*.8,S.y,p.y));
  I*=vf;rim*=vf*(1.-ck);
  vec3 bg=vec3(.031,.031,.039);
  vec3 col=bg+(uCol*I*.42+uRim*rim*.32)*uGain;
  col+=(hash(gl_FragCoord.xy+fract(uT))-.5)/255.*1.6;
  gl_FragColor=vec4(col,1.);
}`;

const UNIFORMS = [
  "uRes",
  "uSize",
  "uT",
  "uPtr",
  "uAsm",
  "uGeo",
  "uS",
  "uClr",
  "uClrK",
  "uFd",
  "uGain",
  "uBar",
  "uRimRun",
  "uCol",
  "uRim",
] as const;

/** Where the mark stands over the headline; start.module.css makes room for it at the same width. */
const NARROW_QUERY = "(max-width: 760px)";
/** The moment the still frame shows: the bars gathered, the light on the top bar's slant. */
const STILL_AT = 24.8;

type Point = { x: number; y: number };

/** The light's box, and the headline's in its coordinates. */
type Stage = { width: number; height: number; words: { left: number; top: number } };

/** Where the mark stands: the first bar's left end and the middle bar's centre line, in px. */
type Placement = {
  x: number;
  y: number;
  /** A bar's height; the gap is half of it. */
  bar: number;
  /** How far along a bar its light fades, in px. */
  fade: number;
};

type Rgb = readonly [number, number, number];

type Look = {
  /** A bar's straight run and its corners' radius, in bar heights. */
  bar: readonly [run: number, radius: number];
  /** How far a bar's ends slant, in bar heights. */
  slant: number;
  light: Rgb;
  rim: Rgb;
  /** Where the bars' bright edge has faded out, as a share of the width. */
  rimRun: number;
  wide: (stage: Stage) => Placement;
  narrow: (stage: Stage) => Placement;
};

/** Far past any screen: a light that does not fade along the bar. */
const NO_FADE = 1e6;

/** The smallest of `limits`, kept between `min` and `max`. */
const within = (min: number, max: number, ...limits: number[]) =>
  Math.max(min, Math.min(max, ...limits));

/*
 * On a phone both stand the mark over the headline with a clear gap between them, larger and
 * brighter than the wide light so the bars read as the mark and not as smudges.
 */
const LOOKS = {
  /* past the middle, a little further right than the headline's column ends, cropped by the frame;
     the light fades along the bars */
  home: {
    bar: [3.62, 0.2],
    slant: 0.78,
    light: [0.52, 0.22, 1],
    rim: [0.62, 0.45, 1],
    rimRun: 0.5,
    wide: ({ width, height }) => {
      const bar = within(64, 190, height * 0.2, width * 0.126);
      return { x: width * 0.6, y: height * 0.42, bar, fade: width * 0.38 };
    },
    narrow: ({ width, words }) => {
      const bar = within(30, 52, (words.top - 104) / 4.4);
      return { x: width * 0.12, y: 20 + (words.top - 64) / 2, bar, fade: bar * 9 };
    },
  },
  /* the whole mark in the frame (4.96 bars wide), centred at three quarters of the width */
  earn: {
    bar: [4.09, 0.08],
    slant: 0.867,
    light: [0.6, 0.27, 1],
    rim: [0.75, 0.6, 1],
    rimRun: NO_FADE,
    wide: ({ width, height }) => {
      const bar = within(48, 150, height * 0.16, width * 0.072);
      return { x: width * 0.76 - bar * 2.047, y: height * 0.42, bar, fade: NO_FADE };
    },
    narrow: ({ width, words }) => {
      const bar = within(28, 48, (words.top - 70) / 4.4, (width - 48) / 4.96);
      return { x: words.left + bar * 0.433, y: 5 + words.top / 2, bar, fade: NO_FADE };
    },
  },
} as const satisfies Record<string, Look>;

/** The page whose close is drawn. */
export type CloseLook = keyof typeof LOOKS;

const easeOut = (x: number) => {
  const t = Math.max(0, Math.min(1, x));
  return t === 1 ? 1 : 1 - 2 ** (-10 * t);
};

/**
 * `element`'s layout box in `root`'s coordinates, summed from offsets, so a transform on the way
 * (a block still rising in) does not move it.
 */
function layoutBox(element: HTMLElement, root: Element | null) {
  let left = 0;
  let top = 0;
  let node: Element | null = element;
  while (node instanceof HTMLElement && node !== root) {
    left += node.offsetLeft;
    top += node.offsetTop;
    node = node.offsetParent;
  }
  return { left, top, width: element.offsetWidth, height: element.offsetHeight };
}

function compile(gl: WebGLRenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
}

/**
 * Draws the light in a canvas of its own (`canvasClassName`) over `host`, clear behind `copy` (the
 * headline). Returns null when WebGL or the shader cannot start; `onLost` hears when the context
 * goes.
 */
export function createCloseLight({
  look: lookName,
  host,
  copy,
  canvasClassName,
  reducedMotion,
  onLost,
}: {
  look: CloseLook;
  host: HTMLElement;
  copy: HTMLElement;
  canvasClassName: string;
  reducedMotion: boolean;
  onLost: () => void;
}): LiveScene | null {
  const canvas = document.createElement("canvas");
  canvas.className = canvasClassName;
  canvas.setAttribute("aria-hidden", "true");
  let gl: WebGLRenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl", {
      antialias: false,
      alpha: false,
      premultipliedAlpha: false,
      powerPreference: "low-power",
    });
  } catch {
    gl = null;
  }
  if (!gl) return null;

  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!vertex || !fragment || !program) return null;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  // biome-ignore lint/correctness/useHookAtTopLevel: WebGLRenderingContext.useProgram, not a React hook.
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, "a");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  // SAFETY: fromEntries over UNIFORMS has exactly one entry per name.
  const u = Object.fromEntries(
    UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)])
  ) as Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>;
  const context = gl;

  const look: Look = LOOKS[lookName];
  context.uniform2f(u.uBar, look.bar[0], look.bar[1]);
  context.uniform3f(u.uCol, ...look.light);
  context.uniform3f(u.uRim, ...look.rim);

  let width = 0;
  let height = 0;
  let mark: Placement = { x: 0, y: 0, bar: 0, fade: 0 };
  let clearing = [0, 0, 1, 1];
  let narrow = false;

  const layout = () => {
    width = host.clientWidth;
    height = host.clientHeight;
    narrow = window.matchMedia?.(NARROW_QUERY).matches ?? false;
    const box = layoutBox(copy, host.offsetParent);
    const words = { ...box, left: box.left - host.offsetLeft, top: box.top - host.offsetTop };
    mark = (narrow ? look.narrow : look.wide)({ width, height, words });
    clearing = [
      words.left + words.width / 2,
      words.top + words.height * 0.45,
      Math.max(words.width * 0.62, 160),
      Math.max(words.height * 0.55, 120),
    ];
    const scale = Math.min(window.devicePixelRatio || 1, 2) * (narrow ? 0.75 : 0.6);
    canvas.width = Math.max(2, Math.round(width * scale));
    canvas.height = Math.max(2, Math.round(height * scale));
    context.viewport(0, 0, canvas.width, canvas.height);
  };

  /* the pointer as it was last seen; a frame places it on the section, so a move costs nothing */
  const hover = window.matchMedia?.("(hover: hover)").matches ?? false;
  const pointer = { x: 0, y: 0, on: false };
  const onPointerMove = (event: PointerEvent) => {
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.on = event.pointerType !== "touch";
  };
  /* out of the window */
  const onPointerOut = (event: PointerEvent) => {
    if (!event.relatedTarget) pointer.on = false;
  };
  /* the pointer on the section, from 40px above it to 240px under it, so the footer counts */
  const pointed = (): Point | null => {
    if (!pointer.on || !hover) return null;
    const box = host.getBoundingClientRect();
    const x = pointer.x - box.left;
    const y = pointer.y - box.top;
    return y > -40 && y < box.height + 240 ? { x, y } : null;
  };
  const wander = (t: number): Point =>
    narrow
      ? {
          x: width * (0.45 + 0.2 * Math.sin(t * 0.21)),
          y: mark.y + mark.bar * Math.sin(t * 0.17 + 1.0),
        }
      : {
          x: width * (0.7 + 0.14 * Math.sin(t * 0.21)),
          y: height * (0.42 + 0.16 * Math.sin(t * 0.17 + 1.0)),
        };

  let start = performance.now();
  let last = start;
  let step = 0.016;
  let light: Point | null = null;
  const gathered = [0, 0, 0];

  /* the light catches up with the pointer softly */
  const draw = (t: number, still: boolean) => {
    for (const [index, delay] of [0.1, 0.28, 0.46].entries()) {
      gathered[index] = still ? 1 : easeOut((t - delay) / 1.7);
    }
    const target = (!still && pointed()) || wander(t);
    const ty = Math.min(target.y, height);
    if (!light || still) light = { x: target.x, y: ty };
    else {
      const k = 1 - 0.0025 ** Math.min(0.05, step);
      light.x += (target.x - light.x) * k;
      light.y += (ty - light.y) * k;
    }
    context.uniform2f(u.uRes, canvas.width, canvas.height);
    context.uniform2f(u.uSize, width, height);
    context.uniform1f(u.uT, t);
    context.uniform2f(u.uPtr, light.x, light.y);
    context.uniform3f(u.uAsm, gathered[0], gathered[1], gathered[2]);
    context.uniform4f(u.uGeo, mark.x, mark.y, mark.bar, mark.bar * 0.5);
    context.uniform1f(u.uS, mark.bar * look.slant);
    context.uniform4f(u.uClr, clearing[0], clearing[1], clearing[2], clearing[3]);
    context.uniform1f(u.uClrK, narrow ? 0.6 : 0.5);
    context.uniform1f(u.uFd, mark.fade);
    context.uniform1f(u.uRimRun, width * look.rimRun);
    context.uniform1f(u.uGain, narrow ? 1.5 : 1);
    context.drawArrays(context.TRIANGLES, 0, 3);
  };

  let frame = 0;
  let running = false;
  /* the bars gather the first time the section is reached, not on page load */
  let met = false;
  const tick = (now: number) => {
    frame = 0;
    if (!running) return;
    step = (now - last) / 1000;
    last = now;
    draw((now - start) / 1000, false);
    frame = requestAnimationFrame(tick);
  };
  const play = () => {
    if (running || reducedMotion) return;
    if (!met) {
      met = true;
      start = performance.now();
    }
    running = true;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  };
  const stop = () => {
    running = false;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  };

  const onContextLost = (event: Event) => {
    event.preventDefault();
    stop();
    onLost();
  };

  /* the canvas in place first: the close makes room for it on a phone (start.module.css), and
     the light measures the room it was given */
  host.appendChild(canvas);
  layout();
  draw(reducedMotion ? STILL_AT : 0, reducedMotion);
  const resize = new ResizeObserver(() => {
    layout();
    if (!running)
      draw(reducedMotion ? STILL_AT : (performance.now() - start) / 1000, reducedMotion);
  });
  resize.observe(host);
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("pointerout", onPointerOut);
  canvas.addEventListener("webglcontextlost", onContextLost);

  return {
    setActive(active) {
      if (active) play();
      else stop();
    },
    dispose() {
      stop();
      resize.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerout", onPointerOut);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      context.getExtension("WEBGL_lose_context")?.loseContext();
      canvas.remove();
    },
  };
}
