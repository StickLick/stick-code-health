<!-- stick-code-health:start -->
## Code Health Invariants
- Keep pure domain/core logic decoupled from UI, rendering, and platform adapters (no circular imports).
- Target `<= 450` lines per module; split growing files by responsibility instead of expanding them.
- Check `.agents/CODE_MAP.md` (when present) and reuse existing helpers before creating duplicate logic.
- Pair every listener, timer, `requestAnimationFrame`, subscription, and GPU/resource allocation with cleanup or `dispose()`.
- Never hardcode secrets or pass untrusted input to `innerHTML`, `outerHTML`, `eval`, or `new Function`.
<!-- stick-code-health:end -->
