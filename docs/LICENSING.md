# Licensing

## Decision

The API, command-line tool, web application, packages, scripts and tests are licensed under **GNU General Public License v3.0 or later**
(`GPL-3.0-or-later`), the same license as [Axiom](https://github.com/OpenDKG/Axiom).

- Full text: [`LICENSE`](../LICENSE)
- Copyright and grant: [`NOTICE`](../NOTICE)
- Authors and attribution: [`AUTHORS.md`](../AUTHORS.md)
- Third-party components: [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)

GPL-3.0-or-later keeps derivative distributions open while allowing anyone to distribute the
software, including commercially, as long as the license terms are respected.

## Earlier releases

Versions before this change were released under the Apache License, Version 2.0, and remain available
under it. Apache-2.0 work can be included in a GPLv3 work when its notices are kept. The earlier
license text is in [`LICENSES/Apache-2.0.txt`](../LICENSES/Apache-2.0.txt), and the earlier copyright
notices are in [`NOTICE`](../NOTICE).

## SPDX

Source files carry:

```text
SPDX-License-Identifier: GPL-3.0-or-later
```

Add the same line to every new source file. Do not remove existing copyright or SPDX lines. JSON,
HTML, SQL migrations, workflow files and documentation carry no header. Third-party and vendored
files keep their own headers.

## Dependency compatibility

All runtime packages are under permissive licenses that are compatible with GPL-3.0-or-later.
`lightningcss` (MPL-2.0) is a build tool and is not part of the application.

[ADR-0017](architecture/12-ARCHITECTURE_DECISIONS.md) still applies to dependencies: the runtime path
takes permissive licenses only. It limits what the project depends on; this document sets the
project's own license.

Licenses found on 2026-11-26:

- Runtime packages (npm, all workspace packages): MIT (107), ISC (9), BSD-3-Clause (2), Apache-2.0 (1), BSD-2-Clause (1).
- Development packages (npm, not distributed): MIT (92), Apache-2.0 (7), BSD-2-Clause (2), BSD-3-Clause (2), BlueOak-1.0.0 (2), ISC (2), MPL-2.0 (2).

The exact versions are in `THIRD_PARTY_NOTICES.md`. Update it when a lockfile changes. A dependency
that is not compatible with GPL-3.0-or-later must be flagged and must not ship. Apache-2.0 is
compatible with GPLv3 but **not** with GPLv2, so do not downgrade the project license to GPLv2.

## Importing code

If code from another project is ever imported, record the exact commit or version and its license,
keep its notices and copyright lines, check compatibility, and update `THIRD_PARTY_NOTICES.md` and
this document.

## Release obligations

When distributing builds:

- include or link to the complete corresponding source for the GPL-covered work,
- keep `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md`,
- state any modifications.

## Legal review

This document records an engineering decision, not legal advice.
