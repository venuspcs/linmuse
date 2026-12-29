# LinMuse.ai

> **[💖 Help me keep this free - Sponsor Now →](https://github.com/sponsors/venuspcs)**

**Meta refuses to build a Linux app for Muse, so I built one myself!**

**LinMuse.ai** is a free, unofficial Linux desktop client for Muse, Meta's AI assistant. It gives Muse a native window on Linux, with a tray icon, a Ctrl+Alt+Space quick-chat hotkey, notifications, and a local permission daemon that your agent reaches only through toggles you control.

Meta offers Muse apps for Windows, macOS, iOS and Android, but no Linux client. LinMuse.ai fills that gap for Linux users. You sign in with your own Muse account at muse.ai inside the app window.

LinMuse.ai is an unofficial community client. Meta does not make, endorse or support it. It never sees your Muse password: sign-in happens on muse.ai, between you and Meta.

**[Download LinMuse.ai 0.1.0 for Linux (Flatpak)](https://github.com/venuspcs/linmuse/releases/tag/v0.1.0)**

![LinMuse.ai showing Muse in its own Linux window](docs/screenshots/muse-window.png)

## One-time sudo password helper

LinMuse.ai asks for your sudo password **once, when it opens**. After that, approved commands that use sudo run without asking you again.

- **In memory only.** The password stays in memory and is never saved to disk.
- **Clears itself.** It clears when you quit LinMuse.ai or click **Lock sudo**.
- **Skip if you like.** Choose **Skip for now** at launch and unlock later from the tray menu or Settings.
- **You still approve each command.** Shell commands stay off until you turn them on, and every shell command still asks for your approval first.
- **Wrong passwords are rejected.** The helper checks the password with sudo before it unlocks.

| Dark theme | Light theme |
|---|---|
| ![Sudo unlock prompt in the dark theme](docs/screenshots/sudo-prompt-dark.png) | ![Sudo unlock prompt in the light theme](docs/screenshots/sudo-prompt-light.png) |

## Features

- Native Linux window for Muse, with a tray icon and a Ctrl+Alt+Space quick-chat hotkey.
- First-run wizard for permissions, pairing and startup.
- One toggle per capability. Clipboard, files, shell and screenshots start off; notifications start on.
- Shell commands and screenshots always ask first, per request. The agent cannot approve its own requests.
- Folder allowlist for file access, with path traversal blocked.
- Audit log of every daemon call, allowed or denied.
- Kill switch that stops every daemon call.
- Dark theme with a light toggle.

## Installation instructions

The Flatpak build is for 64-bit Intel and AMD Linux computers (x86_64). You need [Flatpak](https://flatpak.org/setup/) installed.

1. **Download** [`ai.linmuse.LinMuse.flatpak`](https://github.com/venuspcs/linmuse/releases/download/v0.1.0/ai.linmuse.LinMuse.flatpak) and [`SHA256SUMS`](https://github.com/venuspcs/linmuse/releases/download/v0.1.0/SHA256SUMS) from the [v0.1.0 release](https://github.com/venuspcs/linmuse/releases/tag/v0.1.0) into the same folder.

2. **Verify** the download:

   ```sh
   sha256sum -c SHA256SUMS --ignore-missing
   ```

   You should see `ai.linmuse.LinMuse.flatpak: OK`. The SHA-256 is:

   ```
   05cf9f74419929adafea28117c66e839f52cfd6e44a76f876d3aaeb72df5f34c
   ```

3. **Install** it for your user account:

   ```sh
   flatpak install --user ai.linmuse.LinMuse.flatpak
   ```

   If Flatpak asks to install the runtime `org.freedesktop.Platform` 24.08 or `org.electronjs.Electron2.BaseApp` from Flathub, answer yes.

4. **Launch** LinMuse.ai from your app menu, or run:

   ```sh
   flatpak run ai.linmuse.LinMuse
   ```

5. **Optional clipboard support:** clipboard read uses `xclip`, `wl-paste` or `xsel` on your computer. If none is installed, install one, for example `sudo apt install xclip` on Debian, Ubuntu or Linux Mint.

To update later, download the new Flatpak and run the same `flatpak install --user` command. To remove LinMuse.ai, run `flatpak uninstall --user ai.linmuse.LinMuse`.

## First run

1. **Sudo unlock:** enter your sudo password once, or choose **Skip for now**.
2. **Welcome:** a plain disclosure that this is an unofficial client, your account and your machine.
3. **Permissions:** one toggle per capability. File access needs folders you allowlist. Shell commands and screenshots always ask first.
4. **Pairing:** the daemon token and bind address. Localhost (127.0.0.1) is the default. A Tailscale address lets a cloud agent reach the daemon over your private tailnet. Never bind the daemon to a public address.
5. **Done:** open Muse and sign in.

## Build from source

```sh
flatpak install flathub org.freedesktop.Platform//24.08 org.freedesktop.Sdk//24.08 org.electronjs.Electron2.BaseApp//24.08
# Put the Electron 33.4.11 linux-x64 distribution in vendor/electron
flatpak-builder --user --install --force-clean build-dir flatpak/ai.linmuse.LinMuse.yml
flatpak run ai.linmuse.LinMuse
```

Run the daemon smoke tests with `npm test`.

## Why it's free

LinMuse.ai is free for everyone. [Why It's Free!](https://www.veteranprepper.org/p/why-its-free.html)

By [Richard Colbert](https://x.com/VeteranPrepper), a disabled Navy vet, at [veteranprepper.org](https://www.veteranprepper.org/p/ai-tools.html).

## License

MIT. See [LICENSE](LICENSE). Muse is a product of Meta; LinMuse.ai is not affiliated with Meta.

## Screenshots (Design Playbook v0.2.0)

| Light Mode | Dark Mode |
| --- | --- |
| ![LinMuse Light Mode](docs/screenshots/design-playbook-gate/light-1280.png) | ![LinMuse Dark Mode](docs/screenshots/design-playbook-gate/dark-1280.png) |
