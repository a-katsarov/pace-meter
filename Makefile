# SPDX-License-Identifier: GPL-3.0-or-later
UUID := pace-meter@a-katsarov.github.io
ZIP := dist/$(UUID).shell-extension.zip
VERSION := $(shell jq -r .version metadata.json)

.PHONY: pack install release clean

pack:
	mkdir -p dist
	gnome-extensions pack --force --out-dir=dist \
		--schema=schemas/org.gnome.shell.extensions.pace-meter.gschema.xml \
		--extra-source=pace-meter-symbolic.svg \
		--extra-source=statusline-tap.sh \
		--extra-source=LICENSE \
		--extra-source=LICENSE-MIT \
		.

install: pack
	gnome-extensions install --force $(ZIP)
	@echo "Installed $(UUID). Log out and back in, then: gnome-extensions enable $(UUID)"

# Builds the zip and publishes it as GitHub release v$(VERSION). Needs gh, signed in.
release: pack
	@test -z "$$(git status --porcelain)" || { echo "Commit your changes first."; exit 1; }
	git push
	gh release create v$(VERSION) $(ZIP) --target "$$(git rev-parse HEAD)" \
		--title "Pace Meter $(VERSION)" --generate-notes

clean:
	rm -rf dist
