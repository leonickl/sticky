<div align="center">
<img src="/data/icons/hicolor/scalable/apps/com.vixalien.sticky.svg" height="64">

# Sticky Notes

[![Please do not theme this app](https://stopthemingmy.app/badge.svg)](https://stopthemingmy.app) 

Sticky Notes is a simple note taking application for the GNOME desktop. It is
written in GJS and uses GTK4.

![All notes](data/resources/screenshots/notes.png)
![Note](data/resources/screenshots/note.png)

</div>

## Web & mobile (Supabase sync)

This repo now includes a Supabase backend schema and a responsive web app so you can
view and edit your notes online and on your phone.

- **Backend schema:** [`supabase/`](./supabase/) (SQL migration + setup)
- **Web app:** [`web/`](./web/) (Vite + Supabase, mobile-friendly)
- **Desktop sync:** configure `~/.config/com.vixalien.sticky/supabase.json` and use
  **Sync Now** in the app menu to sync notes between the desktop app and Supabase.

See [`supabase/README.md`](./supabase/README.md) for setup instructions.

## Installation

### From Flathub

Sticky Notes is available to download on
[Flathub](https://flathub.org/apps/details/com.vixalien.sticky).

<a href="https://flathub.org/apps/details/com.vixalien.sticky" title="Download on Flathub">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://flathub.org/api/badge?locale=en&light">
    <source media="(prefers-color-scheme: light)" srcset="https://flathub.org/api/badge?locale=en">
    <img alt="Download Sticky Notes on Flathub" src="https://flathub.org/api/badge?locale=en">
  </picture>
</a>

### From source

To install from source, you need `nodejs` and `yarn` installed. Then, you need
to clone the repository by being careful to also pull in the submodules:

```sh
git clone https://github.com/vixalien/sticky.git --recurse-submodules
```

Open the project in GNOME Builder and click "Run Project".

Or build and run it from the terminal.

```sh
flatpak-builder --user --install --force-clean build-dir build-aux/flatpak/com.vixalien.sticky.json
flatpak run com.vixalien.sticky
```

> Note: Other non-Flatpak environments are no longer supported. This is because
Sticky Notes uses an upcoming version of libadwaita.
