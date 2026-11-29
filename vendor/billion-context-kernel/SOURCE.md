# Source attribution

This product uses **acp-kernel** from **billion-context** by ranxianglei:

- https://github.com/ranxianglei/acp-kernel
- https://github.com/ranxianglei/billion-context
- Source commit: `24ba3ad09e82bdeddbc44aaa65545681ef4213bf`
- In-repository kernel version: `0.0.214`
- Imported paths: upstream `kernel/src/**`, `kernel/LICENSE`, `kernel/PROVENANCE.md`, `kernel/package.json`.

`src/` is copied without modification. `UPSTREAM-PROVENANCE.md` and `upstream-package.json` preserve upstream metadata. `LICENSE` preserves the full upstream license, including its additional product-surface attribution term. The root package's MIT license applies to this project's own code.

The host adapter is implemented in `lib/`: it selects enabled channels, validates complete tool groups, counts completed requests, asks the configured upstream/model for summaries, and persists hash coverage plus the resulting kernel-rendered summary. The kernel itself does not call an LLM. Its normal token-growth nudges do not implement this project's 95-request policy; that policy belongs to the adapter.

Build the shipped `dist/kernel.js` with `pnpm run build`. Development requires esbuild; runtime requires no separately installed `acp-kernel` package. Do not edit generated output or the imported sources when changing host behavior.
