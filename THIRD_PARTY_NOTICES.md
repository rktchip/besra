# Third-Party Notices

Besra incorporates or adapts code and prebuilt WebAssembly grammars from the permissive third-party repositories and npm packages listed below (MIT, Apache-2.0, or Unlicense). No copyleft dependencies are bundled.

## 1. Vendored Git Submodules (`vendor/*`)

Two upstream repositories are linked read-only as Git submodules pointing to `rktchip/*` forks with `upstream` remotes configured:

| Submodule Path | Fork (`origin`) | Upstream (`upstream`) | Audited Commit SHA | License | Copyright Holder(s) | `NOTICE` File | Redistribution Obligations |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `vendor/agy-fast` | `https://github.com/rktchip/agy-fast.git` | `https://github.com/INK-Q/agy-fast.git` | `572a694ec7663db00077c046ba4ce729eb26e82d` | MIT | `Copyright (c) 2026 agy-fast contributors` | None | Retain copyright & MIT permission notice in adapted modules/adapters |
| `vendor/tectum` | `https://github.com/rktchip/tectum.git` | `https://github.com/078sky/tectum.git` | `368e6bc0323024651aebdc02f2547ce00298b10d` | MIT | `Copyright (c) 2026 078sky` | None | Retain copyright & MIT permission notice in adapted modules/adapters |

### Adapted MIT Components (Integrated In-Tree)

- **`native/besra-kernel/`, `src/adapters/sqlite-store.ts`, `install.ps1`:** Core Rust AST walkers, SQLite adapter base, and PowerShell installer helpers adapted from MIT `spannercg-local-win` / `codegraph-kernel` (`https://github.com/cloudspannerecosystem/spannercg.git`, commit `a7f799a7acc9563eeb20708a4ad2a63cb12e859f`, `Copyright (c) 2026 Google LLC; Copyright (c) 2026 Colby Mchenry`), extended and maintained natively in Besra as `besra-kernel` (distributed as Besra GitHub Release assets for opt-in `--fast-kernel`).

### Concept-Only Reference (Not Vendored)

- **NVlabs/nanolize** (`https://github.com/NVlabs/nanolize`): Concept only — **not** added as a submodule and no source code copied. Only general anti-bloat principles are distilled into `AGENTS.template.md`.

---

## 2. Verbatim Submodule & Adapted License Texts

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

### Adapted `codegraph-kernel` / `spannercg` Notice (`a7f799a7acc9563eeb20708a4ad2a63cb12e859f`)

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
