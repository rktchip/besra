# Third-Party Notices

Besra incorporates or adapts code and prebuilt WebAssembly grammars from the third-party repositories and npm packages listed below. All audited components use permissive licenses (MIT, Apache-2.0, or Unlicense); no copyleft dependencies are bundled.

## 1. Vendored Git Submodules (`vendor/*`)

All three upstream repositories are linked read-only as Git submodules pointing to `rktchip/*` forks with `upstream` remotes configured (see `UPSTREAMS.json` and `UPSTREAM_FORKS.md`).

| Submodule Path | Fork (`origin`) | Upstream (`upstream`) | Audited Commit SHA | License | Copyright Holder(s) | `NOTICE` File | Redistribution Obligations |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `vendor/agy-fast` | `https://github.com/rktchip/agy-fast.git` | `https://github.com/INK-Q/agy-fast.git` | `572a694ec7663db00077c046ba4ce729eb26e82d` | MIT | `Copyright (c) 2026 agy-fast contributors` | None | Retain copyright & MIT permission notice in adapted modules/adapters |
| `vendor/tectum` | `https://github.com/rktchip/tectum.git` | `https://github.com/078sky/tectum.git` | `368e6bc0323024651aebdc02f2547ce00298b10d` | MIT | `Copyright (c) 2026 078sky` | None | Retain copyright & MIT permission notice in adapted modules/adapters |
| `vendor/spannercg-local-win` | `https://github.com/rktchip/spannercg-local-win.git` | `https://github.com/cloudspannerecosystem/spannercg.git` | `a7f799a7acc9563eeb20708a4ad2a63cb12e859f` | MIT | `Copyright (c) 2026 Google LLC`; `Copyright (c) 2026 Colby Mchenry` | None | Retain copyright & MIT permission notice in adapted `install.ps1` and SQLite store adapter |

### Concept-Only Reference (Not Vendored)

- **NVlabs/nanolize** (`https://github.com/NVlabs/nanolize`): Concept only — **not** added as a submodule and no source code copied. Only general anti-bloat principles are distilled into `AGENTS.template.md`.

---

## 2. Verbatim Submodule License Texts

### `vendor/agy-fast` (`572a694ec7663db00077c046ba4ce729eb26e82d`)

```text
MIT License

Copyright (c) 2026 agy-fast contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### `vendor/tectum` (`368e6bc0323024651aebdc02f2547ce00298b10d`)

```text
MIT License

Copyright (c) 2026 078sky

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### `vendor/spannercg-local-win` (`a7f799a7acc9563eeb20708a4ad2a63cb12e859f`)

```text
MIT License

Copyright (c) 2026 Google LLC
Copyright (c) 2026 Colby Mchenry

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 3. Pinned Runtime & Dev npm Dependencies

| Package | Version | License | Role |
| :--- | :--- | :--- | :--- |
| `typescript` | `5.8.3` | Apache-2.0 | Compiler API extractor & TypeScript build |
| `web-tree-sitter` | `0.27.3` | MIT | Pure WASM tree-sitter runtime (zero native build) |
| `@repomix/tree-sitter-wasms` | `0.1.19` | Unlicense | Prebuilt WASM grammar bundle (built with `tree-sitter-cli@0.27.2`); includes upstream MIT grammars `tree-sitter-php@^0.24.2`, `tree-sitter-java@^0.23.5`, and `@tree-sitter-grammars/tree-sitter-kotlin@^1.1.0` |
| `@lumis-sh/wasm-sql` | `0.26.8` | MIT | Prebuilt SQL WASM grammar (`tree-sitter-sql.wasm`, ABI 15; Leandro Pereira / Lumis, wrapping MIT `tree-sitter-sql`) |
| `@types/node` *(dev)* | `22.20.8` | MIT | Node.js 22 LTS TypeScript type definitions |

Node's built-in `node:sqlite` (SQLite 3.51.3 with WAL and FTS5 in Node v22.23.2) is provided directly by the Node.js runtime with zero native compilation.
