# Check an OIX runtime against Workstation

Use the app-server contract runner to compare a **trusted local Linux
Interpreter executable** with the runtime pinned by this Workstation checkout.
It never installs or selects that executable. Use a disposable development
checkout with Workstation's normal frozen development dependencies and
generated types. If the types are missing, run `pnpm run ensure:codex-generated-types`
before the offline check; this prepares the **Workstation pin**, not the
candidate. Do not regenerate both sides from the candidate.

From the Workstation root, use a fresh network namespace with only loopback
(requires Linux user namespaces and `ip`):

```sh
BUN=$(command -v bun)
RUNTIME=/absolute/path/to/interpreter
unshare -Urn sh -c '
  set -eu
  ip link set lo up
  exec env -i PATH=/usr/bin:/bin "$1" scripts/check-oix-app-server-contract.ts "$2"
' sh "$BUN" "$RUNTIME"
```

The runner starts the executable over stdio using Workstation's client, its own
temporary home and workspace, and no inherited credentials. Provider and model
listing and selection are checked before a single turn against a scripted
loopback provider. The account login test starts and cancels a callback
listener; it neither opens the authorization URL nor signs in. Windows setup
is checked only with an invalid path, not by provisioning a Windows sandbox.

The output distinguishes three kinds of evidence:

- **Wire:** client requests and the initialization notification sent to the
  executable, with selected behavioral checks (catalog, configuration,
  synthetic turn, complete census, Goal CAS, caller policy, and terminal status).
  Only server events actually received by Workstation are listed as observed.
- **Declarations:** 50 client requests, 1 client notification, 27 server
  notifications, and 7 server requests checked against the runtime's experimental
  declarations and Workstation's protocol names. This does not imply live emission
  of every server event, such as a Windows completion or a legacy approval.
- **Type diff:** a byte-for-byte comparison of the runtime's non-experimental
  TypeScript files with Workstation's generated tree. Added, removed and changed
  paths are printed and any difference fails the check, even if the two
  binaries report the same version.
