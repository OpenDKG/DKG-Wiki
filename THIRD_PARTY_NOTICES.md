# Third-party notices

`wikijs-dkg` is licensed under Apache-2.0 (see `LICENSE`). This file records the
third-party projects whose code or patterns this repository uses, with the exact
revision reviewed. Pinned versions are evidence for `docs/research/UPSTREAM_RESEARCH.md`;
they are not vendored code unless stated.

## Code reused

### obsidian-dkg-plugin

- Repository: https://github.com/jakepel03/obsidian-dkg-plugin
- Revision reviewed: tag `0.3.0`, commit `eafbb431da8089dde2247dc5714fd34a7b755748`
- Licence: MIT (verified `LICENSE` at that revision)
- Use: client and routing patterns for reaching a local DKG node, reused in
  `src/adapters/dkg/` (HTTP client shape and error handling). No file is vendored
  at this commit; if source is copied later, the notice below travels with it.

```
MIT License

Copyright (c) 2026 Jaka Pelko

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

## Protocol and API dependencies (not vendored)

| Project | Revision | Licence | How it is used |
| --- | --- | --- | --- |
| [requarks/wiki](https://github.com/requarks/wiki) | `3.5.0` / `860f83ac861fc14db3778e404dd6eafefeb4c502` | AGPL-3.0 | HTTP client only: REST `/_api`, webhooks. No code linked or copied. |
| [OriginTrail/dkg](https://github.com/OriginTrail/dkg) | `v10.0.27` / `c97d978f0b70d7c6a3fe7b9cbf0f8afc106a7ca6` | Apache-2.0 | HTTP client only: Knowledge Asset lifecycle and `/api/chat`. |
| [OriginTrail/dkg-integrations](https://github.com/OriginTrail/dkg-integrations) | `main` / `d4e575a2e5d5861d319beb03811dd726249bd9fe` | Apache-2.0 | Reference for integration layout and tool naming. No code copied. |

`Zigoljube/Obsidian-OriginTrail-Shared-Memory` was reviewed and excluded: the
repository has no `LICENSE` file at `a28e411df9dd8427eaf9d1995300eda64180b636`,
so no part of it may be reused.

## Runtime dependencies

Declared in `package.json`; all are permissively licensed (MIT, ISC, Apache-2.0).
`pnpm licenses list` reproduces the full tree. Copyleft dependencies are not
accepted (ADR-0010), and the CI job fails if an install lifecycle script appears.
