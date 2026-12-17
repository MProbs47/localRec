/** KTD9: sole source of the CSP. `index.html` and `public/_headers` are hand-written copies; `csp.test.ts` fails on drift (ADR-0011). */
/** Model downloads only: HF redirects weights to regional `*.hf.co` hosts (Xet), so the wildcard is needed. KTD12 removes this list. */
export const HF_MODEL_HOSTS = [
  "https://huggingface.co",
  "https://*.hf.co",
  "https://cdn-lfs.huggingface.co",
  "https://cdn-lfs-us-1.huggingface.co",
  "https://cdn-lfs-eu-1.huggingface.co",
] as const;

// `blob:` and `'wasm-unsafe-eval'` are required: ONNX Runtime dynamic-imports a `blob:` URL of its
// WASM glue and the WebGPU path is a WASM build. Without them the engine cannot start (ADR-0011).
export const CSP_CORE_DIRECTIVES = {
  "default-src": ["'self'"],
  "connect-src": ["'self'", ...HF_MODEL_HOSTS],
  "script-src": ["'self'", "'wasm-unsafe-eval'", "blob:"],
  "style-src": ["'self'", "'unsafe-inline'"],
  "img-src": ["'self'", "data:", "blob:"],
  "worker-src": ["'self'", "blob:"],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
} as const satisfies Record<string, readonly string[]>;

// Header-only: browsers ignore `frame-ancestors` in a meta tag, so it never goes into `index.html`.
const CSP_HEADER_ONLY_DIRECTIVES = {
  "frame-ancestors": ["'none'"],
} as const satisfies Record<string, readonly string[]>;

function buildCsp(directives: Record<string, readonly string[]>): string {
  return Object.entries(directives)
    .map(([directive, values]) => `${directive} ${values.join(" ")}`)
    .join("; ");
}

export const CSP_META_STRING = buildCsp(CSP_CORE_DIRECTIVES);

// A Worker takes its CSP from its own response headers, never the page meta tag; `vite preview` therefore sends this string.
export const CSP_HEADER_STRING = buildCsp({
  ...CSP_CORE_DIRECTIVES,
  ...CSP_HEADER_ONLY_DIRECTIVES,
});

export function parseCsp(csp: string): Record<string, string[]> {
  return Object.fromEntries(
    csp
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [directive, ...values] = part.split(/\s+/);
        return [directive, values];
      }),
  );
}
