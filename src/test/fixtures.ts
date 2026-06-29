export const MOCK_RESEARCH = `
# The Rise of WebAssembly in 2025

WebAssembly (Wasm) has transitioned from a browser novelty to a foundational runtime
for server-side compute, edge functions, and AI inference pipelines. Originally designed
as a compilation target for C and C++, it now supports Rust, Go, Swift, Python (via
Pyodide), and even TypeScript through tools like Javy.

## Key Developments
- The WASI 0.2 preview landed in early 2025, introducing component model support
  which enables composable, language-agnostic module linking without shared memory.
- Cloudflare Workers and Fastly Compute now run full Wasm components at the edge,
  cold-starting in under 1ms vs. ~150ms for Node-based workers.
- The Bytecode Alliance published the wasmtime 20.0 release with built-in async I/O
  and pluggable resource limits, making it production-safe for multi-tenant SaaS.

## Adoption Trends
Browser-side Wasm accounts for 38% of all compute-heavy frontend features according
to the HTTP Archive crawl (Q1 2025). On the server, adoption in fintech and
healthcare is driven by deterministic execution and sandboxing guarantees.

## Challenges
Binary size remains a pain point. A minimal Rust Wasm module targeting WASI averages
600 KB before compression. Toolchain maturity for debugging — particularly source maps
through DWARF — lags behind native targets by roughly two years.

## Outlook
With WASI 1.0 (stable) expected by Q4 2025 and major cloud providers aligning on
the component model, Wasm is positioned to become the universal portable executable
format, displacing Docker for ephemeral workloads within the next three years.
`.trim();

export const MOCK_SCENES = [
  {
    sceneId: 1,
    text: "WebAssembly started as a browser trick. By 2025, it's running AI models at the edge in under one millisecond.",
    visualCue: "Split-screen: left shows a browser running Wasm, right shows an edge server rack",
    durationEstimate: 7,
    actionMarker: "zoom_in" as const,
  },
  {
    sceneId: 2,
    text: "The secret weapon is WASI 0.2 — a new system interface that lets Wasm modules from different languages snap together like Lego bricks.",
    visualCue: "Animated diagram of coloured Wasm components linking via the component model",
    durationEstimate: 8,
    actionMarker: "none" as const,
  },
  {
    sceneId: 3,
    text: "Cloudflare Workers cold-start in under one millisecond with Wasm, compared to 150 milliseconds for Node. That's a 150× improvement.",
    visualCue: "Bar chart animation: Node cold-start bar shrinks, Wasm bar barely visible",
    durationEstimate: 7,
    actionMarker: "zoom_in" as const,
  },
  {
    sceneId: 4,
    text: "The biggest remaining pain point is binary size — a minimal Rust module still weighs 600 kilobytes before compression.",
    visualCue: "File size icon pulsing red beside a Rust crab logo",
    durationEstimate: 6,
    actionMarker: "none" as const,
  },
  {
    sceneId: 5,
    text: "With WASI 1.0 stable expected by Q4 2025, WebAssembly is on track to replace Docker for ephemeral workloads. The portable executable era is here.",
    visualCue: "Docker whale fades out, Wasm logo fades in against a clean white background",
    durationEstimate: 9,
    actionMarker: "zoom_out" as const,
  },
];

export const MOCK_NARRATION = {
  style: "Minimalist Tech Review",
  lines: MOCK_SCENES.map((s) => ({
    sceneId: s.sceneId,
    ssml: `<speak>${s.text}</speak>`,
    plainText: s.text,
    pace: "medium" as const,
    emphasis: [],
  })),
  totalEstimatedSeconds: MOCK_SCENES.reduce((a, s) => a + s.durationEstimate, 0),
};

// Mimics ElevenLabs word-alignment metadata (normalized_alignment shape)
export const MOCK_TIMESTAMPS: Array<{
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
}> = MOCK_SCENES.map((scene) => {
  const words = scene.text.split(" ");
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let cursor = 0;
  const secPerWord = scene.durationEstimate / words.length;

  for (let wi = 0; wi < words.length; wi++) {
    const word = words[wi];
    const wordStart = wi * secPerWord;
    for (let ci = 0; ci < word.length; ci++) {
      chars.push(word[ci]);
      starts.push(parseFloat((wordStart + (ci / word.length) * secPerWord).toFixed(3)));
      ends.push(parseFloat((wordStart + ((ci + 1) / word.length) * secPerWord).toFixed(3)));
    }
    if (wi < words.length - 1) {
      chars.push(" ");
      starts.push(parseFloat(((wi + 1) * secPerWord - 0.01).toFixed(3)));
      ends.push(parseFloat(((wi + 1) * secPerWord).toFixed(3)));
    }
    cursor += word.length + 1;
  }

  return {
    characters: chars,
    character_start_times_seconds: starts,
    character_end_times_seconds: ends,
  };
});
