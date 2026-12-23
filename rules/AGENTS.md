# Code Health Invariants (Passive)

- Keep pure domain/simulation logic decoupled from UI, rendering, and platform adapters with zero circular imports.
- Target `<= 450` lines per module; split growing god-files by responsibility instead of expanding them.
- Check `.agents/CODE_MAP.md` (when present) and reuse existing helpers before introducing duplicate or near-duplicate code.
- Pair every `addEventListener`, timer, `requestAnimationFrame`, subscription, and GPU/resource allocation with cleanup or `dispose()`.
- Never hardcode secrets or tokens, and never pass untrusted input into `innerHTML`, `outerHTML`, `eval`, or `new Function`.
- Act immediately on `[stick-code-health]` passive hook warnings before completing the task.
