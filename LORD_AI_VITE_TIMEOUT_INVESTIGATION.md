# LORD AI — Vite/TanStack Module Loading Timeout Investigation

## Scope and method

This was a strictly read-only inspection. I inspected the repository configuration, installed Vite/TanStack/Lovable package code and metadata, and searched application source for direct references to the failing module. I did not start the development server, run a build or tests, inspect `.env` values, contact a service, or change existing files. Consequently, the timeout was not reproduced in this pass. The runtime versions and prior checks below are the environment facts supplied in the request, not newly executed checks.

## Root-cause assessment

**Most likely failure location:** Vite’s server-side module fetch/transform operation does not return to its module runner within the default 60-second RPC deadline. The timeout is raised in `node_modules/vite/dist/node/module-runner.js:537`; the call awaiting the `fetchModule` RPC is at approximately line 1086. Vite’s server-side handler is in `node_modules/vite/dist/node/chunks/config.js:34198` and is exposed through `DevEnvironment.fetchModule` around line 35082. That handler resolves the requested module and awaits `environment.transformRequest(...)` for non-external modules.

The text `transport invoke timed out after 60000ms` is Vite’s generic transport timeout, not an error message emitted by `createStartHandler.js`. The reported `createStartHandler.js` path identifies the module Vite was trying to fetch (or a module in that fetch chain) when the RPC remained pending. By itself, it does not establish that this TanStack file contains the defect. The logged `data` payload, especially the requested ID and importer, is needed to identify which fetch stalled.

**Confidence:** high about the layer where the request timed out; low about the underlying trigger. The leading candidates are a Vite transform/plugin hook or TanStack Start’s generated server-module resolution/transform chain. A resolution wait or plugin hook that never settles could produce this symptom. A normal application module evaluation cycle alone is a weaker explanation because this timeout is raised while the runner is awaiting `fetchModule`, before the module runner proceeds with the module’s direct evaluation. I found no direct application import of `@tanstack/start-server-core` or `createStartHandler`; the reference is consistent with TanStack Start generating/using its server entry.

I found no evidence in the inspected config of a custom 60-second timeout, custom module-runner transport, or an explicit startup hook that would itself explain the stall. No source-level cycle or plugin deadlock was proven. Since the server was not started, reproducibility and any intermittent behavior remain unverified.

## Exact locations involved

| Location | Relevant behavior |
| --- | --- |
| `vite.config.ts:1-43` | Uses `@lovable.dev/vite-tanstack-config`; sets `nitro` to `false` unless `NITRO_PRESET` is set; sets host, port and `strictPort`; enables the SPA-only TanStack override only for `LORD_ANDROID_BUILD=1`. No timeout setting is present. |
| `node_modules/@lovable.dev/vite-tanstack-config/dist/index.js:617-733` | Builds the internal plugin list. It includes Tailwind, tsconfig paths, error loggers, TanStack Start, React, and conditional sandbox plugins/assets proxy. The app config’s default path does not enable sandbox-only bridge/HMR plugins. The wrapper appends user plugins and merges the provided Vite options. |
| `node_modules/@tanstack/react-start/dist/esm/plugin/vite.js:8-62` | `tanstackStart()` composes the Start Vite integration and default entry paths. RSC is disabled unless explicitly enabled. |
| `node_modules/@tanstack/start-server-core/dist/esm/createStartHandler.js:265` | Defines the named handler function. This is the requested module mentioned in the observed stack, but no evidence attributes the transport timeout to code inside this function. |
| `node_modules/vite/dist/node/module-runner.js:535-537` | Sets the transport deadline to `transport.timeout ?? 6e4` and constructs the reported timeout error when the RPC does not complete. |
| `node_modules/vite/dist/node/module-runner.js:1086` | Awaits `transport.invoke("fetchModule", ...)` to obtain module information. |
| `node_modules/vite/dist/node/chunks/config.js:34198` and `35082-35084` | Server-side fetch path. It resolves/externalizes the module and, for modules that require transformation, awaits `environment.transformRequest(...)`. |
| `package.json` | `dev` is `vite dev --host 0.0.0.0`; the `predev` script runs `scripts/build-game-export.mjs`, which writes generated content under `public/game-export/`. This is why this investigation did not launch `npm run dev`. |

The above `node_modules` paths describe the installed tree and may not be tracked by Git. The project-level config and package scripts are tracked files.

## Plugin and dependency review

The active wrapper composes several plugins, so the stack alone cannot distinguish among TanStack Start’s virtual-entry/module handling, Vite’s transform pipeline, and another plugin hook in that pipeline. `nitro` is disabled by the project config when `NITRO_PRESET` is absent; the wrapper’s Nitro plugin is a build-time path, so it is not the primary candidate for this development-server symptom. Lovable’s bridge and HMR gate are conditional on sandbox/explicit options and are not enabled by the inspected project config’s defaults.

Versions supplied for this investigation are Vite 7.3.7, esbuild 0.28.2, `@tanstack/react-start` 1.168.60, `@tanstack/start-server-core` 1.169.39, and `@lovable.dev/vite-tanstack-config` 2.7.2. Their inspected package engine/peer ranges do not show an obvious Vite or Node engine violation: Vite 7 declares Node `^20.19.0 || >=22.12.0`; React Start and Start Server Core declare Node `>=22.12.0`; the Lovable wrapper accepts Vite versions `>=5 <9`. The inspected Start packages have different version numbers, but their declared dependency ranges/exact relationships are consistent with the installed versions; differing numbers alone are not evidence of an incompatible tree. The user reports that `npm.cmd ls` has no missing or invalid packages; it was not rerun here.

## Is Node.js 26 implicated?

**No direct evidence implicates Node.js 26.** Node 26.15.1 is within the inspected engine ranges for Vite and the TanStack Start packages. Vite 7’s documented Node range also accepts it ([Vite 7 guide](https://v7.vite.dev/guide/)). Node 26 is an active LTS line; its LTS transition is recorded in the [Node.js v26.13.0 release announcement](https://nodejs.org/en/blog/release/v26.13.0).

Engine compatibility does not rule out a Node 26-specific regression or interaction. The supplied passing esbuild transform and healthy dependency-tree checks reduce the likelihood of a basic install or esbuild failure, but do not test Vite’s full server-side transform pipeline. A controlled comparison on Node 24, using the same checkout and dependency tree, is a useful diagnostic after collecting a baseline trace. Downgrading Node or changing packages is not justified by the current evidence.

## Prioritized diagnostic and repair plan

No command below was executed. These steps are ordered to identify the pending operation before considering a code or version change.

1. **Capture Vite and TanStack debug output and the complete timeout payload.** From the project root in PowerShell, launch Vite directly to avoid the `predev` script’s generated-file write:

   ```powershell
   $env:DEBUG = 'vite:*,tanstack:*'
   .\node_modules\.bin\vite.cmd dev --host 0.0.0.0 --debug 2>&1 | Tee-Object -FilePath .\vite-timeout.log
   Remove-Item Env:DEBUG
   ```

   Record the full stack and the timeout’s `data` payload. It should identify the fetch module ID and importer; redact credentials if any unexpectedly appear in logs. The debug log and command may create a diagnostic log file, so run only when ready to keep or remove that artifact.

2. **Confirm the exact installed dependency graph, without changing it:**

   ```powershell
   npm.cmd ls vite esbuild '@lovable.dev/vite-tanstack-config' '@tanstack/react-start' '@tanstack/start-plugin-core' '@tanstack/start-server-core'
   ```

   Compare the output with the lockfile state already in the working tree. Do not regenerate the lockfile as part of diagnosis.

3. **Compare the same checkout on Node 24.** If `nvm-windows` and the stated version are already available, switch only the active runtime and launch the same local Vite binary:

   ```powershell
   nvm use 24.22.1
   node --version
   .\node_modules\.bin\vite.cmd dev --host 0.0.0.0 --debug
   ```

   Do not reinstall dependencies or clear caches between comparisons. If the version is unavailable, select an already-installed Node 24 version and record its exact version instead. A passing/failing comparison would implicate runtime interaction, but would not by itself prove the cause.

4. **If the trace points to a particular module or hook, isolate that hook with a temporary diagnostic Vite config outside the repository.** Keep the original config and plugins unchanged; use a disposable config that progressively omits only one plugin at a time, beginning with the implicated hook. This is a diagnostic, not a proposed permanent fix. Avoid changing dependencies until the failing hook/module is identified.

5. **Apply a repair only after a minimal reproduction identifies the responsible layer.** A confirmed unresolved/cyclic import should be fixed at the application or generated-entry boundary; a non-settling plugin hook should be fixed or configured at that plugin boundary; a proven runtime regression should be handled through a supported Node version choice. Do not increase the timeout as a first fix, since that can hide a stalled fetch without resolving it.

## Additional diagnostic information needed

- The complete error including its `data` payload, requested module ID, importer, and the first stack frames before the timeout. Do not include environment variable values or tokens.
- The Vite/TanStack debug log from one occurrence and whether the delay starts on initial server startup, first request to a route, or after HMR.
- Whether the failure occurs on every fresh run or intermittently, plus the exact Node executable/version used by the shell (`node --version` and `Get-Command node`).
- The names (not values) of any relevant flags such as `NITRO_PRESET` and `LORD_ANDROID_BUILD`, and whether the project is running in a sandbox. The inspected config takes different branches based on these flags.
- If Node 24 comparison differs, the same log and dependency listing from both runtimes.

## Overall conclusion

The evidence supports a **Vite server-side `fetchModule` request that remains pending until Vite’s generic 60-second module-runner transport deadline**. It does not yet identify why that request stalls. Node 26 is allowed by the inspected package engine declarations and is not currently a demonstrated cause. The next useful evidence is the full timeout payload and a debug trace that identifies the module ID/importer and the last plugin/transform activity before the wait.
