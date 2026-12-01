import { planetSurface, wireVertices } from "./intro-geometry";

// A fixed orthographic camera. Both passes use the homepage's planetPoint space.
const vertex = `#version 300 es
in vec3 position;
out vec3 surface;
void main() {
  surface = position;
  gl_Position = vec4(.87*position.xy, -.5*position.z, 1.);
}`;

const fragment = `#version 300 es
precision highp float;
in vec3 surface;
out vec4 color;
uniform float elapsed;
uniform bool wire;
const float tau = 6.2831853;
const vec3 ink = vec3(.925,.902,.863), basalt = vec3(.020,.016,.027);
float sweep(float t) {
  // Invert the homepage's cubic-bezier(.625,.05,0,1) for angular timing.
  float lo=0., hi=1.;
  for (int i=0;i<8;i++) {
    float s=(lo+hi)*.5, x=1.875*(1.-s)*(1.-s)*s+s*s*s;
    if (x<t) lo=s; else hi=s;
  }
  float s=(lo+hi)*.5;
  return .15*(1.-s)*(1.-s)*s+3.*(1.-s)*s*s+s*s*s;
}
void main() {
  vec3 n=normalize(surface/vec3(1.,1.07,.985));
  float angle=fract(atan(n.y,n.x)/tau+.125);
  float head=.1+.9*sweep(clamp(elapsed/.55,0.,1.));
  float distanceBehind=fract(head-angle);
  float light=.25+.75*pow(.5+.5*cos(tau*(head-angle)),2.);
  float trail=exp(-12.*distanceBehind);
  float resolve=smoothstep(1.,1.18,elapsed);
  if (wire) {
    float seed=.45-.40*n.y+.08*n.x;
    float reveal=smoothstep(seed-.15,seed+.08,clamp((elapsed-.48)/.65,0.,1.));
    float alpha=reveal*(1.-smoothstep(1.04,1.43,elapsed))*mix(.1,.62,smoothstep(-.15,.4,n.z));
    color=vec4(ink*alpha,alpha);
  } else {
    float grazing=1.-clamp(n.z,0.,1.);
    float arc=smoothstep(.77,.94,grazing)*(1.-smoothstep(head,head+.012,angle));
    float limb=pow(grazing,3.5);
    float grain=fract(sin(dot(floor(surface*125.),vec3(17.1,91.7,29.3)))*43758.545);
    float terrain=.81+.12*sin(15.*n.x+6.*sin(4.*n.y)+9.*n.z)+.07*grain;
    vec3 copper=vec3(.56,.365,.26)*terrain*light;
    vec3 rim=mix(copper,vec3(.37,.37,.53),smoothstep(.78,.98,grazing)*(.8-.5*light));
    vec3 lit=mix(basalt,rim,limb)+.06*trail*limb;
    vec3 trace=mix(basalt,ink*(.64+.36*trail),arc);
    float alpha=mix(max(arc,.16),.97,resolve);
    color=vec4(mix(trace,lit,resolve)*alpha,alpha);
  }
}`;

export type IntroScene = { draw(seconds: number): boolean; dispose(): void };

export function createIntroScene(
  canvas: HTMLCanvasElement,
): IntroScene | undefined {
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    depth: false,
    stencil: false,
    powerPreference: "low-power",
    failIfMajorPerformanceCaveat: true,
  });
  if (!gl) return;
  const buffers: WebGLBuffer[] = [],
    shaders: WebGLShader[] = [];
  const program = gl.createProgram();
  let fence: WebGLSync | null = null;
  const dispose = () => {
    if (fence) gl.deleteSync(fence);
    for (const buffer of buffers) gl.deleteBuffer(buffer);
    if (program) gl.deleteProgram(program);
    for (const shader of shaders) gl.deleteShader(shader);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  try {
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const gpu = debug
      ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL))
      : "";
    if (!program || /swiftshader|llvmpipe|softpipe|software/i.test(gpu)) {
      dispose();
      return;
    }
    // A 144px engraving does not need more than the site's lite-tier budget.
    const size = Math.min(144, Math.ceil(canvas.clientWidth));
    if (!size) {
      dispose();
      return;
    }
    canvas.width = canvas.height = Math.max(
      1,
      Math.round(size * Math.min(1, window.devicePixelRatio)),
    );
    gl.viewport(0, 0, canvas.width, canvas.height);
    for (const [kind, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(kind);
      if (!shader) throw new Error("Shader unavailable");
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.bindAttribLocation(program, 0, "position");
    const parallel = gl.getExtension("KHR_parallel_shader_compile");
    gl.linkProgram(program);
    const buffer = (
      target: number,
      data: Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer>,
    ) => {
      const b = gl.createBuffer();
      if (!b) throw new Error("Buffer unavailable");
      buffers.push(b);
      gl.bindBuffer(target, b);
      gl.bufferData(target, data, gl.STATIC_DRAW);
      return b;
    };
    const surface = planetSurface(),
      points = wireVertices();
    const body = buffer(gl.ARRAY_BUFFER, surface.vertices);
    buffer(gl.ELEMENT_ARRAY_BUFFER, surface.indices);
    const wire = buffer(gl.ARRAY_BUFFER, points);
    const bind = (b: WebGLBuffer) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    };
    gl.enableVertexAttribArray(0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    let ready = false,
      initialized = false,
      elapsed: WebGLUniformLocation | null = null,
      pass: WebGLUniformLocation | null = null;
    return {
      draw(seconds) {
        if (gl.isContextLost()) throw new Error("Context lost");
        if (!initialized) {
          if (
            parallel &&
            !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR)
          )
            return false;
          if (!gl.getProgramParameter(program, gl.LINK_STATUS))
            throw new Error("Program unavailable");
          initialized = true;
          gl.useProgram(program);
          elapsed = gl.getUniformLocation(program, "elapsed");
          pass = gl.getUniformLocation(program, "wire");
        }
        if (fence) {
          const status = gl.clientWaitSync(fence, 0, 0);
          if (status === gl.TIMEOUT_EXPIRED) return false;
          if (status === gl.WAIT_FAILED) throw new Error("Frame unavailable");
          gl.deleteSync(fence);
          fence = null;
          ready = true;
        }
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(elapsed, seconds);
        gl.enable(gl.CULL_FACE);
        gl.uniform1i(pass, 0);
        bind(body);
        gl.drawElements(
          gl.TRIANGLES,
          surface.indices.length,
          gl.UNSIGNED_SHORT,
          0,
        );
        gl.disable(gl.CULL_FACE);
        gl.uniform1i(pass, 1);
        bind(wire);
        gl.drawArrays(gl.LINES, 0, points.length / 3);
        if (!ready) {
          fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
          if (!fence) throw new Error("Frame unavailable");
          gl.flush();
        }
        return ready;
      },
      dispose,
    };
  } catch {
    dispose();
    return;
  }
}
