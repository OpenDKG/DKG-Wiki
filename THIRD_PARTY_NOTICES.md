# Third-party notices

This file lists the third-party packages in the locked dependency graph of OpenDKG Workspace, taken from
`pnpm-lock.yaml` on 2026-11-26. Licenses were read from each installed package's own metadata
on Linux. Optional packages built for other operating systems may not be listed.

OpenDKG Workspace (DKG Swarm) itself is licensed under **GPL-3.0-or-later** (see LICENSE and NOTICE). Third-party packages
keep their own licenses and copyright notices; this list does not replace them.

## Integrated `OpenDKG/dkgswarm` modules (MIT & ISC)

`packages/swarm/` integrates and adapts core MCP guards, policy integrity verification, collective-push pagination, posting-context ranking, writer-invitation expiry, and social-worker profile modules from [OpenDKG/dkgswarm](https://github.com/OpenDKG/dkgswarm):

- **Owner-authored code (MIT):** `Copyright (c) 2025 BRX`. Permitted under the MIT License (`query-guard.ts`, `draft-guards.ts`, `policy-integrity.ts`, `collective-pushes.ts`, `posting-context.ts`, `writer-invitations.ts`, `social-worker-profile.ts`).
- **PR #1 contribution (ISC, retained from `OpenDKG/dkgswarm/THIRD_PARTY_NOTICES.md`):** Source `https://github.com/brxtrac/dkgswarm/pull/1`, commit `87059a5b38e9f693121009d2b21f43b652b7b3f8`, affecting `activity.mjs`, `server.mjs`, `test/activity.test.mjs`, observed git author `DeFine <76160388+its-DeFine@users.noreply.github.com>`. Original metadata declared `ISC`; permission notice preserved:
  > Copyright © 2004-2013 by Internet Systems Consortium, Inc. ("ISC") / Copyright © 1995-2003 by Internet Software Consortium. Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies. THE SOFTWARE IS PROVIDED "AS IS" AND ISC DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE.

## Container image

The Docker image is built on `node:24-slim`. The Node.js runtime and the Debian packages in that base
image keep their own licenses, which are not listed here.

## Runtime packages (npm, all workspace packages)

| Package | Version | License |
|---|---|---|
| @hono/node-server | 2.1.11 | MIT |
| @modelcontextprotocol/sdk | 1.32.2 | MIT |
| @types/better-sqlite3 | 9.6.0 | MIT |
| @types/node | 26.6.6 | MIT |
| @types/pg | 8.23.1 | MIT |
| accepts | 2.0.0 | MIT |
| ajv | 8.20.0 | MIT |
| ajv-formats | 3.0.1 | MIT |
| better-sqlite3 | 13.2.0 | MIT |
| body-parser | 2.4.0 | MIT |
| bytes | 3.1.2 | MIT |
| call-bind-apply-helpers | 1.0.2 | MIT |
| call-bound | 1.0.4 | MIT |
| content-disposition | 2.0.1 | MIT |
| content-type | 1.0.5 | MIT |
| content-type | 2.1.0 | MIT |
| cookie | 0.7.2 | MIT |
| cookie-signature | 1.2.2 | MIT |
| cors | 2.8.6 | MIT |
| cross-spawn | 7.0.6 | MIT |
| debug | 4.4.3 | MIT |
| depd | 2.0.0 | MIT |
| drizzle-orm | 0.45.4 | Apache-2.0 |
| dunder-proto | 1.0.1 | MIT |
| ee-first | 1.1.1 | MIT |
| encodeurl | 2.0.3 | MIT |
| es-define-property | 1.0.1 | MIT |
| es-errors | 1.3.0 | MIT |
| es-object-atoms | 1.1.2 | MIT |
| escape-html | 1.0.3 | MIT |
| etag | 1.8.1 | MIT |
| eventsource | 3.0.7 | MIT |
| eventsource-parser | 3.1.1 | MIT |
| express | 5.3.0 | MIT |
| express-rate-limit | 8.7.5 | MIT |
| fast-deep-equal | 3.1.3 | MIT |
| fast-uri | 3.1.9 | BSD-3-Clause |
| finalhandler | 2.1.1 | MIT |
| forwarded | 0.2.0 | MIT |
| fresh | 2.0.0 | MIT |
| function-bind | 1.1.2 | MIT |
| get-intrinsic | 1.3.0 | MIT |
| get-proto | 1.0.1 | MIT |
| gopd | 1.2.0 | MIT |
| has-symbols | 1.1.0 | MIT |
| hasown | 2.0.4 | MIT |
| hono | 4.13.21 | MIT |
| http-errors | 2.0.1 | MIT |
| iconv-lite | 0.7.3 | MIT |
| inherits | 2.0.4 | ISC |
| ip-address | 10.7.6 | MIT |
| ipaddr.js | 1.9.1 | MIT |
| is-promise | 4.0.0 | MIT |
| isexe | 2.0.0 | ISC |
| isomorphic.js | 0.2.5 | MIT |
| jose | 6.2.18 | MIT |
| json-schema-traverse | 1.0.0 | MIT |
| json-schema-typed | 8.0.2 | BSD-2-Clause |
| lib0 | 0.2.120 | MIT |
| math-intrinsics | 1.1.0 | MIT |
| media-typer | 1.1.1 | MIT |
| merge-descriptors | 2.0.0 | MIT |
| mime-db | 1.54.0 | MIT |
| mime-types | 3.0.2 | MIT |
| ms | 2.1.3 | MIT |
| negotiator | 1.1.0 | MIT |
| node-addon-api | 8.9.2 | MIT |
| object-assign | 4.1.1 | MIT |
| object-inspect | 1.14.0 | MIT |
| on-finished | 2.4.2 | MIT |
| once | 1.4.0 | ISC |
| parseurl | 1.3.3 | MIT |
| path-key | 3.1.1 | MIT |
| path-to-regexp | 8.4.2 | MIT |
| pg | 8.23.1 | MIT |
| pg-cloudflare | 1.4.1 | MIT |
| pg-connection-string | 2.14.1 | MIT |
| pg-int8 | 1.0.1 | ISC |
| pg-pool | 3.14.0 | MIT |
| pg-protocol | 1.16.1 | MIT |
| pg-types | 2.2.0 | MIT |
| pgpass | 1.0.5 | MIT |
| pkce-challenge | 5.0.2 | MIT |
| postgres-array | 2.0.0 | MIT |
| postgres-bytea | 1.0.1 | MIT |
| postgres-date | 1.0.7 | MIT |
| postgres-interval | 1.2.0 | MIT |
| proxy-addr | 2.0.8 | MIT |
| qs | 6.17.1 | BSD-3-Clause |
| range-parser | 1.3.0 | MIT |
| raw-body | 3.0.2 | MIT |
| react | 19.3.1 | MIT |
| react-dom | 19.3.1 | MIT |
| require-from-string | 2.0.2 | MIT |
| router | 2.3.0 | MIT |
| safer-buffer | 2.1.2 | MIT |
| scheduler | 0.28.0 | MIT |
| send | 1.2.1 | MIT |
| serve-static | 2.2.1 | MIT |
| setprototypeof | 1.2.0 | ISC |
| shebang-command | 2.0.0 | MIT |
| shebang-regex | 3.0.0 | MIT |
| side-channel | 1.1.1 | MIT |
| side-channel-list | 1.0.1 | MIT |
| side-channel-map | 1.0.1 | MIT |
| side-channel-weakmap | 1.0.2 | MIT |
| split2 | 4.2.0 | ISC |
| statuses | 2.0.2 | MIT |
| toidentifier | 1.0.1 | MIT |
| type-is | 2.1.0 | MIT |
| undici-types | 8.9.0 | MIT |
| unpipe | 1.0.0 | MIT |
| vary | 1.1.2 | MIT |
| which | 2.0.2 | ISC |
| wrappy | 1.0.2 | ISC |
| ws | 8.23.0 | MIT |
| xtend | 4.0.2 | MIT |
| yjs | 13.6.33 | MIT |
| zod | 3.25.76 | MIT |
| zod-to-json-schema | 3.25.2 | ISC |

## Development packages (npm, not distributed)

| Package | Version | License |
|---|---|---|
| @adobe/css-tools | 4.5.0 | MIT |
| @babel/code-frame | 7.29.7 | MIT |
| @babel/helper-validator-identifier | 7.29.7 | MIT |
| @babel/runtime | 7.29.15 | MIT |
| @esbuild/linux-x64 | 0.28.2 | MIT |
| @exodus/bytes | 1.16.0 | MIT |
| @jridgewell/gen-mapping | 0.3.13 | MIT |
| @jridgewell/remapping | 2.3.5 | MIT |
| @jridgewell/resolve-uri | 3.1.3 | MIT |
| @jridgewell/sourcemap-codec | 1.6.0 | MIT |
| @jridgewell/trace-mapping | 0.3.31 | MIT |
| @oxc-project/types | 0.156.0 | MIT |
| @rolldown/binding-linux-x64-gnu | 1.2.19 | MIT |
| @rolldown/pluginutils | 1.1.1 | MIT |
| @tailwindcss/node | 4.3.5 | MIT |
| @tailwindcss/oxide | 4.3.5 | MIT |
| @tailwindcss/oxide-linux-x64-gnu | 4.3.5 | MIT |
| @tailwindcss/oxide-wasm32-wasi | 4.3.5 | MIT |
| @tailwindcss/vite | 4.3.5 | MIT |
| @testing-library/dom | 10.4.2 | MIT |
| @testing-library/jest-dom | 8.0.0 | MIT |
| @testing-library/react | 16.3.3 | MIT |
| @types/aria-query | 5.0.4 | MIT |
| @types/chai | 5.2.3 | MIT |
| @types/deep-eql | 4.0.2 | MIT |
| @types/estree | 1.0.10 | MIT |
| @types/react | 19.3.1 | MIT |
| @types/react-dom | 19.3.0 | MIT |
| @types/ws | 8.18.2 | MIT |
| @typescript/typescript-linux-x64 | 7.0.2 | Apache-2.0 |
| @vitejs/plugin-react | 6.3.0 | MIT |
| @vitest/mocker | 5.1.1 | MIT |
| @vitest/spy | 5.1.1 | MIT |
| ansi-regex | 5.0.1 | MIT |
| ansi-styles | 5.2.0 | MIT |
| aria-query | 5.3.0 | Apache-2.0 |
| aria-query | 5.3.2 | Apache-2.0 |
| assertion-error | 2.0.1 | MIT |
| bcp-47 | 2.1.2 | MIT |
| bcp-47-match | 2.0.3 | MIT |
| chai | 6.3.0 | MIT |
| css.escape | 1.5.1 | MIT |
| csstype | 3.2.4 | MIT |
| data-urls | 8.0.0 | MIT |
| decimal.js | 10.6.0 | MIT |
| dequal | 2.0.3 | MIT |
| detect-libc | 2.1.2 | Apache-2.0 |
| dom-accessibility-api | 0.5.16 | MIT |
| dom-accessibility-api | 0.6.3 | MIT |
| enhanced-resolve | 5.27.0 | MIT |
| entities | 9.0.0 | BSD-2-Clause |
| es-module-lexer | 2.3.2 | MIT |
| esbuild | 0.28.2 | MIT |
| estree-walker | 3.0.3 | MIT |
| expect-type | 1.4.0 | Apache-2.0 |
| fdir | 6.5.0 | MIT |
| graceful-fs | 4.2.12 | BlueOak-1.0.0 |
| html-encoding-sniffer | 7.0.0 | MIT |
| indent-string | 4.0.0 | MIT |
| is-alphabetical | 2.0.1 | MIT |
| is-alphanumerical | 2.0.1 | MIT |
| is-decimal | 2.0.1 | MIT |
| is-potential-custom-element-name | 1.0.1 | MIT |
| jiti | 2.7.0 | MIT |
| js-tokens | 4.0.0 | MIT |
| jsdom | 31.0.1 | MIT |
| lightningcss | 1.33.0 | MPL-2.0 |
| lightningcss-linux-x64-gnu | 1.33.0 | MPL-2.0 |
| lru-cache | 11.5.3 | BlueOak-1.0.0 |
| lz-string | 1.5.0 | MIT |
| magic-string | 1.4.5 | MIT |
| min-indent | 1.0.1 | MIT |
| nanoid | 3.3.20 | MIT |
| obug | 3.0.0 | MIT |
| parse5 | 8.1.1 | MIT |
| parse5-parser-stream | 8.1.1 | MIT |
| picocolors | 1.1.1 | ISC |
| picomatch | 4.0.7 | MIT |
| postcss | 8.5.33 | MIT |
| pretty-format | 27.5.1 | MIT |
| punycode | 2.3.1 | MIT |
| react-is | 17.0.2 | MIT |
| redent | 3.0.0 | MIT |
| rolldown | 1.2.19 | MIT |
| saxes | 6.0.0 | ISC |
| source-map-js | 1.2.4 | BSD-3-Clause |
| std-env | 4.3.0 | MIT |
| strip-indent | 3.0.0 | MIT |
| tailwindcss | 4.3.5 | MIT |
| tapable | 2.3.4 | MIT |
| tinybench | 6.2.5 | MIT |
| tinyexec | 1.3.1 | MIT |
| tinyglobby | 0.2.17 | MIT |
| tldts | 7.5.5 | MIT |
| tldts-core | 7.5.5 | MIT |
| tough-cookie | 6.1.0 | BSD-3-Clause |
| tr46 | 7.0.0 | MIT |
| tsx | 4.23.15 | MIT |
| typescript | 7.0.2 | Apache-2.0 |
| undici | 8.13.1 | MIT |
| vite | 8.3.8 | MIT |
| vitest | 5.1.1 | MIT |
| w3c-xmlserializer | 6.0.0 | MIT |
| webidl-conversions | 8.0.1 | BSD-2-Clause |
| whatwg-mimetype | 5.0.0 | MIT |
| whatwg-url | 17.3.0 | MIT |
| why-is-node-running | 3.2.1 | MIT |
| xml-name-validator | 5.0.0 | Apache-2.0 |
| xmlchars | 2.2.0 | MIT |
