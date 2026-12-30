# Spatial Overview

GNOME Shell extension testbed based on the [spatial overview mockup](https://gitlab.gnome.org/Teams/Design/os-mockups/-/blob/master/overview/spatial-overview.png?ref_type=heads) from the GNOME Design team.

## Installation

The extension supports GNOME Shell 51 only. Check your version with:

```sh
gnome-shell --version
```

### With `make`

```sh
git clone https://github.com/CleoMenezesJr/spatial-overview.git
cd spatial-overview
make install
```

### Without `make`

Copy `extension.js`, `fitAllLayout.js`, `metadata.json` and
`stylesheet.css` into the extension directory, which must be named after the
UUID:

```sh
git clone https://github.com/CleoMenezesJr/spatial-overview.git
cd spatial-overview
dest=~/.local/share/gnome-shell/extensions/spatial-overview@cleomenezesjr.github.io
mkdir -p "$dest"
cp extension.js fitAllLayout.js metadata.json stylesheet.css "$dest"
```

### Enabling

GNOME Shell only discovers new extensions when it starts, so log out and
back in first. Then enable it from the Extensions app, or run:

```sh
gnome-extensions enable spatial-overview@cleomenezesjr.github.io
```

To update, pull the latest changes, install again, and log out and back in:
GNOME Shell keeps running the code it loaded at login.

### Uninstalling

```sh
gnome-extensions disable spatial-overview@cleomenezesjr.github.io
make uninstall   # or: rm -r ~/.local/share/gnome-shell/extensions/spatial-overview@cleomenezesjr.github.io
```

## License

GPL-2.0-or-later, like GNOME Shell, from which parts of the code are derived.
See [LICENSE](LICENSE).
