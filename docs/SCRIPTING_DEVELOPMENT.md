# Scripting development and packaging

This guide is for maintainers. The installed package's [README](../script/README.md) is the user guide.

## Owning files

`script/project/` is the source of the Scripting app. `script/pipi-deliveries.scripting` is its generated ZIP package. Work in the canonical Pipi Assistant workspace's `deliveries/` directory; the independent `HotKids/pipi-deliveries` repository remains a distribution mirror, not another development checkout.

The native Scripting host runs the packaged entry points. Editing `script/README.md` also requires rebuilding the archive because that file ships as its README. [Package inputs](../script/project/tools/package-files.py)

## Background hosts and optional caches

Widget, Shortcuts and the registered App Intent share the cache-only bootstrap and refresh options in `services/background-refresh.ts`. Bootstrap installs the existing last-good carrier authority cache without fetching it. Keep each host's current call order and budget. The shared options still pass `accountOrderProjection: true`; the owning `fullRefreshHostPolicy` disables it for background hosts.

The registered App Intent keeps a void result contract. Its error boundary rejects with the existing safe refresh-failure message, including bootstrap failures. The installed declarations allow a generic return type, but the [official AppIntent documentation](https://scriptingapp.github.io/guide/AppIntent.md) does not establish text-result presentation. Do not substitute the separate Shortcuts `Intent.text` API.

Product-image pruning takes one directory inventory per call. Successfully created deletion markers join that inventory so they replay immediately. Existing immutable-file markers, optional cleanup failures and the 20-second pending-writer deadline remain unchanged. Do not reuse an old process-local inventory to skip another host's deletions.

## Diagnostic buffering

The app and widget buffer sanitized records and publish them to the shared App Group's `pipi-deliveries/diagnostics-v2`. The owner accepts loss of unflushed records if a runtime dies. Preserve the export format and privacy whitelist, including filenames limited to internal IDs, counters and clocks. Keep parcel refresh independent of diagnostic failures. [Buffer and retry tests](../script/project/tests/diagnostic-buffering.test.ts)

Concurrent appends and retries preserve published records. A clear also retires older buffered and legacy records. The 200-record, seven-day limit applies to stored files as well as exported rows. The concurrency tests use separate processes and a synthetic App Group. Verify filesystem behavior and performance on the target iPhone. [Diagnostic store](../script/project/services/diagnostic-store.ts) and [multi-process tests](../script/project/tests/diagnostic-concurrency.test.ts)

## Source checks and packaging

Run these commands from the Deliveries directory (`deliveries/` in the canonical workspace):

```sh
sh script/project/tools/test.sh
sh script/project/tools/package.sh
sh script/project/tools/verify-package.sh script/pipi-deliveries.scripting formal source
```

CI runs the suite with Node.js 24. Packaging uses a POSIX shell, Python 3, `unzip` and `rg`. In a Git checkout, stage any new runtime paths before packaging. The tool reads current working-tree contents for the indexed paths. To package an extracted source archive, use a directory outside any unrelated checkout. Temporary files stay in the owning tree's `project-data/tmp`. [Package selector](../script/project/tools/package-files.py) and [archive verification](../script/project/tools/verify-package.sh)

The default `source` check accepts an undeployed candidate. Distribution, mirror publication, deployment and Release each require their existing authorization.

For native API type checks, use declarations synchronized from the installed Scripting App with `scripting-cli`, together with the [official documentation index](https://scriptingapp.github.io/llms.txt). Repository behavior tests and package checks do not prove real WidgetKit scheduling, host permissions or notification delivery; those require the actual iOS host.

## Foreground diagnostics on iPhone

For live debugging, select the installed Pipi Deliveries project and verify its sync directory. Preserve the original files and remote update source. Temporarily overwrite the required files in place so the existing account, session, bindings, Shortcuts and widgets remain available. Restore the remote version and verify its update source when testing ends, including after failure. Keep diagnostics out of the published package. During debugging keep the internal script version unchanged. Use the normal remote update flow.

### Standalone PDD probe only when explicitly requested

For an account sync failure, start with the matching event in **诊断日志**. From the Deliveries directory run `python3 script/probes/prepare-pdd-diagnostics.py /path/to/scripting-workspace/scripts` to prepare **Pipi PDD Diagnostics**. Pass the Scripts directory that contains the individual projects. [Preparation tool](../script/probes/prepare-pdd-diagnostics.py)

Open **拼多多同步诊断** to observe the order page and its pagination controls. The project uses its own saved PDD login and reports when that session is unavailable. It counts the captured waybills and those that meet the ordinary 14-day rule. Leaving the page cancels the read. Verify parcel import separately through **立即同步** in the installed delivery app. Keep credentials, URL parameters and full parcel identifiers out of diagnostic output.

## Version and track selection

`script/project/script.json.version` must equal `SCRIPT_VERSION` in `services/build-track.ts`; these declarations are the source of truth for the current version. Read the selected track, client build, origin and gateway protocol from that same `build-track.ts` declaration rather than copying their values into this guide.

For an authorized mirror publication, run `python3 tools/verify_deliveries_mirror.py --prepare` from the canonical Pipi Assistant root before committing. It advances the patch component for changes to the delivered iOS runtime payload and regenerates the package. Commit the reviewed result to local main, then run the same tool with `--publish` immediately before exporting. Running it without flags checks the protocol offline.

When the iOS payload changes, the publication check type-checks the verified archive against the local Scripting SDK and reports the commit, declaration count and SHA-256 digest. Set `PIPI_SCRIPTING_TSCONFIG` to the synced SDK configuration if it is outside the project data directory. Missing SDK configuration blocks iOS publication. Local Android release validation reports the skipped iOS check and continues.

When the owner selects a version for that publication, pass the same three-component `--set-version VERSION` to both commands. The 2026-10-26 restoration to `0.9.2` with client build `36` applied to that publication alone.

This version step does not create a GitHub Release or change the gateway track, protocol or client build. The GitHub main download serves the latest mirrored archive; automatic installation on a user's device remains controlled by the Scripting host and its configuration.

The formal release-counting baseline is `0.6.2 / build 34`. Increment `SCRIPT_CLIENT_BUILD` only when gateway or client compatibility requires it. Beta packages retain the last formal build.

`SCRIPT_BUILD_TRACK`, `GATEWAY_ORIGIN` and `SCRIPTING_GATEWAY_PROTOCOL_VERSION` are explicit package declarations. Android's beta builder and Worker promotion do not select them for Scripting. The v2 implementation constant in `scripting-auth.ts` is not the package's protocol selector.

## Client and Worker pairing

Protocol v1 signing and delivery ended on **2026-11-01 at 00:00 Asia/Shanghai**. Delivery verification matches the selected track, origin and highest supported protocol to the target artifact. Requests stay on the selected protocol and origin after a failure. [Protocol verifier](../script/project/tools/verify-gateway-protocol.py)

Before distributing an archive, the release owner must verify the exact active target Worker and its readiness. Pass that artifact's absolute local path as `verified_worker`:

```sh
sh script/project/tools/package.sh "$PWD/script/pipi-deliveries.scripting" delivery "$verified_worker"
sh script/project/tools/verify-package.sh "$PWD/script/pipi-deliveries.scripting" formal delivery "$verified_worker"
```

Use `beta` instead of `formal` when verifying a beta package. Delivery mode performs offline compatibility checks against the supplied artifact; it does not establish live deployment identity, key readiness or authorization to publish. Keep the workspace's Worker release and mirror gates in force.

## Credentials and local state

`services/credentials.ts` owns the Access Key in the script's local Keychain scope; `services/scripting-activation.ts` owns the separate activation identity in its synchronized Keychain scope. Do not add plaintext credential recovery copies. Legacy deletion evidence and cleanup remain governed by those services. Updating the same script reuses the existing scope; deleting and re-importing may create a new scope and require a replacement key.

Phone bindings, parcel state and timeline caches have their own existing persistence paths. Credential deletion is not business-data deletion. Do not infer permission to change storage, refresh providers or retention from a packaging or documentation change.

Settings checks the saved key when it becomes visible and on a foreground return while visible. It shares the signed carrier-catalog request when one is in flight for the same credential. During the catalog cooldown it uses that route to verify access without refreshing the cache or querying a parcel. A locally saved key waits for gateway confirmation. HTTP 401 with `unauthorized` marks the key expired and leaves the field available for replacement. Network failures and unrelated gateway errors retain the latest confirmed state.

Home shows a dismissible Access Key notice only after a completed gateway response returns HTTP 401 with `unauthorized` for the current credential. A 2xx response with an accepted JSON object body, a successful credential save or removal clear it. Every timely, uncancelled, completed HTTP response advances the response-order fence, so an older reply cannot replace newer evidence; credential generations also reject replies from a replaced key. Other HTTP errors and rejected response bodies do not create or clear a notice, but prevent an older unauthorized reply from arriving afterward and creating one. Missing credentials, configuration conflicts and network failures do not create this notice. This observation is process-local: closing the banner lasts for the current Home UI session and creates no stored preference, extra request, retry or authorization restriction. Text, background and close symbol use semantic system colors for both appearances; actual Scripting-host layout and VoiceOver behavior still require device verification.
