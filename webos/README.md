# Arman VPN for LG webOS TV

An LG webOS TV version of [Arman VPN](../README.md), added on the `webos` branch.
The release is published as a single installable `.ipk`
(`com.mehis.armanvpn_<version>_all.ipk`) built by
[`.github/workflows/webos.yml`](../.github/workflows/webos.yml).

It is a native webOS app (no Flutter, no browser engine of its own) plus a
webOS Luna service that runs the Arman VPN core on the TV:

- `app/` - the TV UI: a web app in plain ES5 with D-pad focus navigation and
  its own on-screen keyboard (TV remotes have no text input). Tabs: Home,
  Accounts, Locations, Logs, Settings.
- `service/` - the Luna service `com.mehis.armanvpn.service`. It starts and
  stops the core, bridges the app to the core's local dashboard API, and
  points the TV's system HTTP proxy at the core while the VPN is on (see
  "How the VPN reaches the TV" below).
- `service/arman-run.sh` - the shell script that installs the bundled core
  binary on first start and runs it detached.

## How the VPN reaches the TV

The core is a local HTTP/SOCKS proxy (`127.0.0.1:10810`). A webOS app cannot
create a TUN interface without root, so this port uses **proxy mode**: while
the VPN is on, the service saves the TV's current HTTP proxy setting and sets
it to `127.0.0.1:10810` through Luna (`com.webos.service.connectionmanager`),
then verifies the change took effect. Most TV apps (browsers, YouTube, IPTV
players) honour the system proxy. Apps that ignore the system proxy (some
games and streaming apps) keep using the direct connection.

When the VPN is turned off, the original proxy setting is restored. The saved
setting is tied to the network it came from:

- **Repair internet** (Settings tab, or the service's `repairProxy` command)
  stops the VPN, clears the saved setting and resets the current network's
  proxy to direct. Use it if the TV has no internet after a crash, or after
  switching Wi-Fi/Ethernet while the VPN was on.
- If the VPN was turned off on a different network than it was turned on,
  the restore is left pending and shown as a banner on Home until the
  original network returns or Repair internet is used.

Turn the VPN off (Home -> Disconnect) before uninstalling the app so the TV
keeps its own proxy settings.

## Install

1. Put the TV in Developer Mode (LG "Developer Mode" app; free LG account
   required) or use a rooted TV with Homebrew Channel.
2. Install the `.ipk`:
   - `ares-install --device <tv> com.mehis.armanvpn_<version>_all.ipk`
     (after `ares-setup-device` with the TV's IP and passphrase), or
   - a GUI installer such as webOS Dev Manager, or Homebrew Channel on a
     rooted TV.
3. Launch **Arman VPN** from the launcher.
4. Open **Accounts -> + Add account** and sign in with the Firefox account
   you use with Arman VPN. The sign-in asks for email and password on the
   on-screen keyboard and then follows the same steps as the dashboard
   (email code, authenticator code, unblock code or CAPTCHA as needed).
5. Press **Connect** on Home. **Test connection** checks the exit IP through
   the VPN.

Remote: arrows move the highlight, OK selects, Back closes a dialog, returns
to Home from another tab, or exits the app. Text entry (email, password,
codes) uses the app's own on-screen keyboard.

## Build

The build runs on GitHub Actions (`.github/workflows/webos.yml`):

- push to the `webos` branch or "Run workflow": builds the `.ipk` and uploads
  it as workflow artifact `arman-vpn-webos-<version>`;
- push a tag `webos-v<version>` (same version as `service/VERSION` and
  `app/appinfo.json`): also creates the GitHub release with the `.ipk` and
  its SHA256.

The workflow cross-compiles the core from `core/` for Linux armv7 and arm64
with the same flags as `scripts/build-linux-core.sh`, installs the service's
single dependency (`webos-service`, from git) and runs
`ares-package webos/app webos/service -o dist`.

To build locally on Linux/macOS/Git Bash you need Go, Node.js and the webOS
CLI (`npm i -g @webos-tools/cli`); see the workflow for the exact commands.
`webos/scripts/build.sh` does the same steps in one go.

## Tests

`service/tests` has unit tests for the service (state machine, API bridge,
pending connect, system proxy calls) and for the system proxy module. They
fake the core and the Luna connection, so they run on a normal machine:

```sh
cd webos/service
npm install
node --test tests/*.test.js
```

They use local port 20820 and a temporary data folder, and do not touch a
running Arman VPN desktop app.

## Limitations

- Proxy mode only, as described above; no system-wide TUN routing.
- The core binaries are included for 32-bit ARM (armv7) and 64-bit ARM
  (arm64) TVs. Older MIPS/ARMv6 TVs are not supported.
- The UI is in English only.
- Built and unit-tested; not yet verified on a physical TV.
