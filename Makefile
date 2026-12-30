UUID := spatial-overview@cleomenezesjr.github.io
DEST := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
FILES := extension.js fitAllLayout.js metadata.json stylesheet.css

.PHONY: install uninstall enable disable lint test

install: $(FILES)
	mkdir -p "$(DEST)"
	cp $(FILES) "$(DEST)"
	@echo "Installed to $(DEST)"
	@echo "Log out and back in, then run 'make enable' to activate."

uninstall:
	rm -rf "$(DEST)"
	@echo "Uninstalled."

enable:
	gnome-extensions enable "$(UUID)"

disable:
	gnome-extensions disable "$(UUID)"

test:
	node --test test.js

# shexli analyses an extension package, so give it one: pointed at the source
# tree it walks node_modules and aborts over its file limit.
lint:
	@tmp=$$(mktemp -d) && cp $(FILES) "$$tmp" && shexli "$$tmp"; \
		rc=$$?; rm -rf "$$tmp"; exit $$rc
	npx eslint .
